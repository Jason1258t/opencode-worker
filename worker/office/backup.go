package office

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
)

const snapshot = "snapshot.sqlite"

type PendingOrder struct {
	Project string `json:"project"`
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	State   string `json:"state"`
}

type BackupReport struct {
	SHA256  string         `json:"sha256"`
	Orders  int            `json:"orders"`
	Intents int            `json:"intents"`
	Notes   int            `json:"notes"`
	Pending []PendingOrder `json:"pending"`
}

func backupPath(dir string) (string, error) {
	if dir == "" || strings.Contains("/"+dir+"/", "/../") {
		return "", ErrInvalid
	}
	p, e := filepath.Abs(dir)
	if e != nil {
		return "", e
	}
	// Darwin's standard TMPDIR starts with the system alias /var.
	if runtime.GOOS == "darwin" && (strings.HasPrefix(p, "/var/") || strings.HasPrefix(p, "/tmp/")) {
		p = "/private" + p
	}
	return p, nil
}

func checkOwner(path string, dir bool) error {
	resolved, e := filepath.EvalSymlinks(path)
	if e != nil || resolved != path {
		return ErrDenied
	}
	st, e := os.Lstat(path)
	if e != nil {
		return e
	}
	raw, ok := st.Sys().(*syscall.Stat_t)
	if !ok || int(raw.Uid) != os.Geteuid() || st.Mode().Perm()&0077 != 0 {
		return ErrDenied
	}
	if dir && !st.IsDir() || !dir && (!st.Mode().IsRegular() || raw.Nlink != 1) {
		return ErrDenied
	}
	return nil
}

func backupDB(dir, name string, write, live bool) (*sql.DB, error) {
	if e := checkOwner(dir, true); e != nil {
		return nil, e
	}
	path := filepath.Join(dir, name)
	if e := checkOwner(path, false); e != nil {
		return nil, e
	}
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		if _, e := os.Lstat(path + suffix); !os.IsNotExist(e) && (!live || checkOwner(path+suffix, false) != nil) {
			return nil, ErrDenied
		}
	}
	mode := "ro"
	if write {
		mode = "rw"
	}
	dsn := url.URL{Scheme: "file", Path: path, RawQuery: "mode=" + mode + "&_pragma=busy_timeout(3000)&_pragma=trusted_schema(0)&_pragma=temp_store(2)"}
	db, e := sql.Open("sqlite", dsn.String())
	if e == nil {
		db.SetMaxOpenConns(1)
	}
	return db, e
}

// Compare the full schema, including the absence of extra views/triggers,
// before treating a database as the current version of an office.
func verifyOffice(ctx context.Context, db *sql.DB) error {
	ref, e := sql.Open("sqlite", ":memory:")
	if e != nil {
		return e
	}
	defer ref.Close()
	// An older office may not have run its first dispatch yet.
	var receipts bool
	if e = db.QueryRowContext(ctx, "select exists(select 1 from sqlite_schema where name='office_dispatch_receipts')").Scan(&receipts); e != nil {
		return e
	}
	expected := coreSchema
	if receipts {
		expected = schema
	}
	if _, e = ref.ExecContext(ctx, expected); e != nil {
		return e
	}
	const q = "select group_concat(sql,char(0) order by type,name) from sqlite_schema where sql is not null and name not like 'sqlite_%'"
	var want, got, integrity string
	if ref.QueryRowContext(ctx, q).Scan(&want) != nil || db.QueryRowContext(ctx, q).Scan(&got) != nil || want != got || db.QueryRowContext(ctx, "pragma integrity_check").Scan(&integrity) != nil || integrity != "ok" {
		return errors.New("invalid office schema or integrity check failed")
	}
	return nil
}

func inspectBackup(ctx context.Context, dir, name string) (BackupReport, error) {
	db, e := backupDB(dir, name, false, false)
	if e != nil {
		return BackupReport{}, e
	}
	defer db.Close()
	if e = verifyOffice(ctx, db); e != nil {
		return BackupReport{}, e
	}
	r := BackupReport{Pending: []PendingOrder{}}
	if e = db.QueryRowContext(ctx, "select (select count(*) from orders),(select count(*) from intents),(select count(*) from notes)").Scan(&r.Orders, &r.Intents, &r.Notes); e != nil {
		return BackupReport{}, e
	}
	rows, e := db.QueryContext(ctx, "select project,id,body from orders order by project,id")
	if e != nil {
		return BackupReport{}, e
	}
	defer rows.Close()
	for rows.Next() {
		var project, id string
		var body []byte
		var o Order
		if rows.Scan(&project, &id, &body) != nil || json.Unmarshal(body, &o) != nil || o.ID != id || o.Project != project || !idPattern.MatchString(project) || !idPattern.MatchString(id) || !idPattern.MatchString(o.Kind) || len(o.History) == 0 || o.History[len(o.History)-1].State != o.State {
			return BackupReport{}, ErrInvalid
		}
		switch o.State {
		case "issued", "running", "unknown", "submitted":
			r.Pending = append(r.Pending, PendingOrder{project, id, o.Kind, o.State})
		case "approved", "cancelled", "denied", "rejected", "withdrawn":
		default:
			return BackupReport{}, ErrInvalid
		}
	}
	if e = rows.Err(); e != nil {
		return BackupReport{}, e
	}
	f, e := os.Open(filepath.Join(dir, name))
	if e != nil {
		return BackupReport{}, e
	}
	defer f.Close()
	h := sha256.New()
	if _, e = io.Copy(h, f); e != nil {
		return BackupReport{}, e
	}
	r.SHA256 = fmt.Sprintf("%x", h.Sum(nil))
	return r, nil
}

func VerifyBackup(ctx context.Context, from string) (BackupReport, error) {
	dir, e := backupPath(from)
	if e != nil {
		return BackupReport{}, e
	}
	return inspectBackup(ctx, dir, snapshot)
}

func Backup(ctx context.Context, from, to string) (BackupReport, error) {
	src, e := backupPath(from)
	if e != nil {
		return BackupReport{}, e
	}
	db, e := backupDB(src, "office.db", false, true)
	if e != nil {
		return BackupReport{}, e
	}
	defer db.Close()
	if e = verifyOffice(ctx, db); e != nil {
		return BackupReport{}, e
	}
	return publishDB(ctx, to, snapshot, func(dir, name string) error {
		// Prevent an accidental office.Open(snapshotDir) from initializing a new office.
		if e := os.Mkdir(filepath.Join(dir, "office.db"), 0700); e != nil {
			return e
		}
		out := url.URL{Scheme: "file", Path: filepath.Join(dir, name)}
		_, e := db.ExecContext(ctx, "VACUUM INTO ?", out.String())
		return e
	})
}

// Restore requires an out-of-band digest and receipt. Hash the exact staged
// bytes before opening them. Never resume pre-snapshot activity automatically.
func Restore(ctx context.Context, from, to, reviewed, evidence string) (BackupReport, error) {
	if !digest.MatchString(reviewed) || !refPattern.MatchString(evidence) {
		return BackupReport{}, ErrInvalid
	}
	src, e := backupPath(from)
	if e != nil {
		return BackupReport{}, e
	}
	if e = checkOwner(src, true); e != nil {
		return BackupReport{}, e
	}
	path := filepath.Join(src, snapshot)
	if e = checkOwner(path, false); e != nil {
		return BackupReport{}, e
	}
	f, e := os.Open(path)
	if e != nil {
		return BackupReport{}, e
	}
	defer f.Close()
	return publishDB(ctx, to, "office.db", func(dir, name string) error {
		out, e := os.OpenFile(filepath.Join(dir, name), os.O_WRONLY, 0)
		if e != nil {
			return e
		}
		h := sha256.New()
		_, e = io.Copy(io.MultiWriter(out, h), f)
		if e = errors.Join(e, out.Close()); e != nil {
			return e
		}
		if fmt.Sprintf("%x", h.Sum(nil)) != reviewed {
			return errors.New("snapshot digest mismatch")
		}
		if _, e = inspectBackup(ctx, dir, name); e != nil {
			return e
		}
		db, e := backupDB(dir, name, true, false)
		if e != nil {
			return e
		}
		defer db.Close()
		// Review grants access to other agents' notes and cannot enter unknown.
		_, e = db.ExecContext(ctx, `update orders set body=json_set(body,
 '$.state',case json_extract(body,'$.kind') when 'review' then 'cancelled' else 'unknown' end,
 '$.history[#]',json_object('actor','office-restore','at',?,'evidence',?,
 'text','Recovered from snapshot '||?||'. Verify external receipts before further work.',
 'state',case json_extract(body,'$.kind') when 'review' then 'cancelled' else 'unknown' end))
 where json_extract(body,'$.state') in ('issued','running')`, time.Now().UTC().Format(time.RFC3339Nano), evidence, reviewed)
		return e
	})
}

func publishDB(ctx context.Context, to, name string, write func(string, string) error) (BackupReport, error) {
	dir, e := backupPath(to)
	if e != nil {
		return BackupReport{}, e
	}
	parent := filepath.Dir(dir)
	if resolved, e := filepath.EvalSymlinks(parent); e != nil || resolved != parent {
		return BackupReport{}, ErrDenied
	}
	if e = os.Mkdir(dir, 0700); e != nil {
		return BackupReport{}, e
	}
	if e = checkOwner(dir, true); e != nil {
		return BackupReport{}, e
	}
	const pending = ".pending.sqlite"
	path := filepath.Join(dir, pending)
	f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if e != nil {
		return BackupReport{}, e
	}
	defer f.Close()
	defer os.Remove(path)
	if e = write(dir, pending); e != nil {
		return BackupReport{}, e
	}
	r, e := inspectBackup(ctx, dir, pending)
	if e != nil {
		return BackupReport{}, e
	}
	if e = f.Sync(); e != nil {
		return BackupReport{}, e
	}
	if e = ctx.Err(); e != nil {
		return BackupReport{}, e
	}
	// Link is atomic and never replaces an existing office.db.
	if e = os.Link(path, filepath.Join(dir, name)); e != nil {
		return BackupReport{}, e
	}
	if e = os.Remove(path); e != nil {
		return BackupReport{}, e
	}
	for _, p := range []string{dir, parent} {
		d, e := os.Open(p)
		if e != nil {
			return BackupReport{}, e
		}
		if e = errors.Join(d.Sync(), d.Close()); e != nil {
			return BackupReport{}, e
		}
	}
	return r, nil
}
