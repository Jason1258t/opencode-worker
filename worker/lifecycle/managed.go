package lifecycle

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"

	worker "forge.local/worker"
	"forge.local/worker/config"
)

// Journal is the durable latest operation and its recovery decision.
type Journal struct {
	ID, Profile, WorkerID, Manager, Phase string
	Before, After                         string
	Original, Candidate                   Manifest
	Paused                                bool
	PriorPauses                           int `json:",omitempty"` // Keep pre-counter journals canonical.
	OldEpoch, NewEpoch, FinalEpoch        string
}

func (j Journal) done() bool { return j.Phase == "updated" || j.Phase == "rolled-back" }

func (j Journal) beforeSwitch() bool {
	return j.Phase == "pausing" || j.Phase == "stopping" || j.Phase == "restarting-original"
}

type maintenance struct {
	c           config.Config
	root, exe   string
	manager     Manager
	observedPID int
	j           Journal
}

func maintenanceLock(c config.Config) (*os.File, error) {
	dir := c.Worker.DataDir
	if err := worker.Private(dir, os.ModeDir); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "lifecycle.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, worker.ErrBusy
	}
	return f, nil
}

func noPending(root string) error {
	var j Journal
	err := readJSON(filepath.Join(root, "service.json"), &j)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !j.done() {
		return errors.New("unfinished service update: use service recover")
	}
	return nil
}

func (m *maintenance) save(phase string) error {
	next := m.j
	next.Phase = phase
	err := writeJSON(filepath.Join(m.root, "service.json"), next)
	if err == nil || errors.Is(err, ErrUncertain) {
		m.j = next
	}
	return err
}

// Manage updates a running service. Recovery reconciles observed state
// against the recorded decision instead of blindly repeating an update.
func Manage(ctx context.Context, profile string, manager Manager, action, bundle string) (Journal, error) {
	var m maintenance
	if profile == "" || manager == nil || manager.ID() == "" {
		return m.j, errors.New("explicit manager and profile required")
	}
	path, err := filepath.Abs(profile)
	if err != nil {
		return m.j, err
	}
	m.manager = manager
	m.c, err = config.Load(path)
	if err != nil {
		return m.j, err
	}
	guard, err := maintenanceLock(m.c)
	if err != nil {
		return m.j, err
	}
	defer guard.Close()
	m.root = filepath.Join(m.c.Worker.DataDir, "lifecycle")
	m.exe = filepath.Join(m.root, "current", binaryName)
	if err = worker.Private(m.root, os.ModeDir); err != nil {
		return m.j, err
	}
	if action == "update" {
		if err = noPending(m.root); err != nil {
			return m.j, err
		}
		m.j = Journal{ID: rand.Text(), Profile: path, WorkerID: m.c.Worker.ID, Manager: manager.ID()}
		err = m.update(ctx, bundle)
		if err != nil && m.j.Phase != "" && !m.j.done() && m.j.Phase != "committing" {
			rescue, cancel := context.WithTimeout(context.WithoutCancel(ctx), 45*time.Second)
			defer cancel()
			err = errors.Join(err, m.recover(rescue))
		}
	} else {
		if err = readJSON(filepath.Join(m.root, "service.json"), &m.j); err != nil {
			return m.j, err
		}
		if m.j.Profile != path || m.j.WorkerID != m.c.Worker.ID || m.j.Manager != manager.ID() || m.j.ID == "" {
			return m.j, errors.New("service journal identity mismatch")
		}
		switch action {
		case "status":
		case "recover":
			if !m.j.done() {
				err = m.recover(ctx)
			}
		default:
			err = errors.New("unknown service operation")
		}
	}
	if err != nil && m.j.Phase == "rolled-back" {
		err = fmt.Errorf("previous Worker restored: %w", err)
	}
	if err != nil && m.j.Phase != "" && !m.j.done() {
		err = fmt.Errorf("service recover required (%s): %w", m.j.Phase, err)
	}
	return m.j, err
}

func (m *maintenance) verify(name string, expected Manifest) (trust, error) {
	var pin trust
	if err := readJSON(filepath.Join(m.root, "trust.json"), &pin); err != nil {
		return pin, err
	}
	if pin.WorkerID != m.c.Worker.ID {
		return pin, errors.New("trust identity mismatch")
	}
	s, err := readSlot(m.root, name, pin.Key)
	if err != nil {
		return pin, err
	}
	if expected != (Manifest{}) && s.Release.Manifest != expected {
		return pin, errors.New("release identity changed")
	}
	if err = verifyInstalled(m.root, name, s); err != nil {
		return pin, err
	}
	if expected == (Manifest{}) {
		m.j.Original = s.Release.Manifest
	}
	return pin, m.compatible(s.Release.Manifest)
}

func (m *maintenance) compatible(target Manifest) error {
	var modules []Module
	if err := readJSON(filepath.Join(m.root, "modules.json"), &modules); err != nil {
		return err
	}
	return validateModules(modules, target)
}

func (m *maintenance) pid(ctx context.Context) (int, error) {
	pid, err := m.manager.PID(ctx, m.exe, m.j.Profile)
	m.observedPID = pid
	return pid, err
}

func (m *maintenance) update(ctx context.Context, bundle string) error {
	if bundle == "" {
		return errors.New("missing bundle")
	}
	if err := m.localProfile(); err != nil {
		return err
	}
	j := &m.j
	var err error
	j.Before, err = os.Readlink(filepath.Join(m.root, "current"))
	if err != nil {
		return err
	}
	pin, err := m.verify(j.Before, Manifest{})
	if err != nil {
		return err
	}
	next := slot{Previous: j.Before}
	if err = readJSON(filepath.Join(bundle, "release.json"), &next.Release); err != nil {
		return err
	}
	if err = next.Release.verify(pin.Key); err != nil {
		return err
	}
	j.Candidate = next.Release.Manifest
	if !newer(j.Candidate.Version, j.Original.Version) {
		return errors.New("expected a newer Worker release")
	}
	if err = m.compatible(j.Candidate); err != nil {
		return err
	}
	pid, err := m.pid(ctx)
	if err != nil {
		return err
	}
	if pid == 0 {
		return errors.New("service is stopped")
	}
	s, err := m.state(ctx)
	if err != nil {
		return err
	}
	if s.Active != 0 || s.Reserved != 0 {
		return ErrActive
	}
	snapshot, err := idle(ctx, m.c)
	if err != nil {
		return err
	}
	if snapshot.paused != s.Paused {
		return errors.New("service pause changed")
	}
	j.OldEpoch, j.Paused, j.PriorPauses = s.Epoch, s.Paused, snapshot.pauses
	j.After, err = prepare(ctx, j.Profile, m.root, bundle, next, pin)
	if err != nil {
		return err
	}
	if err = m.save("pausing"); err != nil {
		return err
	}
	if err = m.checkIdle(ctx, pid, j.OldEpoch, j.Paused); err != nil {
		return err
	}
	if !j.Paused {
		if err = m.command(ctx, "pause", j.OldEpoch); err != nil {
			return err
		}
	}
	if err = m.checkIdle(ctx, pid, j.OldEpoch, true); err != nil {
		return err
	}
	if err = m.save("stopping"); err != nil {
		return err
	}
	if err = m.manager.Stop(ctx); err != nil {
		return err
	}
	if err = m.selectStopped(ctx, j.Before, j.After, j.Candidate); err != nil {
		return err
	}
	if err = m.save("starting"); err != nil {
		return err
	}
	if err = m.manager.Start(ctx); err != nil {
		return err
	}
	now, err := m.healthy(ctx, j.OldEpoch)
	if err != nil {
		return err
	}
	j.NewEpoch = now.Epoch
	if _, err = m.verify(j.After, j.Candidate); err != nil {
		return err
	}
	if err = m.checkIdle(ctx, m.observedPID, now.Epoch, true); err != nil {
		return err
	}
	if err = m.checkPoint(ctx); err != nil {
		return err
	}
	if err = m.save("committing"); err != nil {
		return err
	}
	return m.finish(ctx, now, "updated")
}

func (m *maintenance) checkIdle(ctx context.Context, pid int, epoch string, paused bool) error {
	actual, err := m.pid(ctx)
	if err != nil {
		return err
	}
	s, err := m.state(ctx)
	if err != nil {
		return err
	}
	if s.Active != 0 || s.Reserved != 0 {
		return ErrActive
	}
	if actual != pid || s.Epoch != epoch || s.Paused != paused {
		return errors.New("service identity or pause changed")
	}
	return nil
}

func (m *maintenance) selectStopped(ctx context.Context, from, to string, expected Manifest) error {
	pid, err := m.pid(ctx)
	if err != nil {
		return err
	}
	if pid != 0 {
		return worker.ErrBusy
	}
	lock, err := lockProfile(m.c)
	if err != nil {
		return err
	}
	defer lock.Close()
	snapshot, err := idle(ctx, m.c)
	if err != nil {
		return err
	}
	if !snapshot.paused {
		return errors.New("maintenance pause lost")
	}
	current, err := os.Readlink(filepath.Join(m.root, "current"))
	if err != nil || current != from {
		return errors.New("release selector changed")
	}
	if _, err = m.verify(to, expected); err != nil {
		return err
	}
	if to == m.j.After {
		if err = m.snapshot(ctx); err != nil {
			return err
		}
	} else if from == m.j.After || !m.j.beforeSwitch() {
		if err = m.checkPoint(ctx); err != nil {
			return err
		}
	} else {
		// A lost stop reply may precede the snapshot. Do not restart the
		// old slot over a broken store or an unresolved publication.
		if err = m.checkOriginal(ctx, snapshot); err != nil {
			return err
		}
	}
	if from == to {
		return nil
	}
	return switchTo(m.root, to)
}

func (m *maintenance) healthy(ctx context.Context, oldEpoch string) (worker.State, error) {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	var previous worker.State
	var lastPID int
	for {
		pid, err := m.pid(ctx)
		if err == nil && pid > 0 {
			s, err := m.state(ctx)
			if err == nil && s.Epoch != oldEpoch && s.Paused && s.Reserved == 0 && s.Active == 0 {
				if s.Epoch == previous.Epoch && pid == lastPID {
					return s, nil
				}
				previous, lastPID = s, pid
			} else {
				lastPID = 0
			}
		} else {
			lastPID = 0
		}
		select {
		case <-ctx.Done():
			return worker.State{}, fmt.Errorf("service health failed: %w", ctx.Err())
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// A durable commit decision precedes resume. Once work can be admitted
// again, recovery must never stop that generation to undo the upgrade.
func (m *maintenance) finish(ctx context.Context, s worker.State, outcome string) error {
	// Recovery can reach finish without checkIdle. Once already resumed,
	// new work is legitimate and we only observe the final state.
	if s.Paused && (s.Active != 0 || s.Reserved != 0) {
		return ErrActive
	}
	if !m.j.Paused && s.Paused {
		var receipt worker.Result
		key := m.j.ID + "-pause"
		if err := m.control(ctx, "command show", "", []string{key}, &receipt); err != nil {
			return err
		}
		if receipt.Phase != "applied" || receipt.Intent.ID != key || receipt.Intent.Action != "pause" || receipt.Intent.Epoch != m.j.OldEpoch {
			return errors.New("unverified pause owner")
		}
		// Worker retains applied command receipts across generations. Our
		// receipt proves we paused once, but another pause can supersede it.
		snapshot, err := idle(ctx, m.c)
		if err != nil {
			return err
		}
		if !snapshot.paused || snapshot.pauses != m.j.PriorPauses+1 {
			return errors.New("maintenance pause superseded")
		}
		if err := m.command(ctx, "resume", s.Epoch); err != nil {
			return err
		}
	}
	current, err := m.state(ctx)
	if err != nil {
		return err
	}
	if current.Epoch != s.Epoch || current.Paused != m.j.Paused {
		return errors.New("pause restoration unconfirmed")
	}
	m.j.FinalEpoch = current.Epoch
	return m.save(outcome)
}

func (m *maintenance) recover(ctx context.Context) error {
	j := &m.j
	current, err := os.Readlink(filepath.Join(m.root, "current"))
	if err != nil {
		return err
	}
	if current != j.Before && current != j.After {
		return errors.New("unrelated release selected")
	}
	pid, err := m.pid(ctx)
	if err != nil {
		return err
	}
	switch j.Phase {
	case "committing":
		if current != j.After || pid == 0 {
			return errors.New("committed service changed")
		}
		if _, err = m.verify(current, j.Candidate); err != nil {
			return err
		}
		s, err := m.state(ctx)
		if err != nil {
			return err
		}
		if s.Epoch != j.NewEpoch {
			return errors.New("committed generation changed")
		}
		if s.Paused {
			if err = m.checkPoint(ctx); err != nil {
				return err
			}
		}
		return m.finish(ctx, s, "updated")
	case "pausing", "stopping", "starting", "reverting", "restoring", "restarting-original":
	default:
		return errors.New("unknown journal phase")
	}
	if _, err = m.verify(j.Before, j.Original); err != nil {
		return err
	}
	if current == j.After {
		if err = m.save("reverting"); err != nil {
			return err
		}
		if pid != 0 {
			// A failed candidate may never have opened its socket. Require the
			// durable pause and zero reservations even on that recovery path.
			snapshot, err := idle(ctx, m.c)
			if err != nil {
				return err
			}
			if !snapshot.paused {
				return errors.New("candidate is no longer paused")
			}
			if actual, err := m.pid(ctx); err != nil || actual != pid {
				return errors.New("candidate process changed")
			}
			if err = m.manager.Stop(ctx); err != nil {
				return err
			}
		}
		if err = m.selectStopped(ctx, current, j.Before, j.Original); err != nil {
			return err
		}
		pid = 0
	}
	if pid == 0 {
		if err = m.selectStopped(ctx, j.Before, j.Before, j.Original); err != nil {
			return err
		}
		phase := "restoring"
		if j.beforeSwitch() {
			// No candidate was selected. A lost stop reply can precede the snapshot.
			phase = "restarting-original"
		}
		if err = m.save(phase); err != nil {
			return err
		}
		if err = m.manager.Start(ctx); err != nil {
			return err
		}
		s, err := m.healthy(ctx, j.OldEpoch)
		if err != nil {
			return err
		}
		return m.finish(ctx, s, "rolled-back")
	}
	s, err := m.state(ctx)
	if err != nil {
		return err
	}
	if j.Phase != "restoring" && j.Phase != "restarting-original" && s.Epoch != j.OldEpoch {
		return errors.New("original generation changed")
	}
	return m.finish(ctx, s, "rolled-back")
}
