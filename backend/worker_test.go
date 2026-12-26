package backend

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"forge.local/backend/demo"
	pb "forge.local/backend/internal/control"
	storage "forge.local/contracts/storage/v1"
	"github.com/coder/websocket"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type testPKI struct {
	server, client, other *tls.Config
	pin                   [32]byte
}

func certificates(t *testing.T) testPKI {
	now := time.Now()
	issue := func(serial int64, parent *x509.Certificate, signer ed25519.PrivateKey) (tls.Certificate, *x509.Certificate) {
		pub, key, err := ed25519.GenerateKey(rand.Reader)
		must(t, err)
		tpl := &x509.Certificate{SerialNumber: big.NewInt(serial), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}}
		if parent == nil {
			tpl.BasicConstraintsValid = true
			tpl.IsCA = true
			tpl.KeyUsage |= x509.KeyUsageCertSign
			parent = tpl
			signer = key
		}
		der, err := x509.CreateCertificate(rand.Reader, tpl, parent, pub, signer)
		must(t, err)
		cert, err := x509.ParseCertificate(der)
		must(t, err)
		return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, cert
	}
	root, ca := issue(1, nil, nil)
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	conf := func(n int64) *tls.Config {
		leaf, _ := issue(n, ca, root.PrivateKey.(ed25519.PrivateKey))
		return &tls.Config{RootCAs: pool, ClientCAs: pool, ClientAuth: tls.RequireAndVerifyClientCert, Certificates: []tls.Certificate{leaf}, MinVersion: tls.VersionTLS13}
	}
	client := conf(3)
	return testPKI{conf(2), client, conf(4), sha256.Sum256(client.Certificates[0].Certificate[0])}
}

type blobs struct {
	storage.BlobStore
	obj storage.Object
}

func (b blobs) Stat(_ context.Context, p, id string) (storage.Object, error) {
	if b.obj.ProjectID != p || b.obj.ArtifactID != id {
		return storage.Object{}, fmt.Errorf("wrong target")
	}
	return b.obj, nil
}
func (b blobs) Open(_ context.Context, obj storage.Object) (io.ReadCloser, error) {
	if b.obj != obj {
		return nil, fmt.Errorf("wrong reference")
	}
	return io.NopCloser(strings.NewReader("proof")), nil
}

type rig struct {
	*Server
	panelClient
	pki             testPKI
	tasks           *demo.Tasks
	authority       string
	grpcAddr, wsURL string
	shutdown        func()
}

func setup(t *testing.T) *rig {
	tasks := demo.NewTasks()
	authority, _ := tasks.AuthorityID(t.Context())
	cfg := baseConfig(t)
	cfg.HeartbeatSeconds = 2
	pki := certificates(t)
	cfg.Workers = map[string]Enrollment{"w1": {Name: "Home", AuthorityID: authority, CertificateSHA256: pki.pin, Capabilities: []string{"pause", "resume", "cancelAttempt", "sessions"}}}
	sum := sha256.Sum256([]byte("proof"))
	cfg.Blobs = blobs{obj: storage.Object{ProjectID: "site", ArtifactID: "file", SizeBytes: 5, SHA256: hex.EncodeToString(sum[:])}}
	return start(t, cfg, tasks, pki)
}
func start(t *testing.T, cfg Config, tasks *demo.Tasks, pki testPKI) *rig {
	s, err := New(cfg, tasks, tasks)
	must(t, err)
	addr, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	g := s.ControlServer(pki.server)
	go g.Serve(addr)
	ws := httptest.NewUnstartedServer(s.WorkerEvents())
	ws.TLS = pki.server.Clone()
	ws.StartTLS()
	authority, _ := tasks.AuthorityID(t.Context())
	r := &rig{Server: s, panelClient: panel(t, s), tasks: tasks, pki: pki, authority: authority, grpcAddr: addr.Addr().String(), wsURL: "wss" + strings.TrimPrefix(ws.URL, "https") + "/internal/worker/v1/events"}
	r.shutdown = func() { g.Stop(); ws.Close(); s.Close() }
	t.Cleanup(r.shutdown)
	return r
}

type peerStream = grpc.BidiStreamingClient[pb.WorkerFrame, pb.BackendFrame]

func state(n uint64, pause bool) *pb.State {
	return &pb.State{Revision: n, Paused: pause, ObservedAt: timestamppb.Now(), Active: 1}
}
func (r *rig) dial(tlsCfg *tls.Config, id, epoch, authority string) (peerStream, context.CancelFunc) {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(r.t.Context(), 20*time.Second)
	conn, err := grpc.NewClient(r.grpcAddr, grpc.WithTransportCredentials(credentials.NewTLS(tlsCfg)))
	must(r.t, err)
	r.t.Cleanup(func() { cancel(); conn.Close() })
	c, err := pb.NewWorkerControlClient(conn).Connect(ctx)
	must(r.t, err)
	must(r.t, c.Send(&pb.WorkerFrame{Body: &pb.WorkerFrame_Hello{Hello: &pb.Hello{WorkerId: id, Epoch: epoch, Version: "test", TaskAuthorityId: authority, Initial: state(1, false), Capabilities: []string{"pause", "resume", "cancelAttempt", "unexpected"}}}}))
	return c, cancel
}
func recv(t *testing.T, c peerStream) *pb.BackendFrame {
	t.Helper()
	f, err := c.Recv()
	must(t, err)
	return f
}
func (r *rig) connect(epoch, authority string) (peerStream, string) {
	c, _ := r.dial(r.pki.client, "w1", epoch, authority)
	h := recv(r.t, c).GetWelcome()
	if h == nil || h.ConnectionId == "" || !slices.Equal(h.EnabledCapabilities, []string{"pause", "resume", "cancelAttempt"}) {
		r.t.Fatal(h)
	}
	return c, h.ConnectionId
}
func (r *rig) open(epoch, id string, cert *tls.Config) (*websocket.Conn, error) {
	ctx, cancel := context.WithTimeout(r.t.Context(), 4*time.Second)
	defer cancel()
	tr := &http.Transport{TLSClientConfig: cert}
	r.t.Cleanup(tr.CloseIdleConnections)
	c, _, err := websocket.Dial(ctx, r.wsURL, &websocket.DialOptions{HTTPClient: &http.Client{Transport: tr}})
	if err != nil {
		return nil, err
	}
	r.t.Cleanup(func() { c.CloseNow() })
	err = sendJSON(ctx, c, object{"type": "open", "workerId": "w1", "epoch": epoch, "connectionId": id})
	return c, err
}
func (r *rig) events(epoch, id, after string) *websocket.Conn {
	r.t.Helper()
	c, err := r.open(epoch, id, r.pki.client)
	must(r.t, err)
	if got := readFrame(r.t, c, "backend", "resume")["after"]; got != after {
		r.t.Fatalf("resume %v want %s", got, after)
	}
	return c
}
func sendWorker(t *testing.T, c *websocket.Conn, v object) {
	t.Helper()
	must(t, schemas["worker"].Validate(v))
	must(t, sendJSON(t.Context(), c, v))
}
func ack(t *testing.T, c *websocket.Conn, through string) {
	t.Helper()
	if got := readFrame(t, c, "backend", "ack")["through"]; got != through {
		t.Fatalf("ack %v want %s", got, through)
	}
}
func (r *rig) snapshot(c *websocket.Conn, task string) {
	var frames []object
	fixture(r.t, "worker-stream", &frames)
	frames[3]["value"].(object)["taskId"] = task
	for _, f := range frames[2:6] {
		sendWorker(r.t, c, f)
	}
	ack(r.t, c, "4")
}
func (r *rig) wait(path, model string, ok func(object) bool) object {
	r.t.Helper()
	stop := time.Now().Add(4 * time.Second)
	for {
		v := r.get(path, model)
		if ok(v) {
			return v
		}
		if time.Now().After(stop) {
			r.t.Fatal(v)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestEnrollmentAndFencing(t *testing.T) {
	r := setup(t)
	for _, tc := range []struct {
		id   string
		cert *tls.Config
	}{{"w2", r.pki.client}, {"w1", r.pki.other}} {
		c, _ := r.dial(tc.cert, tc.id, "boot", r.authority)
		if _, err := c.Recv(); err == nil {
			t.Fatal("unregistered peer")
		}
	}
	if _, err := r.open("boot", "x", r.pki.other); err == nil {
		t.Fatal("unregistered WSS")
	}
	c, old := r.connect("boot", r.authority)
	ws := r.events("boot", old, "0")
	must(t, c.Send(&pb.WorkerFrame{Body: &pb.WorkerFrame_Heartbeat{Heartbeat: &pb.Heartbeat{Revision: 5}}}))
	if recv(t, c).GetRequestState() == nil {
		t.Fatal("missing state reconciliation")
	}
	must(t, c.Send(&pb.WorkerFrame{Body: &pb.WorkerFrame_State{State: state(5, true)}}))
	r.wait(workerURL+"/snapshot", "Snapshot", func(v object) bool { return v["worker"].(object)["revision"] == "5" })
	_, next := r.connect("boot", r.authority)
	if next == old {
		t.Fatal("reused connection ID")
	}
	if _, err := c.Recv(); err == nil {
		t.Fatal("control not fenced")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, _, err := ws.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatal("old WSS not closed")
	}
	if r.get(workerURL+"/snapshot", "Snapshot")["worker"].(object)["paused"] != true {
		t.Fatal("rolled back same epoch")
	}
	staleWS, err := r.open("boot", old, r.pki.client)
	must(t, err)
	if _, _, err := staleWS.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatal("stale open")
	}
	r.connect("new", r.authority)
	staleConn, _ := r.dial(r.pki.client, "w1", "boot", r.authority)
	if _, err := staleConn.Recv(); err == nil {
		t.Fatal("retired epoch")
	}
	if r.post(workerURL+"/commands", "bad", object{"action": "pause", "expectedEpoch": "boot"}, 409, "")["code"] != "stale_epoch" {
		t.Fatal("stale command")
	}
}

func TestWrongAuthority(t *testing.T) {
	r := setup(t)
	task := r.create("a")
	_, id := r.connect("boot", "another-db")
	ws := r.events("boot", id, "0")
	r.snapshot(ws, task)
	if len(r.get(tasks+"/"+task+"/attempts", "AttemptPage")["items"].([]any)) != 0 {
		t.Fatal("cross-source join")
	}
	r.do("GET", workerURL+"/attempts/a1", "", "", nil, 403, "")
	r.do("GET", workerURL+"/sessions/s1", "", "", nil, 403, "")
	r.post(workerURL+"/commands", "cancel", object{"action": "cancelAttempt", "attemptId": "a1", "expectedEpoch": "boot"}, 403, "")
}

func TestEventsAndBlobs(t *testing.T) {
	r := setup(t)
	task := r.create("task")
	_, id := r.connect("boot", r.authority)
	ws := r.events("boot", id, "0")
	r.snapshot(ws, task)
	if len(r.get(tasks+"/"+task+"/attempts", "AttemptPage")["items"].([]any)) != 1 {
		t.Fatal("attempt missing")
	}
	r.get(workerURL+"/attempts/a1", "Attempt")
	path := workerURL + "/sessions/s1"
	scope := object{"workerId": "w1", "sessionId": "s1"}
	initial := r.get(path, "Session")
	code, _, err := r.call("observer", origin, "GET", path, "", "", nil)
	must(t, err)
	if code != 403 {
		t.Fatal(code)
	}
	restricted := r.subscribe("observer", scope, field(initial, "cursor"))
	ctx, stop := context.WithTimeout(t.Context(), 3*time.Second)
	defer stop()
	if _, _, err := restricted.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatal(err)
	}
	var live []object
	fixture(t, "live-stream", &live)
	send := func(line object, seq string) {
		sendWorker(t, ws, object{"type": "session.line", "sessionId": "s1", "seq": seq, "line": line})
		ack(t, ws, seq)
	}
	send(live[2]["line"].(object), "5")
	sub := r.subscribe("owner", scope, field(initial, "cursor"))
	readFrame(t, sub, "server", "ready")
	readFrame(t, sub, "server", "session.line")
	send(live[3]["line"].(object), "6")
	send(live[2]["line"].(object), "6")
	send(live[2]["line"].(object), "7")
	if readFrame(t, sub, "server", "session.line")["line"].(object)["revision"] != "2" {
		t.Fatal("revision lost")
	}
	lines := r.get(path, "Session")["lines"].([]any)
	if len(lines) != 2 || lines[1].(object)["revision"] != "2" {
		t.Fatal(lines)
	}
	secret := live[3]["line"].(object)
	secret["revision"] = "3"
	secret["text"] = "Authorization: Bearer privateVALUE"
	send(secret, "8")
	if bytes.Contains(encode(readFrame(t, sub, "server", "session.line")), []byte("privateVALUE")) {
		t.Fatal("secret leaked")
	}
	w, err := load(r.db, "w1")
	must(t, err)
	if bytes.Contains(encode(w), []byte("privateVALUE")) {
		t.Fatal("secret persisted")
	}
	snap := r.get(workerURL+"/snapshot", "Snapshot")
	wsub := r.subscribe("owner", object{"workerId": "w1"}, field(snap, "cursor"))
	readFrame(t, wsub, "server", "ready")
	var panel object
	fixture(t, "panel", &panel)
	a := panel["Attempt"].(object)
	a["taskId"] = task
	a["reportId"] = "r1"
	sendWorker(t, ws, object{"type": "attempt.upsert", "seq": "9", "value": a})
	ack(t, ws, "9")
	if readFrame(t, wsub, "server", "worker.changed")["resource"] != "attempt" {
		t.Fatal("attempt notification")
	}
	report := panel["Report"].(object)
	// Worker.Snapshot calls report(..., false): availability is local to each reader.
	report["artifacts"] = []any{
		object{"name": "proof", "sizeBytes": 5, "artifactId": "file", "sha256": r.cfg.Blobs.(blobs).obj.SHA256, "available": false},
		object{"name": "absent", "sizeBytes": 5, "artifactId": "missing", "sha256": r.cfg.Blobs.(blobs).obj.SHA256, "available": true},
	}
	sendWorker(t, ws, object{"type": "report.upsert", "seq": "10", "value": report})
	ack(t, ws, "10")
	rep := r.get(workerURL+"/reports/r1", "Report")
	if rep["receipts"].([]any)[0].(object)["status"] != "unknown" || !rep["artifacts"].([]any)[0].(object)["available"].(bool) {
		t.Fatal(rep)
	}
	if rep["artifacts"].([]any)[1].(object)["available"] != false {
		t.Fatal("unverified artifact advertised")
	}
	r.do("GET", workerURL+"/artifacts/missing/content", "", "", nil, 403, "")
	for actor, want := range map[string]int{"owner": 200, "observer": 403} {
		code, data, err := r.call(actor, origin, "GET", workerURL+"/artifacts/file/content", "", "", nil)
		must(t, err)
		if code != want || code == 200 && string(data) != "proof" {
			t.Fatal(code, string(data))
		}
	}
	// Even a positive hint cannot override an incorrect digest for an existing ID.
	art := report["artifacts"].([]any)[0].(object)
	art["available"] = true
	art["sha256"] = strings.Repeat("0", 64)
	sendWorker(t, ws, object{"type": "report.upsert", "seq": "11", "value": report})
	ack(t, ws, "11")
	if r.get(workerURL+"/reports/r1", "Report")["artifacts"].([]any)[0].(object)["available"] != false {
		t.Fatal("mismatched hash advertised")
	}
	r.do("GET", workerURL+"/artifacts/file/content", "", "", nil, 403, "")
	sendWorker(t, ws, object{"type": "remove", "resource": "session", "id": "s1", "seq": "13"})
	if readFrame(t, ws, "backend", "resync")["reason"] != "gap" {
		t.Fatal("gap not detected")
	}
	sendWorker(t, ws, object{"type": "snapshot.begin", "seq": "20"})
	ws.CloseNow()
	ws = r.events("boot", id, "11")
	r.get(path, "Session")
	sendWorker(t, ws, object{"type": "snapshot.begin", "seq": "25"})
	readFrame(t, ws, "backend", "resync")
	sendWorker(t, ws, object{"type": "snapshot.begin", "seq": "30"})
	sendWorker(t, ws, object{"type": "snapshot.end", "seq": "31"})
	ack(t, ws, "31")
	r.do("GET", path, "", "", nil, 404, "")
	oldStream := r.subscribe("owner", object{"workerId": "w1"}, field(snap, "cursor"))
	readFrame(t, oldStream, "server", "ready")
	readFrame(t, oldStream, "server", "reset")
}

func statusFrame(id, epoch string, phase pb.Phase, st *pb.State) *pb.WorkerFrame {
	return &pb.WorkerFrame{Body: &pb.WorkerFrame_Status{Status: &pb.CommandStatus{CommandId: id, CommandEpoch: epoch, Phase: phase, ResultingState: st, RecordedAt: timestamppb.Now()}}}
}
func TestChannelIndependenceAndCommands(t *testing.T) {
	r := setup(t)
	path := workerURL + "/commands"
	pause := object{"action": "pause", "expectedEpoch": "boot"}
	r.post(path, "offline", pause, 503, "")
	task := r.create("a")
	c, id := r.connect("boot", r.authority)
	ws := r.events("boot", id, "0")
	r.snapshot(ws, task)
	ws.CloseNow()
	r.wait(workerURL+"/snapshot", "Snapshot", func(v object) bool {
		w := v["worker"].(object)
		return w["eventsOnline"] == false && w["controlOnline"] == true
	})
	for i, action := range []string{"pause", "resume", "cancelAttempt"} {
		body := object{"action": action, "expectedEpoch": "boot"}
		if i == 2 {
			body["attemptId"] = "a1"
		}
		result := r.post(path, action, body, 202, "Command")
		cmd := recv(t, c).GetCommand()
		if cmd == nil || cmd.CommandId != result["commandId"] || cmd.ActorId != "owner" || result["status"] != "pending" || !cmd.ExpiresAt.AsTime().After(time.Now()) {
			t.Fatal(cmd, result)
		}
		if i == 2 {
			if cmd.GetCancelAttempt().GetAttemptId() != "a1" {
				t.Fatal(cmd)
			}
		} else if cmd.GetSetPaused() == nil || cmd.GetSetPaused().Paused != (i == 0) {
			t.Fatal(cmd)
		}
		must(t, c.Send(statusFrame(cmd.CommandId, "boot", pb.Phase_PHASE_ACCEPTED, nil)))
		r.wait(path+"/"+cmd.CommandId, "Command", func(v object) bool { return v["status"] == "accepted" })
		must(t, c.Send(statusFrame(cmd.CommandId, "boot", pb.Phase_PHASE_APPLIED, state(uint64(i+2), i == 0))))
		r.wait(path+"/"+cmd.CommandId, "Command", func(v object) bool { return v["status"] == "applied" })
		replay := r.post(path, action, body, 202, "Command")
		if replay["commandId"] != cmd.CommandId || replay["status"] != "applied" {
			t.Fatal(replay)
		}
		must(t, c.Send(&pb.WorkerFrame{Body: &pb.WorkerFrame_State{State: state(1, i != 0)}}))
		if i == 0 {
			ws = r.events("boot", id, "4")
			r.post(path, "pause", object{"action": "resume", "expectedEpoch": "boot"}, 409, "")
		}
		w := r.get(workerURL+"/snapshot", "Snapshot")["worker"].(object)
		if w["paused"] != (i == 0) || w["active"] != float64(1) {
			t.Fatal(w)
		}
	}
	// The WSS is independent until a new connection ID supersedes it.
	must(t, c.CloseSend())
	r.wait(workerURL+"/snapshot", "Snapshot", func(v object) bool {
		w := v["worker"].(object)
		return w["eventsOnline"] == true && w["controlOnline"] == false
	})
	sendWorker(t, ws, object{"type": "remove", "resource": "session", "id": "s1", "seq": "5"})
	ack(t, ws, "5")
}

func TestLostReceiptRestart(t *testing.T) {
	r := setup(t)
	path := workerURL + "/commands"
	task := r.create("demo")
	c, id := r.connect("before", r.authority)
	ws := r.events("before", id, "0")
	r.snapshot(ws, task)
	old := r.get(workerURL+"/snapshot", "Snapshot")
	body := object{"action": "pause", "expectedEpoch": "before"}
	pending := r.post(path, "intent", body, 202, "Command")
	cmd := recv(t, c).GetCommand()
	if cmd.CommandId != pending["commandId"] {
		t.Fatal(cmd)
	}
	// The double applies once and keeps the receipt. No response reaches Backend.
	receipt := statusFrame(cmd.CommandId, "before", pb.Phase_PHASE_APPLIED, state(10, true))
	r.shutdown()
	r = start(t, r.cfg, r.tasks, r.pki)
	if r.get(path+"/"+cmd.CommandId, "Command")["status"] != "unknown" {
		t.Fatal("lost unknown outcome")
	}
	if r.get(workerURL+"/snapshot", "Snapshot")["worker"].(object)["controlOnline"] != false {
		t.Fatal("stale liveness")
	}
	c, id = r.connect("before", r.authority)
	if recv(t, c).GetLookup().GetCommandId() != cmd.CommandId {
		t.Fatal("command replay instead of lookup")
	}
	r.events("before", id, "4")
	sub := r.subscribe("owner", object{"workerId": "w1"}, field(old, "cursor"))
	readFrame(t, sub, "server", "ready")
	readFrame(t, sub, "server", "worker.changed")
	c, _ = r.connect("after", r.authority)
	lookup := recv(t, c).GetLookup()
	if lookup == nil || lookup.CommandId != cmd.CommandId {
		t.Fatal(lookup)
	}
	must(t, c.Send(receipt))
	r.wait(path+"/"+cmd.CommandId, "Command", func(v object) bool { return v["status"] == "applied" })
	if replay := r.post(path, "intent", body, 202, "Command"); replay["commandId"] != cmd.CommandId || replay["status"] != "applied" {
		t.Fatal(replay)
	}
	w := r.get(workerURL+"/snapshot", "Snapshot")["worker"].(object)
	if w["epoch"] != "after" || w["revision"] != "1" || w["paused"] != false {
		t.Fatal("old receipt overwrote new process", w)
	}
	must(t, c.Send(&pb.WorkerFrame{Body: &pb.WorkerFrame_Heartbeat{Heartbeat: &pb.Heartbeat{Revision: 2}}}))
	if recv(t, c).GetRequestState() == nil {
		t.Fatal("unexpected second effect")
	}
	readFrame(t, r.subscribe("owner", object{"workerId": "w1"}, field(old, "cursor")), "server", "reset")
}

func TestHeartbeatAndMissingReceipt(t *testing.T) {
	t.Parallel()
	r := setup(t)
	c, _ := r.connect("live", r.authority)
	path := workerURL + "/commands"
	pending := r.post(path, "lost", object{"action": "pause", "expectedEpoch": "live"}, 202, "Command")
	cmd := recv(t, c).GetCommand()
	if cmd.CommandId != pending["commandId"] {
		t.Fatal(cmd)
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 8 {
			<-tick.C
			if c.Send(&pb.WorkerFrame{Body: &pb.WorkerFrame_Heartbeat{Heartbeat: &pb.Heartbeat{Revision: 1}}}) != nil {
				return
			}
		}
	}()
	if recv(t, c).GetLookup().GetCommandId() != cmd.CommandId {
		t.Fatal("missing lookup on healthy stream")
	}
	if r.get(path+"/"+cmd.CommandId, "Command")["status"] != "unknown" {
		t.Fatal("missed receipt not marked")
	}
	<-done
	must(t, c.Send(statusFrame(cmd.CommandId, "live", pb.Phase_PHASE_APPLIED, state(2, true))))
	r.wait(path+"/"+cmd.CommandId, "Command", func(v object) bool { return v["status"] == "applied" })
}

func TestMissedHeartbeats(t *testing.T) {
	t.Parallel()
	r := setup(t)
	c, _ := r.connect("silent", r.authority)
	start := time.Now()
	if _, err := c.Recv(); err == nil || time.Since(start) > 10*time.Second {
		t.Fatal("heartbeat watchdog", err)
	}
	r.wait(workerURL+"/snapshot", "Snapshot", func(v object) bool { return v["worker"].(object)["controlOnline"] == false })
}
func TestInvalidControlFrames(t *testing.T) {
	r := setup(t)
	for i, frame := range []*pb.WorkerFrame{{}, statusFrame("x", "boot", pb.Phase_PHASE_UNSPECIFIED, nil), statusFrame("x", "boot", pb.Phase_PHASE_APPLIED, nil)} {
		c, _ := r.connect(fmt.Sprint(i), r.authority)
		must(t, c.Send(frame))
		if _, err := c.Recv(); err == nil {
			t.Fatal("accepted invalid control frame")
		}
	}
}
func TestTailBoundAndRedaction(t *testing.T) {
	session := object{"lines": []any{}, "truncated": false}
	for i := 110; i > 0; i-- {
		line := object{"eventId": fmt.Sprint(i), "position": fmt.Sprint(i), "revision": "1", "text": "private body", "kind": "tool"}
		redact(line)
		if line["text"] != "[redacted]" {
			t.Fatal(line)
		}
		_, err := mergeLine(session, line)
		must(t, err)
	}
	lines := session["lines"].([]any)
	if len(lines) != 100 || session["truncated"] != true || lines[0].(object)["eventId"] != "11" || lines[99].(object)["eventId"] != "110" {
		t.Fatal("tail not bounded and ordered")
	}
}

func TestLookupMissingAfterWorkerRestart(t *testing.T) {
	r := setup(t)
	c, _ := r.connect("old", r.authority)
	path := workerURL + "/commands"
	body := object{"action": "pause", "expectedEpoch": "old"}
	pending := r.post(path, "unseen", body, 202, "Command")
	id := field(pending, "commandId")
	if recv(t, c).GetCommand().GetCommandId() != id {
		t.Fatal("missing initial command")
	}
	c, _ = r.connect("new", r.authority)
	if recv(t, c).GetLookup().GetCommandId() != id {
		t.Fatal("missing lookup")
	}
	// Worker.Lookup has no original epoch if it never durably received this command.
	missing := statusFrame(id, "new", pb.Phase_PHASE_UNKNOWN, nil)
	missing.GetStatus().ReasonCode = "not_found"
	must(t, c.Send(missing))
	must(t, c.Send(&pb.WorkerFrame{Body: &pb.WorkerFrame_Heartbeat{Heartbeat: &pb.Heartbeat{Revision: 2}}}))
	if recv(t, c).GetRequestState() == nil {
		t.Fatal("command replayed or control stream lost")
	}
	replay := r.post(path, "unseen", body, 202, "Command")
	if replay["status"] != "unknown" || replay["commandId"] != id || replay["request"].(object)["expectedEpoch"] != "old" {
		t.Fatal(replay)
	}
	// A positive receipt must still prove the original command epoch.
	must(t, c.Send(statusFrame(id, "new", pb.Phase_PHASE_APPLIED, state(9, true))))
	if _, err := c.Recv(); err == nil {
		t.Fatal("wrong-epoch effect accepted")
	}
	if r.get(path+"/"+id, "Command")["status"] != "unknown" {
		t.Fatal("changed original outcome")
	}
}

func TestOneResyncPerInterruptedSnapshot(t *testing.T) {
	r := setup(t)
	_, id := r.connect("boot", r.authority)
	c := r.events("boot", id, "0")
	sendWorker(t, c, object{"type": "snapshot.begin", "seq": "1"})
	c.CloseNow()
	c = r.events("boot", id, "0")
	// The Worker journal keeps its seq and emits a full batch on resume(0).
	// Frames already in flight must not trigger one more full batch each.
	for _, n := range []string{"5", "7"} {
		sendWorker(t, c, object{"type": "snapshot.begin", "seq": n})
		sendWorker(t, c, object{"type": "snapshot.end", "seq": decimal(number(n) + 1)})
	}
	readFrame(t, c, "backend", "resync")
	ack(t, c, "8")
}
