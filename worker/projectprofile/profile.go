// Package projectprofile owns publication of immutable project settings.
// The registrar serializes writers and checks TaskService authority. Consumers
// must use one Snapshot for the entire read, then check Current before use.
package projectprofile

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"syscall"

	"forge.local/worker/strictjson"
)

var (
	ErrInvalid = errors.New("invalid or changed project profile")
	digest     = regexp.MustCompile("^[0-9a-f]{64}$")
)

// Bundle holds the documents of one revision. Only Github is optional.
// Repo, work.git, office databases and journals stay outside all revisions.
type Bundle struct {
	Receipt, Contractor, Delivery, Dispatch, Roster, Github []byte
}

func (b *Bundle) documents() map[string]*[]byte {
	return map[string]*[]byte{
		"receipt.json": &b.Receipt, "contractor.json": &b.Contractor,
		"delivery.json": &b.Delivery, "dispatch.json": &b.Dispatch,
		"roster.json": &b.Roster, "github.json": &b.Github,
	}
}

type Snapshot struct {
	root, id, parent string
	marker           os.FileInfo
	data             Bundle
}

// Directory is for consumers which require a configuration path (office).
// It is never the directory of a repository or a writable journal.
func (s Snapshot) Directory() string {
	if s.id == "" {
		return s.root
	}
	return filepath.Join(s.root, ".profile-"+s.id)
}

func (s Snapshot) Legacy() bool { return s.id == "" }

func read(path string) ([]byte, os.FileInfo, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !trusted(info) || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return nil, nil, ErrInvalid
	}
	raw, err := io.ReadAll(io.LimitReader(f, strictjson.MaxBytes+1))
	if err != nil || len(raw) > strictjson.MaxBytes {
		return nil, nil, ErrInvalid
	}
	return raw, info, nil
}
func trusted(info os.FileInfo) bool {
	return info.Sys().(*syscall.Stat_t).Uid == uint32(os.Geteuid()) && info.Mode().Perm()&0022 == 0
}

func (s Snapshot) sum() string {
	raw, _ := json.Marshal(struct {
		Parent    string
		Documents Bundle
	}{s.parent, s.data})
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

func (s *Snapshot) load() error {
	dir := s.Directory()
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || !trusted(info) || info.Mode().Perm() != 0700 {
		return ErrInvalid
	}
	parent, _, err := read(filepath.Join(dir, "previous"))
	if err != nil || len(parent) > 0 && !digest.Match(parent) {
		return ErrInvalid
	}
	s.parent = string(parent)
	for name, dst := range s.data.documents() {
		b, _, e := read(filepath.Join(dir, name))
		if name == "github.json" && os.IsNotExist(e) {
			continue
		}
		if e != nil || !json.Valid(b) {
			return ErrInvalid
		}
		*dst = b
	}
	if s.sum() != s.id {
		return ErrInvalid
	}
	return nil
}

// Open never falls back to a revision on disk if the selector is corrupt.
func Open(root string) (Snapshot, error) { return open(root, "READY") }

func open(root, name string) (Snapshot, error) {
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || !trusted(info) {
		return Snapshot{}, ErrInvalid
	}
	raw, marker, err := read(filepath.Join(root, name))
	if err != nil {
		return Snapshot{}, err
	}
	s := Snapshot{root: root, marker: marker}
	if string(raw) == "v1\n" && name == "READY" {
		return s, nil
	}
	if len(raw) != 68 || string(raw[:3]) != "v2 " || raw[67] != '\n' || !digest.Match(raw[3:67]) {
		return Snapshot{}, ErrInvalid
	}
	s.id = string(raw[3:67])
	if s.load() != nil {
		return Snapshot{}, ErrInvalid
	}
	return s, nil
}

func (s Snapshot) selector() string {
	if s.Legacy() {
		return "v1\n"
	}
	return "v2 " + s.id + "\n"
}

func (s Snapshot) Current() bool {
	if s.marker == nil {
		return false
	}
	raw, now, err := read(filepath.Join(s.root, "READY"))
	return err == nil && string(raw) == s.selector() && os.SameFile(s.marker, now) && s.marker.ModTime() == now.ModTime()
}

// Previous follows activated history only. An abandoned staging directory
// never proves that an earlier request was applied.
func (s Snapshot) Previous() (Snapshot, error) {
	if s.parent == "" {
		return Snapshot{}, os.ErrNotExist
	}
	prior := Snapshot{root: s.root, id: s.parent}
	if prior.load() != nil {
		return Snapshot{}, ErrInvalid
	}
	return prior, nil
}

// Read returns a copy. Existing hand-written v1 profiles may supply just the
// documents required by a single consumer.
func (s Snapshot) Read(name string) ([]byte, error) {
	doc, ok := s.data.documents()[name]
	if !ok && !(s.Legacy() && name == "active.json") {
		return nil, ErrInvalid
	}
	if s.Legacy() {
		b, _, err := read(filepath.Join(s.root, name))
		return b, err
	}
	if *doc == nil {
		return nil, os.ErrNotExist
	}
	return append([]byte(nil), (*doc)...), nil
}
func (s Snapshot) Decode(name string, dst any) error {
	raw, err := s.Read(name)
	if err != nil {
		return err
	}
	return strictjson.Decode(raw, dst)
}
