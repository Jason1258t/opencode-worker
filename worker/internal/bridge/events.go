package bridge

import (
	"bytes"
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"strconv"
	"time"

	fs "forge.local/worker"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// A journal belongs to an epoch, not to an individual connection.
type journal struct {
	seq, acked, minimum uint64
	pending             []fs.Object
	previous            map[string][]byte
	sessions            bool
}

func (j *journal) enqueue(frame fs.Object) {
	j.seq++
	frame["seq"] = strconv.FormatUint(j.seq, 10)
	j.pending = append(j.pending, frame)
}
func (j *journal) ack(n uint64) bool {
	if n > j.seq || n < j.acked || n < j.minimum {
		return false
	}
	j.acked = n
	j.pending = j.pending[len(j.pending)-int(j.seq-n):]
	return true
}

// A new Welcome may grant or remove the sessions feature. Never replay a
// transcript prepared under the preceding policy to a different enrollment.
func (j *journal) configure(sessions bool) {
	if j.sessions == sessions {
		return
	}
	j.sessions = sessions
	j.previous = nil
	j.pending = nil
	j.minimum = j.seq + 1
}

// A dropped snapshot has no partial ACK. Replay its original begin, including
// after=0, so Backend sees through+1 until it explicitly requests resync.
func (j *journal) resume(after uint64) bool {
	if len(j.pending) > 0 && j.pending[0]["type"] == "snapshot.begin" && after == j.seq-uint64(len(j.pending)) {
		return true
	}
	return after != 0 && j.ack(after)
}

func (j *journal) project(frames []fs.Frame, full bool) {
	if full {
		j.previous = map[string][]byte{}
		j.pending = nil
		j.enqueue(fs.Object{"type": "snapshot.begin"})
	}
	for _, f := range frames {
		if !j.sessions {
			if f.Type == "session.upsert" {
				continue
			}
			if f.Type == "attempt.upsert" {
				attempt := maps.Clone(f.Value.(fs.Object))
				attempt["sessionIds"] = []string{}
				f.Value = attempt
			}
		}
		data, _ := json.Marshal(f.Value)
		var ids struct{ ID, AttemptID, SessionID, ReportID string }
		json.Unmarshal(data, &ids)
		key := f.Type + ids.ID + ids.AttemptID + ids.SessionID + ids.ReportID
		old := j.previous[key]
		if bytes.Equal(data, old) {
			continue
		}
		j.previous[key] = data
		if f.Type == "session.upsert" && old != nil {
			s := f.Value.(fs.Object)
			for _, line := range s["lines"].([]fs.Object) {
				j.enqueue(fs.Object{"type": "session.line", "sessionId": ids.SessionID, "line": line})
			}
		} else {
			j.enqueue(fs.Object{"type": f.Type, "value": f.Value})
		}
	}
	if full {
		j.enqueue(fs.Object{"type": "snapshot.end"})
		j.minimum = j.seq
	}
}

type feedback struct{ Type, After, Through, Reason string }

func (b *bridge) observe(ctx context.Context, connection string) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	tr := &http.Transport{TLSClientConfig: b.tls.Clone(), TLSHandshakeTimeout: timeout}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	dial, done := context.WithTimeout(ctx, timeout)
	socket, _, e := websocket.Dial(dial, b.events, &websocket.DialOptions{HTTPClient: client})
	done()
	if e != nil {
		return
	}
	defer socket.CloseNow()
	socket.SetReadLimit(4096)
	write := func(v any) bool {
		op, end := context.WithTimeout(ctx, timeout)
		defer end()
		return wsjson.Write(op, socket, v) == nil
	}
	id, epoch, _ := b.w.Identity()
	if !write(fs.Object{"type": "open", "workerId": id, "epoch": epoch, "connectionId": connection}) {
		return
	}
	replies := make(chan feedback, 16)
	go func() {
		defer cancel()
		for {
			var f feedback
			if wsjson.Read(ctx, socket, &f) != nil {
				return
			}
			select {
			case replies <- f:
			case <-ctx.Done():
				return
			}
		}
	}()
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	ping := time.NewTicker(10 * time.Second)
	defer ping.Stop()
	started := false
	awaitingResync := false
	defer b.w.Online(true, false)
	j := &b.journal
	last := time.Now()
	var revision uint64
	for {
		full, replay := false, false
		select {
		case <-ctx.Done():
			return
		case <-ping.C:
			op, end := context.WithTimeout(ctx, timeout)
			e = socket.Ping(op)
			end()
			if e != nil {
				return
			}
			continue
		case <-ticker.C:
			if (!started || awaitingResync || len(j.pending) > 0) && time.Since(last) > timeout {
				return
			}
			if !started || awaitingResync || b.w.Status().Revision == revision {
				continue
			}
		case f := <-replies:
			switch f.Type {
			case "resume":
				if started {
					return
				}
				n, e := strconv.ParseUint(f.After, 10, 64)
				if e != nil || n > j.seq {
					return
				}
				replay = j.resume(n)
				full = !replay
				if full && n < j.seq {
					// History is gone. One gap elicits one resync. Sending an entire
					// out-of-sequence snapshot would elicit a resync for every frame.
					started = true
					awaitingResync = true
					last = time.Now()
					j.seq++
					j.pending = nil
					j.minimum = j.seq + 1
					if !write(fs.Object{"type": "snapshot.begin", "seq": strconv.FormatUint(j.seq, 10)}) {
						return
					}
					continue
				}
			case "resync":
				if f.Reason != "gap" && f.Reason != "epoch_changed" && f.Reason != "missing_snapshot" {
					return
				}
				awaitingResync = false
				full = true
			case "ack":
				if awaitingResync {
					return
				}
				n, e := strconv.ParseUint(f.Through, 10, 64)
				if !started || e != nil || n == 0 || n > j.seq {
					return
				}
				if n > j.acked && j.ack(n) {
					last = time.Now()
					b.w.Online(true, true)
				}
				continue
			default:
				return
			}
			started = true
			last = time.Now()
		}
		before := len(j.pending)
		revision = b.w.Status().Revision
		op, end := context.WithTimeout(ctx, timeout)
		frames, e := b.w.Snapshot(op)
		end()
		if e != nil {
			return
		}
		j.project(frames, full)
		if full || replay || before == 0 {
			last = time.Now()
			before = 0
		}
		if replay && len(j.pending) == 0 {
			b.w.Online(true, true)
		}
		for _, frame := range j.pending[before:] {
			if !write(frame) {
				return
			}
		}
		if len(j.pending) > 4096 && j.pending[0]["type"] != "snapshot.begin" {
			j.pending = nil
			j.minimum = j.seq + 1
			return
		}
	}
}
