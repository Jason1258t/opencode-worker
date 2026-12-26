package office

import "context"

// PendingDeliveries includes submitted orders awaiting approval even when the
// Worker has already finished. Read details via show with participant checks.
func (s *Store) PendingDeliveries(ctx context.Context, project, actor string) ([]string, error) {
	if s.reader || s.cfg.Projects[project][actor].Role != "delivery" {
		return nil, ErrDenied
	}
	rows, err := s.db.QueryContext(ctx, `select id from orders where project=$1 and recipient=$2
 and (body->>'kind')='delivery' and (body->>'state') in ('unknown','submitted') order by rowid`, project, actor)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
