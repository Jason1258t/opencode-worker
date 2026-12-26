package office

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

const CacheLimit = 8 << 20

var ErrBusy = errors.New("office: cache in use")

func identity(fi os.FileInfo) (string, bool) {
	stat, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) || fi.Mode().Perm()&0077 != 0 || (!fi.IsDir() && (!fi.Mode().IsRegular() || stat.Nlink != 1)) {
		return "", false
	}
	return fmt.Sprintf("%d:%d", stat.Dev, stat.Ino), true
}

func (s *Store) cacheLock(project, name string, mode int) (*os.File, error) {
	if s.reader || !idPattern.MatchString(name) || !s.cfg.Policies[project].permits("cleanup", name, "") {
		return nil, ErrDenied
	}
	dir := s.dir
	for _, part := range []string{"cache", project, name} {
		dir = filepath.Join(dir, part)
		if e := privateDir(dir); e != nil {
			return nil, e
		}
		fi, e := os.Lstat(dir)
		if e != nil {
			return nil, e
		}
		if _, ok := identity(fi); !ok {
			return nil, ErrDenied
		}
	}
	handle, e := os.Open(dir)
	if e != nil {
		return nil, e
	}
	if e = syscall.Flock(int(handle.Fd()), mode|syscall.LOCK_NB); e != nil {
		handle.Close()
		if errors.Is(e, syscall.EWOULDBLOCK) {
			return nil, ErrBusy
		}
		return nil, e
	}
	return handle, nil
}

// LeaseCache holds a shared lock until Close. Consumers must participate in
// this protocol for the full lifetime of every cache use.
func (s *Store) LeaseCache(project, name string) (io.Closer, error) {
	return s.cacheLock(project, name, syscall.LOCK_SH)
}

// PutCache accepts bounded, disposable bytes only. Unknown files never enter
// the deletion manifest, even after an interrupted write.
func (s *Store) PutCache(ctx context.Context, project, name string, data []byte) (string, error) {
	if len(data) == 0 || len(data) > CacheLimit {
		return "", ErrInvalid
	}
	lock, e := s.cacheLock(project, name, syscall.LOCK_EX)
	if e != nil {
		return "", e
	}
	defer lock.Close()
	key := fmt.Sprintf("%x", sha256.Sum256(data))
	f, e := os.OpenFile(filepath.Join(lock.Name(), key), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return "", e
	}
	_, e = f.Write(data)
	fi, statErr := f.Stat()
	if e = errors.Join(e, statErr, f.Sync(), f.Close()); e != nil {
		return "", e
	}
	token, ok := identity(fi)
	if !ok {
		return "", ErrDenied
	}
	release, e := s.writeTurn(ctx)
	if e != nil {
		return "", e
	}
	defer release()
	_, e = s.db.ExecContext(ctx, "insert into cache_objects values($1,$2,$3,$4,$5)", project, name, key, len(data), token)
	return key, e
}

func (s *Store) cleanup(ctx context.Context, j Job) (Finding, error) {
	if j.Kind != "cleanup" {
		return Finding{}, ErrDenied
	}
	lock, e := s.cacheLock(j.Project, j.Subject, syscall.LOCK_EX)
	if errors.Is(e, ErrBusy) {
		return Finding{"skipped: active cache lease", "busy:" + j.Operation}, nil
	}
	if e != nil {
		return Finding{}, e
	}
	defer lock.Close()
	// Iterate only entries positively registered as disposable by PutCache.
	rows, e := s.db.QueryContext(ctx, "select name,size,identity from cache_objects where project=$1 and cache=$2 order by rowid limit 256", j.Project, j.Subject)
	if e != nil {
		return Finding{}, e
	}
	defer rows.Close()
	type object struct {
		name     string
		size     int64
		identity string
	}
	var items []object
	for rows.Next() {
		var o object
		if e = rows.Scan(&o.name, &o.size, &o.identity); e != nil {
			return Finding{}, e
		}
		items = append(items, o)
	}
	if e = errors.Join(rows.Err(), rows.Close()); e != nil {
		return Finding{}, e
	}
	count := 0
	var total int64
	for _, o := range items {
		if ctx.Err() != nil {
			return Finding{}, ctx.Err()
		}
		if !digest.MatchString(o.name) || o.size <= 0 || o.size > CacheLimit {
			continue
		}
		path := filepath.Join(lock.Name(), o.name)
		fi, e := os.Lstat(path)
		if e != nil {
			continue
		}
		token, ok := identity(fi)
		if !ok || !fi.Mode().IsRegular() || token != o.identity || fi.Size() != o.size {
			continue
		}
		f, e := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if e != nil {
			continue
		}
		opened, se := f.Stat()
		if se != nil || !os.SameFile(opened, fi) {
			f.Close()
			continue
		}
		h := sha256.New()
		n, re := io.Copy(h, io.LimitReader(f, CacheLimit+1))
		if errors.Join(re, f.Close()) != nil || n != o.size || fmt.Sprintf("%x", h.Sum(nil)) != o.name {
			continue
		}
		release, e := s.writeTurn(ctx)
		if e != nil {
			return Finding{}, e
		}
		current, e := os.Lstat(path)
		if e != nil || !os.SameFile(fi, current) || current.Size() != n {
			release()
			continue
		}
		if _, ok = identity(current); !ok {
			release()
			continue
		}
		if ctx.Err() != nil {
			release()
			return Finding{}, ctx.Err()
		}
		if e = os.Remove(path); e == nil {
			_, e = s.db.ExecContext(ctx, "delete from cache_objects where project=$1 and cache=$2 and name=$3", j.Project, j.Subject, o.name)
		}
		release()
		if e != nil {
			return Finding{}, e
		}
		count++
		total += n
	}
	text := fmt.Sprintf("removed=%d logicalBytes=%d retainedRegistered=%d", count, total, len(items)-count)
	return Finding{text, fmt.Sprintf("cache:%x", sha256.Sum256([]byte(j.Operation+text)))}, nil
}
