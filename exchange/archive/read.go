package archive

import (
	"context"
	"strconv"
	"time"

	"forge.local/exchange"
	"github.com/jackc/pgx/v5"
)

type Count struct {
	State    string    `json:"state"`
	Total    int64     `json:"total"`
	OldestAt time.Time `json:"oldestAt"`
	NewestAt time.Time `json:"newestAt"`
}

const columns = "project,id,kind,department,state,revision::text,at,submicro"

func read(row pgx.Row) (exchange.Event, error) {
	var e exchange.Event
	var rev string
	var rem int16
	err := row.Scan(&e.Project, &e.ID, &e.Kind, &e.To, &e.State, &rev, &e.At, &rem)
	if err != nil {
		return exchange.Event{}, err
	}
	e.Revision, err = strconv.ParseUint(rev, 10, 64)
	e.At = e.At.UTC().Add(time.Duration(rem))
	return e, err
}

func (s *Store) Get(ctx context.Context, project, id string) (exchange.Event, error) {
	if s.reader {
		return exchange.Event{}, ErrDenied
	}
	if !token.MatchString(project) || !orderID.MatchString(id) {
		return exchange.Event{}, ErrInvalid
	}
	e, err := read(s.pool.QueryRow(ctx, "select "+columns+" from forge_archive.states where project=$1 and id=$2", project, id))
	return e, safe(ctx, err)
}

// List returns the newest revisions first, even when producers' clocks differ.
func (s *Store) List(ctx context.Context, project string, limit int) ([]exchange.Event, error) {
	if !token.MatchString(project) || limit < 1 || limit > 200 {
		return nil, ErrInvalid
	}
	rows, err := s.pool.Query(ctx, "select "+columns+" from forge_archive.recent where project=$1 order by forge_archive.recent.revision desc limit $2", project, limit)
	if err != nil {
		return nil, safe(ctx, err)
	}
	defer rows.Close()
	items := []exchange.Event{}
	for rows.Next() {
		e, err := read(rows)
		if err != nil {
			return nil, safe(ctx, err)
		}
		items = append(items, e)
	}
	if err = rows.Err(); err != nil {
		return nil, safe(ctx, err)
	}
	return items, nil
}

func (s *Store) Summary(ctx context.Context, project string) ([]Count, error) {
	if !token.MatchString(project) {
		return nil, ErrInvalid
	}
	rows, err := s.pool.Query(ctx, "select state,total,oldest_at,newest_at from forge_archive.summary where project=$1 order by state", project)
	if err != nil {
		return nil, safe(ctx, err)
	}
	defer rows.Close()
	out := []Count{}
	for rows.Next() {
		var c Count
		if err = rows.Scan(&c.State, &c.Total, &c.OldestAt, &c.NewestAt); err != nil {
			return nil, safe(ctx, err)
		}
		c.OldestAt = c.OldestAt.UTC()
		c.NewestAt = c.NewestAt.UTC()
		out = append(out, c)
	}
	if err = rows.Err(); err != nil {
		return nil, safe(ctx, err)
	}
	return out, nil
}
