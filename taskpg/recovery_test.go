package taskpg_test

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	ts "forge.local/contracts/taskservice/v1"
	"forge.local/taskpg"
)

// A one-connection Unix relay. After arming, withhold the next DataRow until
// PostgreSQL has completed the implicit transaction (ReadyForQuery), then
// disconnect without delivering the result to pgx.
func loseReply(t *testing.T, dsn string) (string, *atomic.Bool) {
	dir, err := os.MkdirTemp("/tmp", "forgepg-relay-")
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := ".s.PGSQL.5432"
	server := strings.TrimPrefix(strings.Fields(dsn)[0], "host=")
	ln, err := net.Listen("unix", filepath.Join(dir, socket))
	must(t, err)
	t.Cleanup(func() { ln.Close() })
	var armed atomic.Bool
	go func() {
		front, err := ln.Accept()
		if err != nil {
			return
		}
		defer front.Close()
		back, err := net.Dial("unix", filepath.Join(server, socket))
		if err != nil {
			return
		}
		defer back.Close()
		go func() { io.Copy(back, front); back.Close() }()
		drop := false
		for {
			var header [5]byte
			if _, err := io.ReadFull(back, header[:]); err != nil {
				return
			}
			size := binary.BigEndian.Uint32(header[1:])
			if size < 4 || size > 1<<20 {
				return
			}
			data := make([]byte, size-4)
			if _, err := io.ReadFull(back, data); err != nil {
				return
			}
			if armed.Load() && header[0] == 'D' {
				drop = true
			}
			if drop {
				if header[0] == 'Z' {
					armed.Store(false)
					return
				}
				continue
			}
			if _, err := front.Write(append(header[:], data...)); err != nil {
				return
			}
		}
	}()
	return strings.Replace(dsn, server, dir, 1), &armed
}

func TestFinishReplyLostAfterCommit(t *testing.T) {
	ctx := t.Context()
	dsn := cluster(t)
	proxy, armed := loseReply(t, dsn)
	db, err := taskpg.Open(ctx, proxy)
	must(t, err)
	t.Cleanup(func() { db.Close() })
	_, err = db.RegisterProject(ctx, intent("init"), "site", "")
	must(t, err)
	task, err := db.Create(ctx, intent("new"), "site", ts.Fields{Title: "check"})
	must(t, err)
	task, err = db.Enqueue(ctx, intent("queue"), task.Key, 1)
	must(t, err)
	grant, err := db.Acquire(ctx, intent("start"), ts.Claim{Key: task.Key, WorkerID: "owner", AttemptID: "one", Generation: 1, ExpectedRevision: 2})
	must(t, err)
	outcome := ts.Outcome{Status: "done", ReportID: "report"}
	armed.Store(true)
	_, err = db.Finish(ctx, intent("finish"), grant, outcome)
	if !errors.Is(err, ts.ErrUnknown) || armed.Load() {
		t.Fatal("expected unknown after commit", err)
	}
	reopened, err := taskpg.Open(ctx, dsn)
	must(t, err)
	defer reopened.Close()
	resolution, err := reopened.Lookup(ctx, task.Key, 1, "one")
	must(t, err)
	if resolution.Status != "finished" || resolution.Outcome == nil || *resolution.Outcome != outcome {
		t.Fatal(resolution)
	}
	replay, err := reopened.Finish(ctx, intent("finish"), grant, outcome)
	must(t, err)
	if replay.Revision != 4 {
		t.Fatal(replay)
	}
	sub, err := reopened.Watch(ctx, "site", "")
	must(t, err)
	defer sub.Close()
	var event ts.Change
	for n := uint64(1); n <= 4; n++ {
		event, err = sub.Next(ctx)
		must(t, err)
		if event.Revision != n {
			t.Fatal(event)
		}
	}
	list, err := reopened.List(ctx, "site", ts.Page{})
	must(t, err)
	if list.Cursor != event.Cursor {
		t.Fatal("duplicate completion")
	}
}

func TestConcurrentRetries(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	db, err := taskpg.Open(ctx, cluster(t))
	must(t, err)
	defer db.Close()
	_, err = db.RegisterProject(ctx, intent("register"), "site", "")
	must(t, err)
	type response struct {
		card ts.Task
		err  error
	}
	results := make(chan response, 16)
	for range cap(results) {
		go func() {
			v, err := db.Create(ctx, intent("one"), "site", ts.Fields{Title: "intent"})
			results <- response{v, err}
		}()
	}
	var id string
	for range cap(results) {
		r := <-results
		must(t, r.err)
		if id != "" && id != r.card.TaskID {
			t.Fatal("duplicate task")
		}
		id = r.card.TaskID
	}
	if _, err = db.Create(ctx, intent("one"), "site", ts.Fields{Title: "different"}); !errors.Is(err, ts.ErrKeyReuse) {
		t.Fatal(err)
	}
	list, err := db.List(ctx, "site", ts.Page{})
	must(t, err)
	if len(list.Items) != 1 {
		t.Fatal(list)
	}
}
