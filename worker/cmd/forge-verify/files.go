package main

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

const maxFile = 8 << 20

var errInput = errors.New("unsupported checkout entry or size limit")

// Pin every directory component. In particular, never open a FIFO blocking
// or follow a replaced parent directory during validation or copying.
func openChild(parent *os.File, name string, dir bool) (*os.File, error) {
	var st unix.Stat_t
	if !dir && (unix.Fstatat(int(parent.Fd()), name, &st, unix.AT_SYMLINK_NOFOLLOW) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG) {
		return nil, errInput
	}
	flags := unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_NOCTTY
	if dir {
		flags |= unix.O_DIRECTORY
	}
	fd, err := unix.Openat(int(parent.Fd()), name, flags, 0)
	if err != nil {
		return nil, errInput
	}
	f := os.NewFile(uintptr(fd), name)
	if unix.Fstat(fd, &st) != nil || (!dir && (st.Mode&unix.S_IFMT != unix.S_IFREG || st.Nlink != 1 || st.Size > maxFile)) {
		f.Close()
		return nil, errInput
	}
	return f, nil
}

func readInput(p string) ([]byte, error) {
	f, err := os.Open(".")
	if err != nil {
		return nil, err
	}
	parts := strings.Split(p, "/")
	for i, name := range parts {
		child, err := openChild(f, name, i < len(parts)-1)
		f.Close()
		if err != nil {
			return nil, err
		}
		f = child
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxFile+1))
	if len(data) > maxFile {
		return nil, errInput
	}
	return data, err
}

type snapshot struct {
	count int
	bytes int64
}

func (s *snapshot) copy(ctx context.Context, src *os.File, dst string, depth int) error {
	if depth > 64 {
		return errInput
	}
	if err := os.Mkdir(dst, 0700); err != nil {
		return err
	}
	for {
		entries, err := src.ReadDir(128)
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		for _, e := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			s.count++
			if s.count > 20000 {
				return errInput
			}
			if sensitive.MatchString(e.Name()) {
				continue
			}
			if !e.IsDir() && !e.Type().IsRegular() {
				return errInput
			}
			f, err := openChild(src, e.Name(), e.IsDir())
			if err != nil {
				return err
			}
			out := filepath.Join(dst, e.Name())
			if e.IsDir() {
				err = s.copy(ctx, f, out, depth+1)
			} else {
				err = s.copyFile(f, out)
			}
			f.Close()
			if err != nil {
				return err
			}
		}
	}
}

func (s *snapshot) copyFile(f *os.File, dst string) error {
	info, err := f.Stat()
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600|info.Mode()&0100)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, io.LimitReader(f, maxFile+1))
	closeErr := out.Close()
	s.bytes += n
	if err != nil || n != info.Size() || n > maxFile || s.bytes > 64<<20 {
		return errInput
	}
	return closeErr
}
