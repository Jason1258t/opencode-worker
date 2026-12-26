package localstore

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	st "forge.local/contracts/storage/v1"
)

func TestImmutableAndIsolated(t *testing.T) {
	ctx := t.Context()
	dir := t.TempDir()
	h, e := Open(filepath.Join(dir, "h.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer h.Close()
	s := st.Session{ProjectID: "p", AttemptID: "a", SessionID: "s", WorkerID: "w"}
	if e = h.Register(ctx, s); e != nil {
		t.Fatal(e)
	}
	l := st.Line{Event: st.Event{ProjectID: "p", AttemptID: "a", WorkerID: "w", EventID: "x"}, SessionID: "s", Position: 1}
	for _, revision := range []uint64{1, 2, 2, 1} {
		l.Revision = revision
		if e = h.Upsert(ctx, l); e != nil {
			t.Fatal(e)
		}
	}
	l.Position = 2
	l.Revision = 3
	if h.Upsert(ctx, l) == nil {
		t.Fatal("changed position")
	}
	_, lines, e := h.Tail(ctx, "p", "s", 10)
	if e != nil || len(lines) != 1 || lines[0].Revision != 2 {
		t.Fatal(lines, e)
	}
	if _, _, e = h.Tail(ctx, "other", "s", 10); e == nil {
		t.Fatal("cross project")
	}
	b := Blobs{Directory: dir}
	o := st.Object{ProjectID: "p", ArtifactID: "../../x", SizeBytes: 3, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("one")))}
	for range 2 {
		if e = b.PutIfAbsent(ctx, o, strings.NewReader("one")); e != nil {
			t.Fatal(e)
		}
	}
	other := o
	other.SHA256 = fmt.Sprintf("%x", sha256.Sum256([]byte("two")))
	if b.PutIfAbsent(ctx, other, strings.NewReader("two")) == nil {
		t.Fatal("replaced")
	}
	if e = os.WriteFile(b.path(o.ProjectID, o.ArtifactID), []byte("two"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = b.Open(ctx, o); e == nil {
		t.Fatal("tamper undetected")
	}
}
