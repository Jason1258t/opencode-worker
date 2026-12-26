package bridge

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	ts "forge.local/contracts/taskservice/v1"
	fs "forge.local/worker"
	"forge.local/worker/config"
	pb "forge.local/worker/internal/control"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	schema "github.com/santhosh-tekuri/jsonschema/v6"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func check(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}
func pki(t *testing.T, dir string) *tls.Config {
	now := time.Now()
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test-root"}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour)}
	root, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	check(t, e)
	raw, e := x509.CreateCertificate(rand.Reader, ca, ca, &root.PublicKey, root)
	check(t, e)
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: raw})
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(caPEM)
	check(t, os.WriteFile(filepath.Join(dir, "ca"), caPEM, 0600))
	var server tls.Certificate
	for i, name := range []string{"home", "backend"} {
		key, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		check(t, e)
		leaf := &x509.Certificate{SerialNumber: big.NewInt(int64(i + 2)), Subject: pkix.Name{CommonName: name}, NotBefore: ca.NotBefore, NotAfter: ca.NotAfter, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth, x509.ExtKeyUsageServerAuth}}
		raw, e = x509.CreateCertificate(rand.Reader, leaf, ca, &key.PublicKey, root)
		check(t, e)
		cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: raw})
		der, e := x509.MarshalECPrivateKey(key)
		check(t, e)
		pk := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der})
		if i == 0 {
			check(t, os.WriteFile(filepath.Join(dir, "cert"), cert, 0600))
			t.Setenv("FS_TEST_KEY", string(pk))
		} else {
			server, e = tls.X509KeyPair(cert, pk)
			check(t, e)
		}
	}
	return &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{server}, ClientCAs: pool, ClientAuth: tls.RequireAndVerifyClientCert}
}

type link struct {
	stream pb.WorkerControl_ConnectServer
	drop   chan struct{}
	hello  *pb.Hello
}
type backend struct {
	pb.UnimplementedWorkerControlServer
	links chan link
}

func (s *backend) Connect(stream pb.WorkerControl_ConnectServer) error {
	frame, e := stream.Recv()
	if e != nil {
		return e
	}
	l := link{stream: stream, drop: make(chan struct{}), hello: frame.GetHello()}
	select {
	case s.links <- l:
	case <-stream.Context().Done():
		return nil
	}
	select {
	case <-l.drop:
	case <-stream.Context().Done():
	}
	return nil
}
func wait[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(7 * time.Second):
		t.Fatal("timeout")
	}
	panic("unreachable")
}
func (l link) recv(t *testing.T) *pb.WorkerFrame {
	t.Helper()
	ch := make(chan *pb.WorkerFrame, 1)
	go func() { f, _ := l.stream.Recv(); ch <- f }()
	f := wait(t, ch)
	if f == nil {
		t.Fatal("lost gRPC")
	}
	return f
}
func (l link) status(t *testing.T, phase pb.Phase) *pb.CommandStatus {
	t.Helper()
	for range 20 {
		if r := l.recv(t).GetStatus(); r != nil {
			if r.Phase != phase {
				t.Fatalf("expected %v, got %v", phase, r)
			}
			return r
		}
	}
	t.Fatal("no command result")
	return nil
}
func (l link) welcome(t *testing.T, id string) {
	check(t, l.stream.Send(&pb.BackendFrame{Body: &pb.BackendFrame_Welcome{Welcome: &pb.Welcome{ConnectionId: id, HeartbeatSeconds: 1, EnabledCapabilities: []string{"pause", "resume", "cancelAttempt", "sessions"}}}}))
}
func pause(id, epoch string, deadline time.Time) *pb.BackendFrame {
	return &pb.BackendFrame{Body: &pb.BackendFrame_Command{Command: &pb.Command{CommandId: id, ActorId: "tester", ExpectedEpoch: epoch, ExpiresAt: timestamppb.New(deadline), Action: &pb.Command_SetPaused{SetPaused: &pb.SetPaused{Paused: true}}}}}
}
func TestOutboundRecovery(t *testing.T) {
	dir := t.TempDir()
	tc := pki(t, dir)
	listener, e := net.Listen("tcp", "127.0.0.1:0")
	check(t, e)
	svc := &backend{links: make(chan link)}
	rpc := grpc.NewServer(grpc.Creds(credentials.NewTLS(tc.Clone())))
	pb.RegisterWorkerControlServer(rpc, svc)
	go rpc.Serve(listener)
	defer rpc.Stop()
	sockets := make(chan *websocket.Conn, 5)
	web := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/worker/v1/events" || r.TLS.PeerCertificates[0].Subject.CommonName != "home" {
			http.Error(w, "denied", 403)
			return
		}
		socket, e := websocket.Accept(w, r, nil)
		if e == nil {
			sockets <- socket
		}
	}))
	web.TLS = tc.Clone()
	web.StartTLS()
	defer web.Close()
	path := filepath.Join(dir, "profile.yaml")
	t.Setenv("FS_PROJECTS_DIR", "")
	check(t, config.Init(path))
	yaml, e := os.ReadFile(path)
	check(t, e)
	check(t, os.WriteFile(filepath.Join(dir, "demo.yaml"), []byte("version: 1\ndurationMs: 1800\n"), 0600))
	const modules = "modules: [{id: demo, enabled: true, configFile: demo.yaml}]"
	check(t, os.WriteFile(path, []byte(strings.Replace(string(yaml), "modules: []", modules, 1)), 0600))
	c, e := config.Load(path)
	check(t, e)
	c.Backend = &config.Backend{GRPC: listener.Addr().String(), Events: "wss" + strings.TrimPrefix(web.URL, "https") + "/internal/worker/v1/events", CertFile: filepath.Join(dir, "cert"), CAFile: filepath.Join(dir, "ca"), KeyRef: "env:FS_TEST_KEY"}
	var w *fs.Worker
	var shutdown func()
	start := func() link {
		ctx, cancel := context.WithCancel(t.Context())
		w, e = fs.Open(ctx, c, fs.Ports{})
		check(t, e)
		stopped := make(chan bool, 1)
		go func() { Run(ctx, w); stopped <- true }()
		runtimeDone := make(chan error, 1)
		go func() { runtimeDone <- w.Run(ctx) }()
		shutdown = func() { cancel(); wait(t, stopped); check(t, wait(t, runtimeDone)); w.Close() }
		return wait(t, svc.links)
	}
	defer func() {
		if shutdown != nil {
			shutdown()
		}
	}()
	raw, e := os.ReadFile("../../../contracts/worker/v1/events.schema.json")
	check(t, e)
	var spec any
	check(t, json.Unmarshal(raw, &spec))
	compiler := schema.NewCompiler()
	check(t, compiler.AddResource("events.json", spec))
	validator, e := compiler.Compile("events.json")
	check(t, e)
	var socket *websocket.Conn
	read := func() fs.Object {
		ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
		defer cancel()
		var f fs.Object
		check(t, wsjson.Read(ctx, socket, &f))
		check(t, validator.Validate(f))
		return f
	}
	send := func(v fs.Object) { check(t, wsjson.Write(t.Context(), socket, v)) }
	open := func(connection string) {
		socket = wait(t, sockets)
		f := read()
		if f["type"] != "open" || f["connectionId"] != connection || f["epoch"] != w.Status().Epoch {
			t.Fatal(f)
		}
	}
	seq := 0
	snapshot := func() {
		for i := 0; i < 20; i++ {
			f := read()
			seq++
			if f["seq"] != strconv.Itoa(seq) || i == 0 && f["type"] != "snapshot.begin" {
				t.Fatal(f, seq)
			}
			if f["type"] == "snapshot.end" {
				send(fs.Object{"type": "ack", "through": fmt.Sprint(seq)})
				return
			}
		}
		t.Fatal("missing snapshot")
	}
	l := start()
	_, epoch, authority := w.Identity()
	if !slices.Contains(l.hello.Capabilities, "sessions") {
		t.Fatal("session feature missing from Hello")
	}
	if l.hello.TaskAuthorityId != authority || l.hello.Epoch != epoch || l.hello.Initial.Revision == 0 {
		t.Fatal(l.hello)
	}
	l.welcome(t, "first")
	open("first")
	send(fs.Object{"type": "resume", "after": "0"})
	// Backend discards the in-progress snapshot. Without an explicit resync
	// it requires the very next sequence number after its saved cursor.
	partial := read()
	if partial["type"] != "snapshot.begin" || partial["seq"] != "1" {
		t.Fatal(partial)
	}
	socket.CloseNow()
	open("first")
	send(fs.Object{"type": "resume", "after": "0"})
	snapshot()
	send(fs.Object{"type": "resync", "reason": "gap"})
	snapshot()
	// Simulate lost receiver state after the first snapshot was superseded.
	socket.CloseNow()
	open("first")
	send(fs.Object{"type": "resume", "after": "0"})
	gap := read()
	seq++
	if gap["type"] != "snapshot.begin" || gap["seq"] != fmt.Sprint(seq) {
		t.Fatal(gap)
	}
	send(fs.Object{"type": "resync", "reason": "gap"})
	snapshot()
	// All cards travel through TaskService. Disconnect after the first line
	// but before its acknowledgement, and recover the same unacked frame.
	local := func(op string, args []string) any {
		value, e := w.Local(t.Context(), fs.Request{WorkerID: "home", Version: 1, Op: op, Key: op, Root: dir, Args: args, Fields: ts.Fields{Title: "private task title"}, Revision: 1})
		check(t, e)
		return value
	}
	local("project init", []string{"p"})
	task := local("task create", []string{"p"}).(fs.Object)["taskId"].(string)
	local("task queue", []string{"p", task})
	attempt := read()
	seq++
	if attempt["seq"] != fmt.Sprint(seq) || attempt["type"] != "attempt.upsert" {
		t.Fatal(attempt)
	}
	send(fs.Object{"type": "ack", "through": fmt.Sprint(seq)})
	firstLine := read()
	if firstLine["type"] != "session.upsert" || firstLine["seq"] != fmt.Sprint(seq+1) {
		t.Fatal(firstLine)
	}
	socket.CloseNow()
	future := time.Now().Add(time.Minute)
	check(t, l.stream.Send(pause("stale", "other", future)))
	if l.status(t, pb.Phase_PHASE_REJECTED).ReasonCode != "stale_epoch" {
		t.Fatal("epoch")
	}
	check(t, l.stream.Send(pause("expired", epoch, time.Now().Add(-time.Minute))))
	l.status(t, pb.Phase_PHASE_EXPIRED)
	if w.Status().Paused {
		t.Fatal("invalid command applied")
	}
	open("first")
	send(fs.Object{"type": "resume", "after": fmt.Sprint(seq)})
	seen := map[string]bool{}
	for range 4 {
		f := read()
		seq++
		if f["seq"] != fmt.Sprint(seq) || strings.Contains(fmt.Sprint(f), "private task title") {
			t.Fatal(f)
		}
		if len(seen) == 0 && fmt.Sprint(firstLine) != fmt.Sprint(f) {
			t.Fatal("missing replay", f)
		}
		seen[f["type"].(string)] = true
		if f["type"] == "report.upsert" {
			artifact := f["value"].(map[string]any)["artifacts"].([]any)[0].(map[string]any)
			if artifact["available"] != true {
				t.Fatal("verified artifact cannot be served even with a shared store", artifact)
			}
		}
		if f["type"] == "session.line" && f["line"].(map[string]any)["revision"] != "2" {
			t.Fatal(f)
		}
		send(fs.Object{"type": "ack", "through": fmt.Sprint(seq)})
	}
	if !seen["session.line"] || !seen["report.upsert"] || !seen["attempt.upsert"] {
		t.Fatal(seen)
	}
	for l.recv(t).GetHeartbeat() == nil {
	}
	check(t, l.stream.Send(&pb.BackendFrame{Body: &pb.BackendFrame_RequestState{RequestState: &pb.RequestState{}}}))
	for l.recv(t).GetState() == nil {
	}
	close(l.drop)
	l = wait(t, svc.links)
	if l.hello.Epoch != epoch {
		t.Fatal("changed epoch on reconnect")
	}
	l.welcome(t, "second")
	open("second")
	send(fs.Object{"type": "resume", "after": fmt.Sprint(seq)})
	cmd := pause("lost", epoch, future)
	check(t, l.stream.Send(cmd))
	l.status(t, pb.Phase_PHASE_ACCEPTED)
	close(l.drop) // intentionally discard APPLIED
	if !w.Status().Paused {
		t.Fatal("lost local effect")
	}
	shutdown()
	shutdown = nil
	l = start()
	if l.hello.Epoch == epoch || !l.hello.Initial.Paused {
		t.Fatal(l.hello)
	}
	l.welcome(t, "third")
	check(t, l.stream.Send(&pb.BackendFrame{Body: &pb.BackendFrame_Lookup{Lookup: &pb.Lookup{CommandId: "lost"}}}))
	r := l.status(t, pb.Phase_PHASE_APPLIED)
	if r.CommandEpoch != epoch || !r.ResultingState.Paused {
		t.Fatal(r)
	}
	resume := pause("remote-resume", l.hello.Epoch, future)
	resume.GetCommand().GetSetPaused().Paused = false
	check(t, l.stream.Send(resume))
	l.status(t, pb.Phase_PHASE_ACCEPTED)
	resumed := l.status(t, pb.Phase_PHASE_APPLIED)
	if resumed.ResultingState == nil || resumed.ResultingState.Paused || w.Status().Paused {
		t.Fatal("SetPaused(false) did not resume", resumed)
	}
	check(t, l.stream.Send(cmd))
	again := l.status(t, pb.Phase_PHASE_APPLIED)
	items := local("attempt list", []string{"p", task}).([]fs.Object)
	if len(items) != 1 || items[0]["status"] != "completed" {
		t.Fatal("unexpected attempts", items)
	}
	if again.ResultingState.Revision != r.ResultingState.Revision || w.Status().Paused {
		t.Fatal("duplicate replayed")
	}
}

func TestSessionNegotiationOnReconnect(t *testing.T) {
	var j journal
	frames := []fs.Frame{
		{Type: "attempt.upsert", Value: fs.Object{"attemptId": "a", "sessionIds": []string{"s"}}},
		{Type: "session.upsert", Value: fs.Object{"attemptId": "a", "sessionId": "s", "lines": []fs.Object{}}},
	}
	j.configure(true)
	j.project(frames, true)
	if len(j.pending) != 4 {
		t.Fatal(j.pending)
	}
	j.configure(false)
	if j.resume(0) || len(j.pending) != 0 {
		t.Fatal("stale transcript replay")
	}
	j.project(frames, true)
	if len(j.pending) != 3 || len(j.pending[1]["value"].(fs.Object)["sessionIds"].([]string)) != 0 {
		t.Fatal(j.pending)
	}
	if len(frames[0].Value.(fs.Object)["sessionIds"].([]string)) != 1 {
		t.Fatal("mutated source")
	}
	if !j.ack(j.seq) {
		t.Fatal("snapshot end not accepted")
	}
	j.configure(true)
	if j.resume(j.seq) {
		t.Fatal("capability change requires full snapshot")
	}
}
