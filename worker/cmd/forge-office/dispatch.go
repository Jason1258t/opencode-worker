package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"forge.local/worker/office"
)

type operatorPlan struct {
	UID *int `json:"uid"`
	office.Plan
}

// Local operator credentials are pinned to an OS identity. No credentials in
// order data, environment variables or command output are consulted.
func operatorConfig(path string, dst any) error {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || !fi.Mode().IsRegular() || fi.Mode().Perm()&0022 != 0 || st.Uid != uint32(os.Geteuid()) {
		return office.ErrDenied
	}
	return decode(f, dst, 1<<20)
}

func (db ledger) dispatchLoop(dir, config, path, actor, cache string, interval time.Duration, in io.Reader, out io.Writer) error {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	for {
		pass, stop := context.WithTimeout(ctx, 60*time.Second)
		err := db.dispatchPass(pass, dir, config, path, actor, cache, in, out)
		stop()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil || interval == 0 {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(interval):
		}
	}
}

func (db ledger) dispatchPass(ctx context.Context, dir, config, path, actor, cache string, in io.Reader, out io.Writer) error {
	var plan operatorPlan
	var roster office.Config
	if err := operatorConfig(path, &plan); err != nil {
		return err
	}
	if err := operatorConfig(config, &roster); err != nil {
		return err
	}
	if plan.UID == nil || *plan.UID != os.Geteuid() || plan.Supervisor != actor || roster.Projects[plan.Project][actor].Role != "supervisor" {
		return office.ErrDenied
	}
	s, err := db.open(ctx, dir, roster)
	if err != nil {
		return err
	}
	defer s.Close()
	if cache != "" {
		data, e := io.ReadAll(io.LimitReader(in, office.CacheLimit+1))
		if e != nil {
			return e
		}
		key, e := s.PutCache(ctx, plan.Project, cache, data)
		if e != nil {
			return db.safe(e)
		}
		return json.NewEncoder(out).Encode(map[string]string{"sha256": key})
	}
	result, err := s.Dispatch(ctx, actor, plan.Plan, s.LocalAdapters())
	if err != nil {
		return db.safe(err)
	}
	return json.NewEncoder(out).Encode(result)
}
