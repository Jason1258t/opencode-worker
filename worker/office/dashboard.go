package office

import (
	"context"
	"encoding/json"
)

// Dashboard is an administrator-only projection. Callers must authorize the
// operator for this project. Never expose this as an agent request.
func (s *Store) Dashboard(ctx context.Context, project string) ([]Order, error) {
	if _, ok := s.cfg.Projects[project]; !ok {
		return nil, ErrDenied
	}
	q := "select body from orders where project=$1 order by rowid desc limit 200"
	if s.reader {
		q = "select body from dashboard where project=$1 order by rowid desc limit 200"
	}
	rows, err := s.db.QueryContext(ctx, q, project)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	orders := make([]Order, 0)
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var order Order
		if err := json.Unmarshal(raw, &order); err != nil {
			return nil, err
		}
		orders = append(orders, order)
	}
	return orders, rows.Err()
}
