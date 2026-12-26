package exchange

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/nats-io/nats.go"
	js "github.com/nats-io/nats.go/jetstream"
)

// Event is safe for the reporting projection. Revision is the monotonically
// increasing sequence in one project's marker stream, not a local clock.
type Event struct {
	Project  string    `json:"project"`
	ID       string    `json:"id"`
	To       string    `json:"to"`
	Kind     string    `json:"kind"`
	State    string    `json:"state"`
	Revision uint64    `json:"revision"`
	At       time.Time `json:"at"`
}

// Feed consumes the actual broker state changes. No extra publisher or write
// to the archive is needed in Send or Take.
type Feed struct {
	project  string
	consumer js.Consumer
}

// OpenFeed requires the project bus to be provisioned. One durable cursor per
// project ensures a failed write cannot be overtaken by a later event.
func OpenFeed(ctx context.Context, nc *nats.Conn, project string) (*Feed, error) {
	if !token.MatchString(project) || nc == nil {
		return nil, ErrInvalid
	}
	api, err := js.New(nc)
	if err != nil {
		return nil, err
	}
	stream, err := api.Stream(ctx, "KV_FS_MARKS_"+project)
	if err != nil {
		return nil, err
	}
	consumer, err := stream.CreateConsumer(ctx, js.ConsumerConfig{
		Durable: "archive_v1", AckPolicy: js.AckExplicitPolicy, MaxAckPending: 1, AckWait: 15 * time.Second, DeliverPolicy: js.DeliverAllPolicy,
	})
	if err != nil {
		return nil, err
	}
	return &Feed{project, consumer}, nil
}

// Next acknowledges only after the archive commits. A lost acknowledgement
// replays the same revision. Consumers must apply revisions idempotently.
func (f *Feed) Next(ctx context.Context, apply func(context.Context, Event) error) error {
	if apply == nil {
		return ErrInvalid
	}
	m, err := f.consumer.Next(js.FetchContext(ctx))
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, nats.ErrTimeout) {
			return context.DeadlineExceeded
		}
		return err
	}
	info, err := m.Metadata()
	if err != nil {
		return err
	}
	var r record
	if json.Unmarshal(m.Data(), &r) != nil || !token.MatchString(r.To) || !token.MatchString(r.Kind) || !ref.MatchString(r.ID) || m.Subject() != "$KV.FS_MARKS_"+f.project+"."+key(r.ID) {
		return ErrInvalid
	}
	switch r.State {
	case "pending", "unknown", "done", "expired":
	default:
		return ErrInvalid
	}
	e := Event{Project: f.project, ID: r.ID, To: r.To, Kind: r.Kind, State: r.State, At: info.Timestamp.UTC(), Revision: info.Sequence.Stream}
	if err = apply(ctx, e); err != nil {
		return errors.Join(err, m.NakWithDelay(250*time.Millisecond))
	}
	return m.DoubleAck(ctx)
}
