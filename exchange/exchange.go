// Package exchange transports short-lived inter-module orders. The broker owns
// delivery. Only the destination service can attest an external side effect.
package exchange

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/nats-io/nats.go"
	js "github.com/nats-io/nats.go/jetstream"
)

var (
	ErrInvalid  = errors.New("exchange: invalid order or route")
	ErrConflict = errors.New("exchange: operation ID reused")
	// ErrRejected is returned only by Lookup after a verified rejection of
	// the original operation. Retire this delivery without attesting success.
	ErrRejected  = errors.New("exchange: destination rejected the operation")
	ErrUncertain = errors.New("exchange: destination receipt required")
	token        = regexp.MustCompile("^[a-z][a-z0-9_-]{0,62}$")
	ref          = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$")
)

// Order contains references only. The receiver checks the grant, exact input
// and destination at its own boundary. A route is never an authorization.
type Order struct {
	ID       string    `json:"id"`
	To       string    `json:"to"`
	Kind     string    `json:"kind"`
	Input    string    `json:"input"`
	Deadline time.Time `json:"deadline"`
}

type Receipt struct {
	Digest string `json:"digest"`
	State  string `json:"state"`
	Proof  string `json:"proof,omitempty"`
}

type Bus struct {
	js           js.JetStream
	stream       js.Stream
	markers      js.KeyValue
	routes       map[string]js.Consumer
	name, prefix string
	retry        time.Duration
}

const window = 24 * time.Hour

// Open is for the trusted host in its own NATS account. It provisions the
// stream and durable inboxes. Agents do not receive this connection.
func Open(ctx context.Context, nc *nats.Conn, project string, departments ...string) (*Bus, error) {
	return open(ctx, nc, project, 30*time.Second, departments...)
}

func open(ctx context.Context, nc *nats.Conn, project string, ack time.Duration, depts ...string) (*Bus, error) {
	if nc == nil || !token.MatchString(project) || len(depts) == 0 {
		return nil, ErrInvalid
	}
	for _, d := range depts {
		if !token.MatchString(d) {
			return nil, ErrInvalid
		}
	}
	api, err := js.New(nc)
	if err != nil {
		return nil, err
	}
	b := &Bus{js: api, name: "FS_ORDERS_" + project, prefix: "fs.v1." + project + ".orders.", routes: map[string]js.Consumer{}, retry: ack}
	b.stream, err = api.CreateStream(ctx, js.StreamConfig{Name: b.name, Subjects: []string{b.prefix + "*"}, Storage: js.FileStorage, Retention: js.WorkQueuePolicy, Discard: js.DiscardNew, MaxBytes: 64 << 20, MaxMsgSize: 4096, Duplicates: 2 * time.Minute})
	if err != nil {
		return nil, err
	}
	b.markers, err = api.CreateKeyValue(ctx, js.KeyValueConfig{Bucket: "FS_MARKS_" + project, Storage: js.FileStorage, History: 3, TTL: 2 * window, MaxValueSize: 1024})
	if err != nil {
		return nil, err
	}
	for _, d := range depts {
		b.routes[d], err = b.stream.CreateConsumer(ctx, js.ConsumerConfig{Durable: d, FilterSubject: b.prefix + d, AckPolicy: js.AckExplicitPolicy, AckWait: ack, MaxAckPending: 128})
		if err != nil {
			return nil, err
		}
	}
	return b, nil
}

func (b *Bus) valid(o Order) bool {
	return b.routes[o.To] != nil && ref.MatchString(o.ID) && token.MatchString(o.Kind) && ref.MatchString(o.Input) && !o.Deadline.IsZero() && !o.Deadline.After(time.Now().Add(window))
}

func encode(o Order) ([]byte, string) {
	o.Deadline = o.Deadline.UTC()
	body, _ := json.Marshal(o)
	return body, fmt.Sprintf("%x", sha256.Sum256(body))
}

// Matches checks the entire original envelope, including its route, input and
// deadline. A shared project marker is keyed by ID alone.
func (r Receipt) Matches(o Order) bool {
	_, digest := encode(o)
	return r.Digest == digest
}

// Send succeeds only after a broker acknowledgement. A failed send is safe
// to retry with the exact original order. Never generate a new ID on timeout.
func (b *Bus) Send(ctx context.Context, o Order) error {
	if !b.valid(o) || !time.Now().Before(o.Deadline) {
		return ErrInvalid
	}
	body, hash := encode(o)
	// Bind the ID to immutable input across the broker's shorter dedup window.
	_, err := b.markers.Create(ctx, key(o.ID), marker(o, hash, "pending", ""))
	if errors.Is(err, js.ErrKeyExists) {
		r, e := b.Lookup(ctx, o.ID)
		if e != nil {
			return e
		}
		if r.Digest != hash {
			return ErrConflict
		}
		if r.State != "pending" {
			return nil
		}
	} else if err != nil {
		return err
	}
	_, err = b.js.Publish(ctx, b.prefix+o.To, body, js.WithMsgID(hash), js.WithExpectStream(b.name))
	return err
}

func key(id string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(id))) }

type record struct {
	Receipt
	ID   string `json:"id"`
	To   string `json:"to"`
	Kind string `json:"kind"`
}

func marker(o Order, digest, state, proof string) []byte {
	data, _ := json.Marshal(record{Receipt{digest, state, proof}, o.ID, o.To, o.Kind})
	return data
}

func (b *Bus) Lookup(ctx context.Context, id string) (Receipt, error) {
	r, _, err := b.read(ctx, id)
	return r, err
}

func (b *Bus) read(ctx context.Context, id string) (Receipt, uint64, error) {
	e, err := b.markers.Get(ctx, key(id))
	if err != nil {
		return Receipt{}, 0, err
	}
	var r Receipt
	if json.Unmarshal(e.Value(), &r) != nil {
		return Receipt{}, 0, ErrInvalid
	}
	return r, e.Revision(), nil
}

// Destination.Run must validate permissions and preserve the original ID at
// the effect boundary. Lookup must only read evidence, never repeat the action.
type Destination interface {
	Run(context.Context, Order) (string, error)
	Lookup(context.Context, Order) (string, error)
}

// Readiness is an optional read-only check before reserving an external
// effect. Failure leaves the order pending. Run still checks authority at use.
type Readiness interface {
	Ready(context.Context, Order) error
}

// Take processes one message. Unacknowledged messages return to this inbox.
// If progress becomes uncertain, only a destination receipt can finish it.
func (b *Bus) Take(ctx context.Context, dept string, d Destination) error {
	c := b.routes[dept]
	if c == nil || d == nil {
		return ErrInvalid
	}
	msg, err := c.Next(js.FetchContext(ctx))
	// JetStream may expire an idle pull just before the local deadline.
	// Only normalize the initial read, never a timeout after receipt.
	if errors.Is(err, nats.ErrTimeout) {
		return context.DeadlineExceeded
	}
	if err != nil {
		return err
	}
	var o Order
	if json.Unmarshal(msg.Data(), &o) != nil || o.To != dept || !b.valid(o) || msg.Subject() != b.prefix+dept {
		return ErrInvalid
	}
	_, hash := encode(o)
	state, rev, err := b.read(ctx, o.ID)
	if errors.Is(err, js.ErrKeyNotFound) && !time.Now().Before(o.Deadline) {
		// The maximum execution window has elapsed, even if the worker was
		// offline beyond the receipt horizon. Never reconstruct an execution.
		return errors.Join(ErrUncertain, msg.DoubleAck(ctx))
	}
	if err != nil {
		return err
	}
	if state.Digest != hash {
		return ErrConflict
	}
	switch state.State {
	case "done", "expired":
		return msg.DoubleAck(ctx)
	case "pending":
		if !time.Now().Before(o.Deadline) {
			if _, err = b.markers.Update(ctx, key(o.ID), marker(o, hash, "expired", ""), rev); err != nil {
				return err
			}
			return msg.DoubleAck(ctx)
		}
		if check, ok := d.(Readiness); ok {
			if e := check.Ready(ctx, o); e != nil {
				return errors.Join(e, msg.NakWithDelay(min(b.retry, time.Second)))
			}
		}
		rev, err = b.markers.Update(ctx, key(o.ID), marker(o, hash, "unknown", ""), rev)
		if err != nil {
			return err
		}
	case "unknown":
	default:
		return ErrInvalid
	}
	var proof string
	if state.State == "pending" {
		work, cancel := context.WithDeadline(ctx, o.Deadline)
		defer cancel()
		if work.Err() != nil {
			return work.Err()
		}
		proof, err = d.Run(work, o)
	} else {
		proof, err = d.Lookup(ctx, o)
		if err == ErrRejected && proof == "" {
			// Preserve the unknown marker so duplicates cannot rerun the effect.
			return msg.DoubleAck(ctx)
		}
	}
	if err != nil || !ref.MatchString(proof) {
		return errors.Join(ErrUncertain, err, msg.NakWithDelay(b.retry))
	}
	if _, err = b.markers.Update(ctx, key(o.ID), marker(o, hash, "done", proof), rev); err != nil {
		return err
	}
	return msg.DoubleAck(ctx)
}
