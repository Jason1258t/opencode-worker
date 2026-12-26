package backend

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"time"

	pb "forge.local/backend/internal/control"
	"github.com/google/uuid"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/peer"
	"google.golang.org/grpc/status"
)

type link struct {
	id, epoch string
	out       chan *pb.BackendFrame
	done      chan struct{}
	cancelWS  context.CancelFunc
	wsID      string
	online    bool
}

func (l *link) revoke() {
	if l.cancelWS != nil {
		l.cancelWS()
	}
	select {
	case <-l.done:
	default:
		close(l.done)
	}
}

func validState(st *pb.State) bool { return st != nil && st.Revision > 0 && st.ObservedAt.IsValid() }
func (w *worker) apply(st *pb.State) {
	if st.Revision <= w.Revision {
		return
	}
	w.Revision = st.Revision
	w.Paused = st.Paused
	w.Active = st.Active
	w.Queued = st.Queued
	w.Observed = st.ObservedAt.AsTime()
	w.changed("snapshot", w.ID)
}

var badFrame = status.Error(codes.InvalidArgument, "invalid frame")
var superseded = status.Error(codes.Aborted, "superseded connection")

func (s *Server) attach(h *pb.Hello) (*link, []string, error) {
	if !idPattern.MatchString(h.Epoch) || !validState(h.Initial) || h.Version == "" {
		return nil, nil, badFrame
	}
	id := h.WorkerId
	caps := []string{}
	for _, c := range h.Capabilities {
		if idPattern.MatchString(c) && slices.Contains(s.cfg.Workers[id].Capabilities, c) && !slices.Contains(caps, c) {
			caps = append(caps, c)
		}
	}
	l := &link{id: uuid.NewString(), epoch: h.Epoch, out: make(chan *pb.BackendFrame, 64), done: make(chan struct{}), online: true}
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.update(id, func(tx *sql.Tx, w *worker) error {
		if w.Epoch != h.Epoch {
			res, err := tx.Exec("INSERT OR IGNORE INTO epochs VALUES (?,?)", id, h.Epoch)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				return superseded
			}
			*w = worker{ID: id, Epoch: h.Epoch, Authority: h.TaskAuthorityId, Resources: map[string]map[string]object{}}
		} else if w.Authority != h.TaskAuthorityId {
			return status.Error(codes.FailedPrecondition, "source changed within epoch")
		}
		w.Control = true
		w.Events = false
		w.Capabilities = caps
		w.apply(h.Initial)
		w.changed("snapshot", id)
		return markUnknown(tx, w)
	})
	if err != nil {
		return nil, nil, err
	}
	if prev := s.links[id]; prev != nil {
		prev.revoke()
	}
	s.links[id] = l
	return l, caps, nil
}

func (s *Server) detach(id string, l *link) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.links[id] != l {
		return
	}
	l.online = false
	// A still-live WSS can continue until the next Connect fences it.
	_ = s.update(id, func(tx *sql.Tx, w *worker) error {
		w.Control = false
		w.changed("snapshot", id)
		return markUnknown(tx, w)
	})
}

type controlStream = grpc.BidiStreamingServer[pb.WorkerFrame, pb.BackendFrame]
type received struct {
	frame *pb.WorkerFrame
	err   error
}

func receive(stream controlStream, ch chan<- received) {
	for {
		f, err := stream.Recv()
		select {
		case ch <- received{f, err}:
		case <-stream.Context().Done():
			return
		}
		if err != nil {
			return
		}
	}
}
func (s *Server) Connect(stream controlStream) error {
	ctx := stream.Context()
	p, ok := peer.FromContext(ctx)
	if !ok {
		return status.Error(codes.Unauthenticated, "missing peer")
	}
	auth, _ := p.AuthInfo.(credentials.TLSInfo)
	id := s.identity(&auth.State)
	if id == "" {
		return status.Error(codes.PermissionDenied, "unregistered worker")
	}
	ch := make(chan received)
	go receive(stream, ch)
	var h *pb.Hello
	select {
	case msg := <-ch:
		h = msg.frame.GetHello()
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(5 * time.Second):
		return status.Error(codes.DeadlineExceeded, "hello timeout")
	}
	if h == nil || h.WorkerId != id {
		return status.Error(codes.PermissionDenied, "invalid hello")
	}
	l, caps, err := s.attach(h)
	if err != nil {
		return transportError(err)
	}
	defer s.detach(id, l)
	period := time.Duration(s.cfg.HeartbeatSeconds) * time.Second
	timer := time.NewTimer(3 * period)
	defer timer.Stop()
	ticker := time.NewTicker(period)
	defer ticker.Stop()
	// Only one goroutine calls Send. Returning from Connect also interrupts
	// a blocked write when the remote peer has stopped reading.
	send := make(chan *pb.BackendFrame)
	failed := make(chan error, 1)
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-l.done:
				return
			case f := <-send:
				if err := stream.Send(f); err != nil {
					failed <- err
					return
				}
			}
		}
	}()
	pending := []*pb.BackendFrame{{Body: &pb.BackendFrame_Welcome{Welcome: &pb.Welcome{ConnectionId: l.id, HeartbeatSeconds: s.cfg.HeartbeatSeconds, EnabledCapabilities: caps}}}}
	looked := map[string]lookupBudget{}
	lookups, err := s.lookups(id, l, looked)
	if err != nil {
		return transportError(err)
	}
	pending = append(pending, lookups...)
	for {
		var dest chan *pb.BackendFrame
		var head *pb.BackendFrame
		if len(pending) > 0 {
			dest = send
			head = pending[0]
		}
		if len(pending) > 1024 {
			return status.Error(codes.ResourceExhausted, "control backlog")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-l.done:
			return superseded
		case err := <-failed:
			return err
		case <-timer.C:
			return status.Error(codes.DeadlineExceeded, "heartbeat timeout")
		case dest <- head:
			pending = pending[1:]
		case f := <-l.out:
			pending = append(pending, f)
		case <-ticker.C:
			frames, err := s.lookups(id, l, looked)
			if err != nil {
				return transportError(err)
			}
			pending = append(pending, frames...)
		case m := <-ch:
			if m.err != nil {
				return m.err
			}
			if m.frame.GetHeartbeat() != nil {
				timer.Reset(3 * period)
			}
			request, err := s.handleFrame(id, l, m.frame)
			if err != nil {
				return transportError(err)
			}
			if request {
				pending = append(pending, &pb.BackendFrame{Body: &pb.BackendFrame_RequestState{RequestState: &pb.RequestState{}}})
			}
		}
	}
}
func transportError(err error) error {
	if errors.Is(err, badFrame) || errors.Is(err, superseded) || status.Code(err) == codes.FailedPrecondition {
		return err
	}
	return status.Error(codes.Unavailable, "control unavailable")
}

func (s *Server) handleFrame(id string, l *link, f *pb.WorkerFrame) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.links[id] != l {
		return false, superseded
	}
	if hb := f.GetHeartbeat(); hb != nil {
		if hb.Revision == 0 {
			return false, badFrame
		}
		w, err := load(s.db, id)
		return hb.Revision > w.Revision, err
	}
	err := s.update(id, func(tx *sql.Tx, w *worker) error {
		switch {
		case validState(f.GetState()):
			w.apply(f.GetState())
			return nil
		case f.GetStatus() != nil:
			return recordStatus(tx, w, f.GetStatus())
		default:
			return badFrame
		}
	})
	return false, err
}
