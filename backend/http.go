package backend

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

type problem struct {
	status int
	code   string
}

func (p problem) Error() string { return p.code }

var (
	invalid = problem{400, "invalid_request"}
	denied  = problem{403, "forbidden"}
	stale   = problem{409, "stale_epoch"}
)

func fail(w http.ResponseWriter, err error) {
	p := problem{503, "unavailable"}
	var specific problem
	switch {
	case errors.As(err, &specific):
		p = specific
	case errors.Is(err, ts.ErrInvalidRequest):
		p = problem{400, "invalid_request"}
	case errors.Is(err, ts.ErrInvalidDependency):
		p = problem{422, "invalid_dependency"}
	case errors.Is(err, ts.ErrConflict):
		p = problem{412, "revision_conflict"}
	case errors.Is(err, ts.ErrKeyReuse):
		p = problem{409, "idempotency_conflict"}
	case errors.Is(err, ts.ErrState):
		p = problem{409, "state_conflict"}
	case errors.Is(err, ts.ErrNotFound), errors.Is(err, sql.ErrNoRows):
		p = problem{404, "not_found"}
	case errors.Is(err, ts.ErrExpired):
		p = problem{410, "cursor_expired"}
	case errors.Is(err, ts.ErrUnknown):
		p = problem{503, "outcome_unknown"}
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.status)
	w.Write(encode(object{"code": p.code, "message": p.code, "requestId": uuid.NewString(), "retryable": p.code == "unavailable" || p.status == 429}))
}

type request struct {
	context.Context
	*Server
	Access
	actor, key string
	rev        uint64
	page       ts.Page
	body       object
}

func (q *request) allowed(a Access) bool { return q.cfg.Allow(q.actor, a) }
func (q *request) scope(parts ...string) string {
	return string(encode(append([]string{q.actor}, parts...)))
}

func (s *Server) Panel() http.Handler {
	mux := chi.NewRouter()
	mux.NotFound(func(w http.ResponseWriter, r *http.Request) { fail(w, ts.ErrNotFound) })
	mux.MethodNotAllowed(func(w http.ResponseWriter, r *http.Request) { fail(w, invalid) })
	route := func(method, path, op, model string, status int) {
		serve := func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			actor := s.cfg.Authenticate(r)
			if actor == "" {
				fail(w, problem{401, "unauthenticated"})
				return
			}
			if method != "GET" || op == "subscribe" || r.Header.Get("Origin") != "" {
				if len(r.Header.Values("Origin")) != 1 || r.Header.Get("Origin") != s.cfg.Origin {
					fail(w, denied)
					return
				}
			}
			for _, v := range chi.RouteContext(r.Context()).URLParams.Values {
				if !idPattern.MatchString(v) {
					fail(w, invalid)
					return
				}
			}
			param := func(k string) string { return chi.URLParam(r, k) }
			a := Access{
				Operation: op, Connection: param("connectionId"), Route: param("routeId"),
				Project: param("projectId"), Task: param("taskId"), Worker: param("workerId"),
				Attempt: param("attemptId"), Session: param("sessionId"), Report: param("reportId"),
				Command: param("commandId"), Artifact: param("artifactId"),
			}
			q := &request{Context: r.Context(), Server: s, Access: a, actor: actor}
			if op == "subscribe" {
				q.stream(w, r)
				return
			}
			ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
			defer cancel()
			q.Context = ctx
			if err := q.parse(r); err != nil {
				fail(w, err)
				return
			}
			access := q.Access
			if op == "getModelMatrix" {
				access.Operation = "listConnections"
			}
			if !q.allowed(access) {
				fail(w, denied)
				return
			}
			var data any
			var err error
			switch op {
			case "listRepositoryProfiles", "connectRepository":
				data, err = q.repositories()
			case "getModelMatrix", "listConnections", "saveConnection", "deleteConnection", "testConnection",
				"listRoutes", "saveRoute", "deleteRoute", "analyticsSummary", "operationsSummary":
				data, err = q.modules()
			case "listProjects", "listTasks", "getTask", "createTask", "replaceTaskFields", "deleteTask", "enqueueTask":
				data, err = q.tasks()
			case "submitCommand", "getCommand":
				data, err = q.command()
			default:
				data, err = q.projection(w)
			}
			if err != nil {
				fail(w, err)
				return
			}
			if op == "downloadArtifact" {
				return
			}
			if status == 204 {
				w.WriteHeader(status)
				return
			}
			b := encode(data)
			if _, err := decode(b, model); err != nil {
				fail(w, ts.ErrUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			w.Write(b)
		}
		if op == "subscribe" {
			serve = s.socketHandler(serve)
		}
		mux.MethodFunc(method, "/api/v1"+path, serve)
	}
	route("GET", "/repository-profiles", "listRepositoryProfiles", "RepositoryProfilePage", 200)
	route("POST", "/repository-profiles", "connectRepository", "RepositoryProfile", 200)
	route("GET", "/model-matrix", "getModelMatrix", "ModelMatrix", 200)
	route("GET", "/connections", "listConnections", "ConnectionPage", 200)
	route("PUT", "/connections/{connectionId}", "saveConnection", "Connection", 200)
	route("DELETE", "/connections/{connectionId}", "deleteConnection", "", 204)
	route("POST", "/connections/{connectionId}/test", "testConnection", "ProbeResult", 200)
	route("GET", "/routes", "listRoutes", "RoutePage", 200)
	route("PUT", "/routes/{routeId}", "saveRoute", "Route", 200)
	route("DELETE", "/routes/{routeId}", "deleteRoute", "", 204)
	route("GET", "/operations", "operationsSummary", "OperationsSummary", 200)
	route("GET", "/analytics", "analyticsSummary", "AnalyticsSummary", 200)
	const tasks = "/projects/{projectId}/tasks"
	const task = tasks + "/{taskId}"
	const worker = "/workers/{workerId}"
	route("GET", "/projects", "listProjects", "ProjectPage", 200)
	route("GET", tasks, "listTasks", "TaskPage", 200)
	route("POST", tasks, "createTask", "Task", 201)
	route("GET", task, "getTask", "Task", 200)
	route("PUT", task, "replaceTaskFields", "Task", 200)
	route("DELETE", task, "deleteTask", "", 204)
	route("POST", task+"/queue", "enqueueTask", "Task", 200)
	route("GET", task+"/attempts", "listTaskAttempts", "AttemptPage", 200)
	route("GET", "/workers", "listWorkers", "WorkerPage", 200)
	route("GET", worker+"/snapshot", "getSnapshot", "Snapshot", 200)
	route("POST", worker+"/commands", "submitCommand", "Command", 202)
	route("GET", worker+"/commands/{commandId}", "getCommand", "Command", 200)
	route("GET", worker+"/attempts/{attemptId}", "getAttempt", "Attempt", 200)
	route("GET", worker+"/sessions/{sessionId}", "getSession", "Session", 200)
	route("GET", worker+"/reports/{reportId}", "getReport", "Report", 200)
	route("GET", worker+"/artifacts/{artifactId}/content", "downloadArtifact", "", 200)
	route("GET", "/events", "subscribe", "", 0)
	return mux
}

func (q *request) parse(r *http.Request) error {
	query := r.URL.Query()
	if q.Operation == "operationsSummary" && query.Has("projectId") {
		if len(query["projectId"]) != 1 || !idPattern.MatchString(query.Get("projectId")) {
			return invalid
		}
		q.Project = query.Get("projectId")
	}
	q.page.Limit = 50
	if query.Has("limit") {
		n, err := strconv.Atoi(query.Get("limit"))
		if err != nil || n < 1 || n > 100 || len(query["limit"]) != 1 {
			return invalid
		}
		q.page.Limit = n
	}
	if query.Has("cursor") {
		q.page.PageToken = query.Get("cursor")
		if !idPattern.MatchString(q.page.PageToken) || len(query["cursor"]) != 1 {
			return invalid
		}
	}
	if r.Method == "GET" {
		return nil
	}
	q.key = r.Header.Get("Idempotency-Key")
	if !idPattern.MatchString(q.key) || len(r.Header.Values("Idempotency-Key")) != 1 {
		return invalid
	}
	if r.Method == "PUT" || r.Method == "DELETE" {
		tag := r.Header.Get("If-Match")
		create := (q.Operation == "saveConnection" || q.Operation == "saveRoute") && tag == `"0"`
		if len(r.Header.Values("If-Match")) != 1 || (!matchPattern.MatchString(tag) && !create) {
			return invalid
		}
		var err error
		q.rev, err = strconv.ParseUint(tag[1:len(tag)-1], 10, 64)
		if err != nil {
			return invalid
		}
	}
	if r.Method == "DELETE" {
		if r.ContentLength != 0 {
			return invalid
		}
		return nil
	}
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if ct != "application/json" {
		return invalid
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20+1))
	if err != nil || len(data) > 1<<20 {
		return invalid
	}
	model := "TaskFields"
	switch q.Operation {
	case "connectRepository":
		model = "RepositoryInput"
	case "saveRoute":
		model = "RouteFields"
	case "saveConnection":
		model = "ConnectionFields"
	case "testConnection":
		model = "ProbeRequest"
	case "enqueueTask":
		model = "QueueRequest"
	case "submitCommand":
		model = "CommandRequest"
	}
	q.body, err = decode(data, model)
	if err != nil {
		return invalid
	}
	if model == "RepositoryInput" {
		if !safeRepository(q.body) {
			return invalid
		}
		q.Project, q.Route = field(q.body, "projectId"), field(q.body, "route")
		q.RepositoryAccess, q.RemoteBranch = field(q.body, "accessId"), field(q.body, "remoteBranch")
	}
	if model == "QueueRequest" {
		q.rev, err = strconv.ParseUint(field(q.body, "expectedRevision"), 10, 64)
		if err != nil {
			return invalid
		}
	}
	q.Action = field(q.body, "action")
	q.Attempt = field(q.body, "attemptId")
	return nil
}
