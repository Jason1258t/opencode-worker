// Package localstore supplies private v1 history and artifact adapters.
package localstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	st "forge.local/contracts/storage/v1"
	_ "modernc.org/sqlite"
	"net/url"
	"os"
	"slices"
	"strconv"
)

type History struct{ db *sql.DB }

var _ st.LogStorage = (*History)(nil)
var _ st.SessionStorage = (*History)(nil)
var _ st.TaskReports = (*History)(nil)
var ErrMismatch = errors.New("identity or content mismatch")

func Open(path string) (*History, error) {
	db, e := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: path}).String()+"?_pragma=busy_timeout(3000)")
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	_, e = db.Exec(`
 CREATE TABLE IF NOT EXISTS logs(seq INTEGER PRIMARY KEY,p TEXT,a TEXT,id TEXT,data BLOB,UNIQUE(p,a,id));
 CREATE TABLE IF NOT EXISTS sessions(p TEXT,id TEXT,data BLOB,PRIMARY KEY(p,id));
 CREATE TABLE IF NOT EXISTS lines(p TEXT,s TEXT,id TEXT,pos INTEGER,rev INTEGER,data BLOB,PRIMARY KEY(p,s,id),UNIQUE(p,s,pos));
 CREATE TABLE IF NOT EXISTS reports(p TEXT,id TEXT,data BLOB,PRIMARY KEY(p,id));`)
	if e != nil {
		db.Close()
		return nil, e
	}
	return &History{db}, nil
}
func (h *History) Close() error { return h.db.Close() }
func (h *History) insert(ctx context.Context, query string, v any, args ...any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	r, e := h.db.ExecContext(ctx, query, append(args, b)...)
	if e != nil {
		return e
	}
	if n, _ := r.RowsAffected(); n != 1 {
		return ErrMismatch
	}
	return nil
}
func (h *History) Append(ctx context.Context, v st.Event) error {
	return h.insert(ctx, "INSERT INTO logs(p,a,id,data) VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET data=excluded.data WHERE data=excluded.data", v, v.ProjectID, v.AttemptID, v.EventID)
}
func (h *History) Read(ctx context.Context, p, a, after string, limit int) ([]st.Event, string, error) {
	var pos int64
	if after != "" {
		var e error
		pos, e = strconv.ParseInt(after, 10, 64)
		if e != nil || pos < 0 {
			return nil, "", ErrMismatch
		}
	}
	rows, e := h.db.QueryContext(ctx, "SELECT seq,data FROM logs WHERE p=? AND a=? AND seq>? ORDER BY seq LIMIT ?", p, a, pos, limit)
	if e != nil {
		return nil, "", e
	}
	defer rows.Close()
	events := []st.Event{}
	for rows.Next() {
		var b []byte
		var v st.Event
		if e = rows.Scan(&pos, &b); e != nil {
			return nil, "", e
		}
		if e = json.Unmarshal(b, &v); e != nil {
			return nil, "", e
		}
		events = append(events, v)
	}
	return events, strconv.FormatInt(pos, 10), rows.Err()
}
func (h *History) Register(ctx context.Context, v st.Session) error {
	return h.insert(ctx, "INSERT INTO sessions VALUES(?,?,?) ON CONFLICT DO UPDATE SET data=excluded.data WHERE data=excluded.data", v, v.ProjectID, v.SessionID)
}
func (h *History) read(ctx context.Context, query, p, id string, out any) error {
	var b []byte
	if e := h.db.QueryRowContext(ctx, query, p, id).Scan(&b); e != nil {
		if errors.Is(e, sql.ErrNoRows) {
			return os.ErrNotExist
		}
		return e
	}
	return json.Unmarshal(b, out)
}
func (h *History) Upsert(ctx context.Context, v st.Line) error {
	var s st.Session
	if e := h.read(ctx, "SELECT data FROM sessions WHERE p=? AND id=?", v.ProjectID, v.SessionID, &s); e != nil {
		return e
	}
	if v.AttemptID != s.AttemptID || v.WorkerID != s.WorkerID || v.Revision == 0 || v.Position == 0 {
		return ErrMismatch
	}
	return h.insert(ctx, `INSERT INTO lines VALUES(?,?,?,?,?,?) ON CONFLICT(p,s,id) DO UPDATE SET
 data=CASE WHEN excluded.rev>rev THEN excluded.data ELSE data END,rev=max(rev,excluded.rev)
 WHERE pos=excluded.pos AND (rev!=excluded.rev OR data=excluded.data)`, v, v.ProjectID, v.SessionID, v.EventID, v.Position, v.Revision)
}
func (h *History) Tail(ctx context.Context, p, id string, limit int) (s st.Session, lines []st.Line, e error) {
	if e = h.read(ctx, "SELECT data FROM sessions WHERE p=? AND id=?", p, id, &s); e != nil {
		return
	}
	rows, e := h.db.QueryContext(ctx, "SELECT data FROM lines WHERE p=? AND s=? ORDER BY pos DESC LIMIT ?", p, id, limit)
	if e != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var b []byte
		var v st.Line
		if e = rows.Scan(&b); e != nil {
			return
		}
		if e = json.Unmarshal(b, &v); e != nil {
			return
		}
		lines = append(lines, v)
	}
	slices.Reverse(lines)
	return s, lines, rows.Err()
}
func (h *History) Save(ctx context.Context, v st.Report) error {
	return h.insert(ctx, "INSERT INTO reports VALUES(?,?,?) ON CONFLICT DO UPDATE SET data=excluded.data WHERE data=excluded.data", v, v.ProjectID, v.ReportID)
}
func (h *History) Get(ctx context.Context, p, id string) (v st.Report, e error) {
	e = h.read(ctx, "SELECT data FROM reports WHERE p=? AND id=?", p, id, &v)
	return
}
