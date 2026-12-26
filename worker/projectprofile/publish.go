package projectprofile

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"forge.local/worker/strictjson"
)

// Sync persists a directory installation before TaskService registration.
func Sync(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func put(dir, name string, b []byte) error {
	f, err := os.CreateTemp(dir, ".writing-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, name))
}

// Intent reads a durable request fingerprint under the registrar lock.
func Intent(root, token string) (string, error) {
	if !digest.MatchString(token) {
		return "", ErrInvalid
	}
	b, _, e := read(filepath.Join(root, ".request-"+token))
	if os.IsNotExist(e) {
		return "", nil
	}
	if e != nil || !digest.Match(b) {
		return "", ErrInvalid
	}
	return string(b), nil
}

// RecordIntent must precede checkout and publication. A used key is immutable.
func RecordIntent(root, token, intent string) error {
	prior, err := Intent(root, token)
	if err != nil || !digest.MatchString(intent) || prior != "" && prior != intent {
		return ErrInvalid
	}
	if prior == "" {
		if err := put(root, ".request-"+token, []byte(intent)); err != nil {
			return err
		}
	}
	return Sync(root)
}

// Update is an unpublished replacement. The caller must defer Close.
type Update struct {
	old, next Snapshot
	tmp       string
}

func stage(root, parent string, b Bundle) (*Update, error) {
	tmp, err := os.MkdirTemp(root, ".staging-")
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			os.RemoveAll(tmp)
		}
	}()
	for name, data := range b.documents() {
		if name == "github.json" && *data == nil {
			continue
		}
		if len(*data) > strictjson.MaxBytes || !json.Valid(*data) {
			return nil, ErrInvalid
		}
		if err := put(tmp, name, *data); err != nil {
			return nil, err
		}
	}
	if err := put(tmp, "previous", []byte(parent)); err != nil {
		return nil, err
	}
	if err := Sync(tmp); err != nil {
		return nil, err
	}
	s := Snapshot{root: root, parent: parent, data: b}
	s.id = s.sum()
	keep = true
	return &Update{next: s, tmp: tmp}, nil
}

// Close removes only this writer's private, unselected temporary directory.
// A renamed snapshot might have been published despite an error and is retained.
func (u *Update) Close() error {
	if u.tmp == "" {
		return nil
	}
	return os.RemoveAll(u.tmp)
}
func (u *Update) seal() error {
	if err := os.Rename(u.tmp, u.next.Directory()); err == nil {
		u.tmp = ""
	}
	// An identical snapshot may already exist after a crash. Always verify
	// the actual directory, including when another writer won the rename.
	check := Snapshot{root: u.next.root, id: u.next.id}
	if check.load() != nil {
		return ErrInvalid
	}
	return Sync(u.next.root)
}

// Prepare is used only in an unpublished new project before installing its
// whole directory. A pending marker confers no authority to run.
func Prepare(root string, b Bundle) error {
	update, err := stage(root, "", b)
	if err != nil {
		return err
	}
	defer update.Close()
	if err = update.seal(); err != nil {
		return err
	}
	if err = put(root, "PENDING", []byte(update.next.selector())); err != nil {
		return err
	}
	return Sync(root)
}

// Pending supports interrupted v1 registrations that had no explicit selector.
func Pending(root string) (Snapshot, error) {
	if _, err := os.Lstat(filepath.Join(root, "READY")); !os.IsNotExist(err) {
		return Snapshot{}, ErrInvalid
	}
	s, err := open(root, "PENDING")
	if os.IsNotExist(err) {
		// A missing READY on a migrated project is not a request to
		// reactivate the old v1 documents left there for offline rollback.
		entries, e := os.ReadDir(root)
		if e != nil {
			return Snapshot{}, ErrInvalid
		}
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".profile-") {
				return Snapshot{}, ErrInvalid
			}
		}
		if _, _, err := read(filepath.Join(root, "receipt.json")); err != nil {
			return Snapshot{}, ErrInvalid
		}
		return Snapshot{root: root}, nil
	}
	if err != nil || s.parent != "" {
		return Snapshot{}, ErrInvalid
	}
	return s, nil
}

// Activate must only be called after registration under the registrar lock.
// A failure after rename is unknown. Reopen READY before retrying.
func (s Snapshot) Activate() error {
	current, err := Pending(s.root)
	if err != nil || current.id != s.id {
		return ErrInvalid
	}
	if s.Legacy() {
		err = put(s.root, "READY", []byte(s.selector()))
	} else {
		err = os.Rename(filepath.Join(s.root, "PENDING"), filepath.Join(s.root, "READY"))
	}
	if err != nil {
		return err
	}
	return Sync(s.root)
}

// Revision stages a new contractor and its matching dispatch restriction.
// No editor can change the office, delivery plan or publication binding.
func (s Snapshot) Revision(receipt, contractor, dispatch []byte) (*Update, error) {
	b := Bundle{Receipt: receipt, Contractor: contractor, Dispatch: dispatch}
	var err error
	if b.Delivery, err = s.Read("delivery.json"); err != nil {
		return nil, err
	}
	if b.Roster, err = s.Read("roster.json"); err != nil {
		return nil, err
	}
	if b.Github, err = s.Read("github.json"); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	update, err := stage(s.root, s.id, b)
	if err != nil {
		return nil, err
	}
	update.old = s
	return update, nil
}

// Activate runs inside TaskService.WhileIdle. Only the selector confers authority.
func (u *Update) Activate() error {
	s := u.old
	lock, err := os.Open(s.root)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return err
	}
	if !s.Current() {
		return ErrInvalid
	}
	if err = u.seal(); err != nil {
		return err
	}
	if err = put(s.root, "READY", []byte(u.next.selector())); err != nil {
		return err
	}
	return Sync(s.root)
}
