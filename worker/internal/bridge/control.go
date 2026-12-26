// Package bridge owns only the two outbound, mutually authenticated channels.
package bridge

import (
	"context"
	"crypto/tls"
	"errors"
	"math/rand/v2"
	"regexp"
	"slices"
	"sync"
	"time"

	fs "forge.local/worker"
	pb "forge.local/worker/internal/control"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const timeout = 5 * time.Second

var identifier = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
var capabilities = []string{"pause", "resume", "cancelAttempt", "sessions"}

type bridge struct {
	w            *fs.Worker
	tls          *tls.Config
	grpc, events string
	journal      journal
}

func Run(ctx context.Context, w *fs.Worker) {
	cfg, tc := w.Backend()
	if cfg == nil {
		return
	}
	b := &bridge{w: w, tls: tc, grpc: cfg.GRPC, events: cfg.Events}
	reconnect(ctx, b.connect)
}

// Retry connection establishment only. A burst of six failures opens a
// 30-second cooldown. Operation replay is never part of reconnection.
func reconnect(ctx context.Context, run func(context.Context)) {
	for failures := 0; ctx.Err() == nil; failures++ {
		start := time.Now()
		run(ctx)
		if time.Since(start) > 30*time.Second {
			failures = 0
		}
		delay := 200 * time.Millisecond << min(failures, 5)
		if failures >= 5 {
			delay = 30 * time.Second
			failures = -1
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay + time.Duration(rand.IntN(100))*time.Millisecond):
		}
	}
}
func state(s fs.State) *pb.State {
	return &pb.State{Revision: s.Revision, Active: uint32(s.Active), Queued: uint32(s.Queued), Paused: s.Paused, ObservedAt: timestamppb.Now()}
}
func (b *bridge) connect(parent context.Context) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	cc, e := grpc.NewClient("passthrough:///"+b.grpc, grpc.WithTransportCredentials(credentials.NewTLS(b.tls.Clone())), grpc.WithDisableRetry())
	if e != nil {
		return
	}
	defer cc.Close()
	timer := time.AfterFunc(timeout, cancel)
	defer timer.Stop()
	stream, e := pb.NewWorkerControlClient(cc).Connect(ctx)
	if e != nil {
		return
	}
	id, epoch, authority := b.w.Identity()
	initial := state(b.w.Status())
	hello := &pb.Hello{WorkerId: id, Epoch: epoch, Version: "1.0.0-demo", Capabilities: capabilities, TaskAuthorityId: authority, Initial: initial}
	if e = stream.Send(&pb.WorkerFrame{Body: &pb.WorkerFrame_Hello{Hello: hello}}); e != nil {
		return
	}
	frame, e := stream.Recv()
	if e != nil || !timer.Stop() {
		return
	}
	welcome := frame.GetWelcome()
	if welcome == nil || !identifier.MatchString(welcome.ConnectionId) || welcome.HeartbeatSeconds == 0 {
		return
	}
	period := time.Duration(welcome.HeartbeatSeconds) * time.Second
	heart := time.NewTicker(period)
	defer heart.Stop()
	changes := time.NewTicker(150 * time.Millisecond)
	defer changes.Stop()
	incoming := make(chan *pb.BackendFrame)
	b.journal.configure(slices.Contains(welcome.EnabledCapabilities, "sessions"))
	b.w.Online(true, false)
	var wg sync.WaitGroup
	wg.Go(func() {
		defer cancel()
		for {
			msg, e := stream.Recv()
			if e != nil {
				return
			}
			select {
			case incoming <- msg:
			case <-ctx.Done():
				return
			}
		}
	})
	wg.Go(func() { reconnect(ctx, func(ctx context.Context) { b.observe(ctx, welcome.ConnectionId) }) })
	defer func() { cancel(); wg.Wait(); b.w.Online(false, false) }()
	send := func(f *pb.WorkerFrame) error {
		deadline := time.AfterFunc(min(timeout, period*3), cancel)
		defer deadline.Stop()
		return stream.Send(f)
	}
	rev := initial.Revision
	for {
		select {
		case <-ctx.Done():
			return
		case <-heart.C:
			e = send(&pb.WorkerFrame{Body: &pb.WorkerFrame_Heartbeat{Heartbeat: &pb.Heartbeat{Revision: b.w.Status().Revision}}})
		case <-changes.C:
			current := b.w.Status()
			if current.Revision != rev {
				rev = current.Revision
				e = send(&pb.WorkerFrame{Body: &pb.WorkerFrame_State{State: state(current)}})
			}
		case msg := <-incoming:
			if ctx.Err() != nil {
				return
			}
			switch body := msg.Body.(type) {
			case *pb.BackendFrame_RequestState:
				e = send(&pb.WorkerFrame{Body: &pb.WorkerFrame_State{State: state(b.w.Status())}})
			case *pb.BackendFrame_Lookup:
				if !identifier.MatchString(body.Lookup.CommandId) {
					return
				}
				e = send(receipt(b.w.Lookup(body.Lookup.CommandId)))
			case *pb.BackendFrame_Command:
				e = b.command(body.Command, welcome.EnabledCapabilities, send)
			default:
				return
			}
		}
		if e != nil {
			return
		}
	}
}
func receipt(r fs.Result) *pb.WorkerFrame {
	phase := map[string]pb.Phase{"applied": pb.Phase_PHASE_APPLIED, "accepted": pb.Phase_PHASE_ACCEPTED, "expired": pb.Phase_PHASE_EXPIRED, "rejected": pb.Phase_PHASE_REJECTED, "failed": pb.Phase_PHASE_FAILED, "unknown": pb.Phase_PHASE_UNKNOWN}[r.Phase]
	status := &pb.CommandStatus{CommandId: r.Intent.ID, CommandEpoch: r.Intent.Epoch, Phase: phase, ReasonCode: r.Reason, RecordedAt: timestamppb.New(r.Recorded)}
	if r.State != nil {
		status.ResultingState = state(*r.State)
		status.ResultingState.ObservedAt = status.RecordedAt
	}
	return &pb.WorkerFrame{Body: &pb.WorkerFrame_Status{Status: status}}
}
func (b *bridge) command(msg *pb.Command, enabled []string, send func(*pb.WorkerFrame) error) error {
	if !identifier.MatchString(msg.CommandId) || !identifier.MatchString(msg.ExpectedEpoch) || msg.ActorId == "" || !msg.ExpiresAt.IsValid() || msg.ExpiresAt.AsTime().IsZero() {
		return errors.New("invalid command")
	}
	c := fs.Command{ID: msg.CommandId, Epoch: msg.ExpectedEpoch, Actor: msg.ActorId, Expires: msg.ExpiresAt.AsTime()}
	switch action := msg.Action.(type) {
	case *pb.Command_SetPaused:
		c.Action = "resume"
		if action.SetPaused.Paused {
			c.Action = "pause"
		}
	case *pb.Command_CancelAttempt:
		c.Action = "cancelAttempt"
		c.AttemptID = action.CancelAttempt.AttemptId
	default:
		c.Action = "invalid"
	}
	var ackErr error
	r, e := b.w.Apply(c, slices.Contains(capabilities, c.Action) && slices.Contains(enabled, c.Action), func(r fs.Result) { ackErr = send(receipt(r)) })
	if ackErr != nil {
		return ackErr
	}
	if e != nil {
		r = fs.Result{Intent: c, Phase: "unknown", Reason: "reconcile", Recorded: time.Now().UTC()}
	}
	return send(receipt(r))
}
