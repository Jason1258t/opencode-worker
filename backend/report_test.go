package backend

import (
	"crypto/sha256"
	"fmt"
	"maps"
	"reflect"
	"strings"
	"testing"

	"github.com/coder/websocket"
)

const patchURL = workerURL + "/artifacts/file/content"

func (r *rig) delivery(task string) (object, object) {
	var panel object
	fixture(r.t, "panel", &panel)
	a, report := panel["Attempt"].(object), panel["Report"].(object)
	a["taskId"], a["sessionIds"], a["status"], a["reportId"] = task, []any{}, "delivering", "r1"
	report["artifacts"] = []any{object{
		"name": "result.patch", "artifactId": "file", "sizeBytes": 5,
		"sha256": r.cfg.Blobs.(blobs).obj.SHA256, "available": false,
	}}
	return a, report
}

func reportSnapshot(t *testing.T, ws *websocket.Conn, first uint64, a, report object) {
	t.Helper()
	sendWorker(t, ws, object{"type": "snapshot.begin", "seq": decimal(first)})
	sendWorker(t, ws, object{"type": "attempt.upsert", "seq": decimal(first + 1), "value": a})
	sendWorker(t, ws, object{"type": "report.upsert", "seq": decimal(first + 2), "value": report})
	sendWorker(t, ws, object{"type": "snapshot.end", "seq": decimal(first + 3)})
}

func TestReportReplacement(t *testing.T) {
	r := setup(t)
	task := r.create("patch")
	_, id := r.connect("boot", r.authority)
	ws := r.events("boot", id, "0")
	a, report := r.delivery(task)
	reportSnapshot(t, ws, 1, a, report)
	ack(t, ws, "4")

	check := func(attempt, want object) {
		t.Helper()
		got := r.get(workerURL+"/attempts/a1", "Attempt")
		items := r.get(tasks+"/"+task+"/attempts", "AttemptPage")["items"].([]any)
		if len(items) != 1 || !reflect.DeepEqual(got, items[0]) ||
			got["status"] != attempt["status"] || got["reportId"] != want["reportId"] {
			t.Fatalf("attempt %v, page %v", got, items)
		}
		rep := r.get(workerURL+"/reports/"+field(want, "reportId"), "Report")
		if rep["attemptId"] != "a1" || rep["reportId"] != want["reportId"] || rep["packageId"] != report["packageId"] ||
			!reflect.DeepEqual(rep["receipts"], want["receipts"]) {
			t.Fatal(rep)
		}
		art := rep["artifacts"].([]any)[0].(object)
		code, data, err := r.call("owner", origin, "GET", patchURL, "", "", nil)
		must(t, err)
		if code != 200 || art["available"] != true || art["artifactId"] != "file" || art["sha256"] != fmt.Sprintf("%x", sha256.Sum256(data)) {
			t.Fatalf("download %d %s, artifact %v", code, data, art)
		}
	}
	check(a, report)
	cursor := field(r.get(workerURL+"/snapshot", "Snapshot"), "cursor")
	final, confirmed := maps.Clone(a), maps.Clone(report)
	final["status"], final["reportId"], confirmed["reportId"] = "completed", "r2", "r2"
	confirmed["receipts"] = []any{
		object{"operationId": "op1", "kind": "branch", "status": "confirmed", "evidence": "branch-ref"},
		object{"operationId": "op2", "kind": "terminal", "status": "confirmed", "evidence": "done"},
	}
	sendWorker(t, ws, object{"type": "attempt.upsert", "seq": "5", "value": final})
	ack(t, ws, "5")
	r.do("GET", workerURL+"/reports/r1", "", "", nil, 404, "")
	r.do("GET", patchURL, "", "", nil, 404, "")
	sendWorker(t, ws, object{"type": "report.upsert", "seq": "6", "value": confirmed})
	ack(t, ws, "6")
	check(final, confirmed)

	ws.CloseNow()
	r.shutdown()
	cfg := r.cfg
	cfg.Allow = func(actor string, access Access) bool {
		return actor == "owner" || actor == "preliminary" && access.Report != "r2"
	}
	r = start(t, cfg, r.tasks, r.pki)
	check(final, confirmed)
	for _, path := range []string{workerURL + "/reports/r2", patchURL} {
		code, _, err := r.call("preliminary", origin, "GET", path, "", "", nil)
		must(t, err)
		if code != 403 {
			t.Fatalf("preliminary report reader got %d on %s", code, path)
		}
	}
	_, id = r.connect("boot", r.authority)
	ws = r.events("boot", id, "6")
	sub := r.subscribe("owner", object{"workerId": "w1"}, cursor)
	readFrame(t, sub, "server", "ready")
	for _, event := range []struct{ kind, id string }{{"attempt", "a1"}, {"report", "r2"}} {
		v := readFrame(t, sub, "server", "worker.changed")
		if v["resource"] != event.kind || v["id"] != event.id {
			t.Fatal(v)
		}
	}
	// Replay an old snapshot and a duplicate after reconnect.
	reportSnapshot(t, ws, 1, a, report)
	sendWorker(t, ws, object{"type": "attempt.upsert", "seq": "5", "value": a})
	for range 5 {
		ack(t, ws, "6")
	}
	check(final, confirmed)
	r.do("GET", workerURL+"/reports/r1", "", "", nil, 404, "")

	// A stale projection can also arrive under fresh sequence numbers.
	reportSnapshot(t, ws, 7, a, report)
	readFrame(t, ws, "backend", "resync")
	check(final, confirmed)
	cursor = field(r.get(workerURL+"/snapshot", "Snapshot"), "cursor")
	reportSnapshot(t, ws, 11, final, confirmed)
	ack(t, ws, "14")
	resumed := r.subscribe("owner", object{"workerId": "w1"}, cursor)
	readFrame(t, resumed, "server", "ready")
	readFrame(t, resumed, "server", "reset")
	check(final, confirmed)
}

func TestReportBinding(t *testing.T) {
	r := setup(t)
	task := r.create("patch")
	_, id := r.connect("boot", r.authority)
	ws := r.events("boot", id, "0")
	a, report := r.delivery(task)
	reportSnapshot(t, ws, 1, a, report)
	ack(t, ws, "4")
	foreign := maps.Clone(a)
	foreign["projectId"] = "foreign"
	reportSnapshot(t, ws, 5, foreign, report)
	readFrame(t, ws, "backend", "resync")
	foreign["attemptId"] = "a2"
	rebound := maps.Clone(report)
	rebound["attemptId"] = "a2"
	reportSnapshot(t, ws, 9, foreign, rebound)
	readFrame(t, ws, "backend", "resync")
	if r.get(workerURL+"/attempts/a1", "Attempt")["projectId"] != "site" {
		t.Fatal("project changed")
	}
	reportSnapshot(t, ws, 13, a, report)
	ack(t, ws, "16")
	foreign["reportId"], rebound["reportId"] = "r2", "r2"
	sendWorker(t, ws, object{"type": "attempt.upsert", "seq": "17", "value": foreign})
	ack(t, ws, "17")
	sendWorker(t, ws, object{"type": "report.upsert", "seq": "18", "value": rebound})
	ack(t, ws, "18")
	if r.get(workerURL+"/reports/r2", "Report")["artifacts"].([]any)[0].(object)["available"] != false {
		t.Fatal("foreign project matched local blob")
	}
	r.do("GET", patchURL, "", "", nil, 409, "")
	sendWorker(t, ws, object{"type": "remove", "resource": "report", "seq": "19", "id": "r1"})
	ack(t, ws, "19")
	r.do("GET", patchURL, "", "", nil, 403, "")

	ws.CloseNow()
	r.shutdown()
	cfg := r.cfg
	cfg.Allow = func(_ string, access Access) bool { return access.Project != "foreign" }
	r = start(t, cfg, r.tasks, r.pki)
	for _, path := range []string{workerURL + "/attempts/a2", workerURL + "/reports/r2", patchURL} {
		r.do("GET", path, "", "", nil, 403, "")
	}
}

func TestConflictingPatchMetadata(t *testing.T) {
	r := setup(t)
	_, id := r.connect("boot", r.authority)
	ws := r.events("boot", id, "0")
	a, report := r.delivery(r.create("patch"))
	patch := report["artifacts"].([]any)[0].(object)
	for i, mismatch := range []object{{"sha256": strings.Repeat("0", 64)}, {"sizeBytes": 6}} {
		other := maps.Clone(patch)
		maps.Copy(other, mismatch)
		report["artifacts"] = []any{patch, other}
		first := uint64(4*i + 1)
		reportSnapshot(t, ws, first, a, report)
		ack(t, ws, decimal(first+3))
		r.do("GET", patchURL, "", "", nil, 409, "")
	}
}
