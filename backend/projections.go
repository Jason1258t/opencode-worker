package backend

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"slices"
	"strconv"

	storage "forge.local/contracts/storage/v1"
	ts "forge.local/contracts/taskservice/v1"
)

func (q *request) canReadAttempt(a object) bool {
	if a == nil {
		return false
	}
	id, p, t := field(a, "workerId"), field(a, "projectId"), field(a, "taskId")
	return q.allowed(Access{Operation: "getSnapshot", Worker: id}) &&
		q.allowed(Access{Operation: "getTask", Project: p, Task: t}) &&
		q.allowed(Access{Operation: "getAttempt", Worker: id, Project: p, Task: t, Attempt: field(a, "attemptId")})
}

func (q *request) summary(w worker) object {
	actions, features := []string{}, []string{}
	for _, c := range w.Capabilities {
		switch c {
		case "pause", "resume", "cancelAttempt":
			if w.Control && q.allowed(Access{Operation: "submitCommand", Worker: w.ID, Action: c}) {
				actions = append(actions, c)
			}
		default:
			features = append(features, c)
		}
	}
	return object{"workerId": w.ID, "epoch": w.Epoch, "revision": decimal(w.Revision), "observedAt": w.Observed, "name": q.cfg.Workers[w.ID].Name,
		"active": w.Active, "queued": w.Queued, "paused": w.Paused, "controlOnline": w.Control, "eventsOnline": w.Events, "actions": actions, "features": features}
}
func (q *request) projectionPage() (object, error) {
	attempts := q.Operation == "listTaskAttempts"
	var authority string
	if attempts {
		if !q.allowed(Access{Operation: "getTask", Task: q.Task, Project: q.Project}) {
			return nil, denied
		}
		if _, err := q.catalog.Get(q, ts.Key{ProjectID: q.Project, TaskID: q.Task}); err != nil {
			return nil, err
		}
		var err error
		authority, err = q.catalog.AuthorityID(q)
		if err != nil || authority == "" {
			return nil, ts.ErrUnavailable
		}
	}
	scope := q.scope("page", q.Operation, q.Project, q.Task, authority)
	items := []object{}
	if q.page.PageToken != "" {
		data, err := q.resolve(scope, q.page.PageToken)
		if err != nil {
			return nil, err
		}
		if json.Unmarshal([]byte(data), &items) != nil {
			return nil, ts.ErrExpired
		}
		for _, v := range items {
			id := field(v, "workerId")
			if _, ok := q.cfg.Workers[id]; !ok || !q.allowed(Access{Operation: "getSnapshot", Worker: id}) {
				return nil, denied
			}
			if attempts {
				w, err := load(q.db, id)
				if err != nil || w.Authority != authority || q.cfg.Workers[id].AuthorityID != authority || !q.canReadAttempt(v) {
					return nil, denied
				}
			}
		}
	} else {
		// Materialize the first page and its continuation from one SQLite snapshot.
		tx, err := q.db.BeginTx(q, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		for _, id := range slices.Sorted(maps.Keys(q.cfg.Workers)) {
			if !q.allowed(Access{Operation: "getSnapshot", Worker: id}) {
				continue
			}
			w, err := load(tx, id)
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return nil, err
			}
			if !attempts {
				items = append(items, q.summary(w))
				continue
			}
			if w.Authority != authority || q.cfg.Workers[id].AuthorityID != authority {
				continue
			}
			for _, key := range slices.Sorted(maps.Keys(w.Resources["attempt"])) {
				a := w.Resources["attempt"][key]
				if a["projectId"] == q.Project && a["taskId"] == q.Task && q.canReadAttempt(a) {
					items = append(items, a)
				}
			}
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
	}
	out := object{"nextCursor": nil}
	if len(items) > q.page.Limit {
		token, err := q.cursor(scope, string(encode(items[q.page.Limit:])))
		if err != nil {
			return nil, err
		}
		out["nextCursor"] = token
		items = items[:q.page.Limit]
	}
	out["items"] = items
	return out, nil
}

func (q *request) streamScope(w worker) string {
	return q.scope("worker", w.ID, w.Epoch, w.Authority, q.Session)
}

func (q *request) resource(w worker, kind, id string) (object, Access, error) {
	v := w.Resources[kind][id]
	a := w.Resources["attempt"][field(v, "attemptId")]
	if v == nil || a == nil {
		return nil, Access{}, ts.ErrNotFound
	}
	access := Access{Worker: w.ID, Project: field(a, "projectId"), Task: field(a, "taskId"), Attempt: field(a, "attemptId")}
	switch kind {
	case "session":
		if !slices.Contains(a["sessionIds"].([]any), any(id)) {
			return nil, access, ts.ErrNotFound
		}
		access.Operation = "getSession"
		access.Session = id
	case "report":
		if a["reportId"] != id {
			return nil, access, ts.ErrNotFound
		}
		access.Operation = "getReport"
		access.Report = id
	case "attempt":
		access.Operation = "getAttempt"
	}
	if !q.canReadAttempt(a) || !q.allowed(access) {
		return nil, access, denied
	}
	return v, access, nil
}

func (q *request) projection(dst http.ResponseWriter) (any, error) {
	if q.Operation == "listTaskAttempts" || q.Operation == "listWorkers" {
		return q.projectionPage()
	}
	if _, ok := q.cfg.Workers[q.Worker]; !ok {
		return nil, ts.ErrNotFound
	}
	w, err := load(q.db, q.Worker)
	if err != nil {
		return nil, err
	}
	if !q.allowed(Access{Operation: "getSnapshot", Worker: w.ID}) {
		return nil, denied
	}
	if q.Operation == "getSnapshot" {
		modules := []object{}
		for _, id := range slices.Sorted(maps.Keys(w.Resources["module"])) {
			modules = append(modules, w.Resources["module"][id])
		}
		cursor, err := q.cursor(q.streamScope(w), decimal(w.Position))
		return object{"worker": q.summary(w), "cursor": cursor, "modules": modules, "metrics": w.Resources["metrics"]["metrics"]}, err
	}
	if !q.authority(q, &w) {
		return nil, denied
	}
	switch q.Operation {
	case "getAttempt":
		v, _, err := q.resource(w, "attempt", q.Attempt)
		return v, err
	case "getSession":
		v, _, err := q.resource(w, "session", q.Session)
		if err != nil {
			return nil, err
		}
		v["cursor"], err = q.cursor(q.streamScope(w), decimal(w.Position))
		return v, err
	case "getReport":
		v, a, err := q.resource(w, "report", q.Report)
		if err != nil {
			return nil, err
		}
		for _, item := range v["artifacts"].([]any) {
			art := item.(object)
			_, ok := q.blob(a, art)
			art["available"] = ok
		}
		return v, nil
	case "downloadArtifact":
		return nil, q.download(dst, w)
	}
	return nil, invalid
}

func (q *request) blob(a Access, art object) (storage.Object, bool) {
	a.Operation = "downloadArtifact"
	a.Artifact = field(art, "artifactId")
	// Worker.Snapshot cannot attest to availability in the Backend's store.
	// Only the authorized reader and an exact Stat match can establish it.
	if q.cfg.Blobs == nil || !q.allowed(a) {
		return storage.Object{}, false
	}
	want := storage.Object{ProjectID: a.Project, ArtifactID: a.Artifact, SizeBytes: int64(art["sizeBytes"].(float64)), SHA256: field(art, "sha256")}
	got, err := q.cfg.Blobs.Stat(q, a.Project, a.Artifact)
	return want, err == nil && want == got
}
func (q *request) download(dst http.ResponseWriter, w worker) error {
	var selected object
	var access Access
	for id, rep := range w.Resources["report"] {
		// A superseded report can still reference the very same patch.
		// Only the attempt's current report can authorize a download.
		if w.Resources["attempt"][field(rep, "attemptId")]["reportId"] != id {
			continue
		}
		for _, item := range rep["artifacts"].([]any) {
			art := item.(object)
			if art["artifactId"] != q.Artifact {
				continue
			}
			_, a, err := q.resource(w, "report", id)
			if err != nil {
				return err
			}
			if selected != nil && (a != access || selected["sha256"] != art["sha256"] || selected["sizeBytes"] != art["sizeBytes"]) {
				return ts.ErrState
			}
			selected = art
			access = a
		}
	}
	if selected == nil {
		return ts.ErrNotFound
	}
	obj, ok := q.blob(access, selected)
	if !ok {
		return denied
	}
	file, err := q.cfg.Blobs.Open(q, obj)
	if err != nil {
		return ts.ErrUnavailable
	}
	defer file.Close()
	dst.Header().Set("Content-Type", "application/octet-stream")
	dst.Header().Set("Content-Disposition", "attachment")
	dst.Header().Set("Content-Length", strconv.FormatInt(obj.SizeBytes, 10))
	dst.WriteHeader(200)
	// Once streaming has started a short read is signalled by Content-Length,
	// never by appending an error document to the object.
	_, _ = io.CopyN(dst, file, obj.SizeBytes)
	return nil
}
