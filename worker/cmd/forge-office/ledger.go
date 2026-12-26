package main

import (
	"context"
	"errors"
	"os"
	"regexp"
	"strings"

	"forge.local/worker/office"
)

var (
	envName      = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)
	errOfficeEnv = errors.New("office: -office-dsn-env requires the name of a nonempty environment variable")
	errOfficeDB  = errors.New("office: PostgreSQL operation failed, verify transport, runtime role and schema before reconciling")
)

// A zero value selects SQLite. An explicit empty flag never does.
type ledger struct {
	postgres bool
	env      string
}

func (l *ledger) selectPostgres(name string) error {
	l.postgres = true
	l.env = name
	// Validate separately because flag's parse errors include the raw argument.
	return nil
}

func (l ledger) validate() error {
	if l.postgres && (!envName.MatchString(l.env) || strings.TrimSpace(os.Getenv(l.env)) == "") {
		return errOfficeEnv
	}
	return nil
}

func (l ledger) open(ctx context.Context, dir string, cfg office.Config) (*office.Store, error) {
	if !l.postgres {
		return office.Open(dir, cfg)
	}
	if err := l.validate(); err != nil {
		return nil, err
	}
	store, err := office.OpenPostgres(ctx, dir, cfg, os.Getenv(l.env))
	if err != nil {
		return nil, l.safe(err)
	}
	return store, nil
}

// Driver diagnostics can contain connection strings or query data.
func (l ledger) safe(err error) error {
	if err == nil || !l.postgres {
		return err
	}
	for _, known := range []error{office.ErrDenied, office.ErrInvalid, office.ErrConflict, office.ErrKeyReuse, office.ErrDisabled, office.ErrExpired, office.ErrBusy, office.ErrUnavailable, context.Canceled, context.DeadlineExceeded} {
		if errors.Is(err, known) {
			return known
		}
	}
	return errOfficeDB
}
