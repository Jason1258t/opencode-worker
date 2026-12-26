package worker

import (
	"context"
	"errors"
	"io/fs"
	"sync"
	"time"

	t "forge.local/contracts/taskservice/v1"
)

// Provisioner scans stable catalog pages. Duplicate observations still have to
// pass both the local intent checkpoint and the canonical Acquire transaction.
type Provisioner struct {
	pressure                  fs.FS
	resourceReason            string
	catalog                   t.Catalog
	execution                 t.Execution
	queued, blocked, excluded int
	offline                   bool
	next                      time.Time
	cursors                   map[string]string
}

func projects(ctx context.Context, c t.Catalog) ([]t.Project, error) {
	out := []t.Project{}
	var p t.Page
	for {
		batch, e := c.Projects(ctx, p)
		if e != nil {
			return nil, e
		}
		out = append(out, batch.Items...)
		p.PageToken = batch.NextPageToken
		if p.PageToken == "" {
			return out, nil
		}
	}
}
func tasks(ctx context.Context, c t.Catalog, project string) ([]t.Task, string, error) {
	out := []t.Task{}
	var p t.Page
	for {
		batch, e := c.List(ctx, project, p)
		if e != nil {
			return nil, "", e
		}
		out = append(out, batch.Items...)
		p.PageToken = batch.NextPageToken
		if p.PageToken == "" {
			return out, batch.Cursor, nil
		}
	}
}
func (p *Provisioner) scan(ctx context.Context) ([]t.Task, int, error) {
	list, e := projects(ctx, p.catalog)
	if e != nil {
		return nil, 0, e
	}
	var queue []t.Task
	blocked := 0
	cursors := map[string]string{}
	for _, project := range list {
		items, cursor, e := tasks(ctx, p.catalog, project.ProjectID)
		cursors[project.ProjectID] = cursor
		if e != nil {
			return nil, 0, e
		}
		for _, item := range items {
			if item.ProjectID != project.ProjectID {
				continue
			}
			switch item.Status {
			case "queued":
				queue = append(queue, item)
			case "blocked":
				blocked++
			}
		}
	}
	p.cursors = cursors
	return queue, blocked, nil
}
func (w *Worker) tick(ctx context.Context) error {
	if w.stopping {
		return nil
	}
	if w.fault != nil {
		return w.fault
	}
	for _, a := range w.durable.Attempts {
		if a.Stage == "closed" || a.Stage == "absent" {
			continue
		}
		if e := w.supervisor.advance(ctx, w, a); e != nil {
			return e
		}
	}
	p := &w.provisioner
	if time.Now().Before(p.next) {
		return nil
	}
	p.next = time.Now().Add(3 * time.Second)
	queue, blocked, e := p.scan(ctx)
	if e != nil {
		p.offline = true
		p.next = time.Now().Add(3 * time.Second)
		return nil
	}
	if p.queued != len(queue) || p.blocked != blocked || p.offline {
		w.revision++
	}
	p.queued = len(queue)
	p.blocked = blocked
	p.offline = false
	previous := p.resourceReason
	p.resourceReason = ""
	defer func() {
		if previous != p.resourceReason {
			w.revision++
		}
	}()
	if w.durable.Paused || !w.supervisor.enabled() {
		return nil
	}
	p.excluded = 0
	for _, v := range queue {
		binding, allowed := w.project(ctx, v.ProjectID)
		if !allowed {
			p.excluded++
			continue
		}
		if w.supervisor.reserved(w.durable.Attempts) >= w.supervisor.limit {
			break
		}
		current, e := p.catalog.Get(ctx, v.Key)
		if e != nil || current.Key != v.Key || current.Status != "queued" || current.Revision != v.Revision || current.Generation != v.Generation {
			continue
		}
		eligible := true
		for _, d := range current.Fields.DependsOn {
			dep, e := p.catalog.Get(ctx, t.Key{ProjectID: v.ProjectID, TaskID: d})
			if e != nil || dep.Status != "done" {
				eligible = false
				break
			}
		}
		if !eligible {
			continue
		}
		// This gate is host-wide. A refusal leaves the queue and all existing
		// attempts intact, including any claim awaiting reconciliation.
		if policy := w.cfg.Worker.Admission; binding.contractor != nil && policy != nil {
			if p.resourceReason = admissionReason(*policy, w.cfg.Worker.DataDir, p.pressure); p.resourceReason != "" {
				break
			}
			if p.resourceReason = w.local.reason(*policy, w.cfg.Worker.DataDir); p.resourceReason != "" {
				break
			}
		}
		a := w.supervisor.reserve(w, current, binding)
		if a == nil {
			continue
		}
		w.durable.Attempts = append(w.durable.Attempts, a)
		if e = w.save(); e != nil {
			return e
		}
		_, e = p.execution.Acquire(ctx, a.write("acquire"), a.Claim)
		if errors.Is(e, t.ErrState) || errors.Is(e, t.ErrConflict) || errors.Is(e, t.ErrNotFound) {
			a.Stage = "absent"
			if e = w.save(); e != nil {
				return e
			}
			continue
		}
		if e != nil {
			continue
		} // reconcile by Lookup before any launch
		p.queued--
		// Earlier admissions share this tick's deadline. Leave a successful
		// claim at its durable pre-allocation boundary when there is too little
		// time for NextBase. The next tick goes through Lookup, never Acquire.
		if deadline, ok := ctx.Deadline(); ok && a.Git != nil && a.Git.Chain &&
			time.Until(deadline) < chainReadBudget {
			return nil
		}
		if e = w.supervisor.advance(ctx, w, a); e != nil {
			return e
		}
	}
	return nil
}

// Watch is a wakeup, never a launch authorization. On failure, the periodic
// snapshot repairs any gap before we subscribe again at its cursor.
type watchers struct {
	active map[string]bool
	done   chan string
	wake   chan struct{}
	wg     sync.WaitGroup
}

func (ws *watchers) sync(ctx context.Context, p *Provisioner) {
	for project, cursor := range p.cursors {
		if ws.active[project] {
			continue
		}
		ws.active[project] = true
		ws.wg.Go(func() {
			defer func() {
				select {
				case ws.done <- project:
				case <-ctx.Done():
				}
			}()
			sub, e := p.catalog.Watch(ctx, project, cursor)
			if e != nil {
				return
			}
			defer sub.Close()
			for ctx.Err() == nil {
				if _, e = sub.Next(ctx); e != nil {
					return
				}
				select {
				case ws.wake <- struct{}{}:
				default:
				}
			}
		})
	}
}
