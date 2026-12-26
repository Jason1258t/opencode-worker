package backend

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"

	"forge.local/analytics/snapshot"
	ts "forge.local/contracts/taskservice/v1"
	"forge.local/gateway"
)

// Modules are enabled explicitly. Authorize these operations as installation-wide
// administration, never by granting ordinary access to a project's tasks.
// Connect owns durable actor/key deduplication, immutable project bindings,
// current catalog validation and TaskService registration. List is read-only.
type Modules struct {
	RepositoryProfiles interface {
		List(ctx context.Context) (any, error)
		Connect(ctx context.Context, actor, key string, input map[string]any) (any, error)
	}
	ProjectOperations func(context.Context, string) (any, error)
	Operations        func(context.Context) (any, error)
	Library           *gateway.Library
	AnalyticsFile     string
}

func OpenConnections(path string) (*gateway.Library, error) { return gateway.Open(path) }
func (q *request) modules() (any, error) {
	m := q.cfg.Modules
	if q.Operation == "operationsSummary" {
		var snapshot any
		var err error
		if q.Project != "" && m.ProjectOperations != nil {
			snapshot, err = m.ProjectOperations(q.Context, q.Project)
		} else if m.Operations != nil {
			snapshot, err = m.Operations(q.Context)
		} else {
			return nil, ts.ErrUnavailable
		}
		if err != nil {
			return nil, ts.ErrUnavailable
		}
		raw, err := json.Marshal(snapshot)
		if err != nil || len(raw) > 4<<20 {
			return nil, ts.ErrUnavailable
		}
		v, err := decode(raw, "OperationsSummary")
		if err != nil {
			return nil, ts.ErrUnavailable
		}
		if q.Project != "" && q.Project != field(v, "projectId") {
			return nil, ts.ErrUnavailable
		}
		if !q.allowed(Access{Operation: q.Operation, Project: field(v, "projectId")}) {
			return nil, denied
		}
		// The dashboard must not reveal routes hidden from the library view.
		if !q.allowed(Access{Operation: "listRoutes"}) {
			v["routes"] = []any{}
		} else {
			v["routes"] = slices.DeleteFunc(v["routes"].([]any), func(item any) bool {
				return !q.allowed(Access{Operation: "listRoutes", Route: field(item.(object), "id")})
			})
		}
		return v, nil
	}
	if q.Operation == "analyticsSummary" {
		if m.AnalyticsFile == "" {
			return nil, ts.ErrUnavailable
		}
		// Check the warning after opening the snapshot. A writer may have
		// marked it before publishing the replacement we are about to read.
		f, e := os.Open(m.AnalyticsFile)
		incomplete, markerErr := snapshot.Incomplete(m.AnalyticsFile)
		if e != nil {
			if os.IsNotExist(e) && incomplete {
				return object{"items": []any{}, "incomplete": true}, nil
			}
			return nil, ts.ErrUnavailable
		}
		defer f.Close()
		if markerErr != nil {
			return nil, ts.ErrUnavailable
		}
		b, e := io.ReadAll(io.LimitReader(f, (4<<20)+1))
		if e != nil || len(b) > 4<<20 {
			return nil, ts.ErrUnavailable
		}
		v, e := decode(b, "AnalyticsSummary")
		if _, embedded := v["incomplete"]; e != nil || embedded {
			return nil, ts.ErrUnavailable
		}
		if incomplete {
			v["incomplete"] = true
		}
		return v, nil
	}
	if m.Library == nil {
		return nil, ts.ErrUnavailable
	}
	if q.rev > 9007199254740991 {
		return nil, invalid
	}
	var out any
	var err error
	switch q.Operation {
	case "listRoutes":
		items, e := m.Library.Routes(q)
		if e != nil {
			return nil, ts.ErrUnavailable
		}
		items = slices.DeleteFunc(items, func(route gateway.Route) bool {
			return !q.allowed(Access{Operation: q.Operation, Route: route.ID})
		})
		out = object{"items": items}
	case "saveRoute", "deleteRoute":
		var in gateway.Route
		if q.Operation == "saveRoute" && json.Unmarshal(encode(q.body), &in) != nil {
			return nil, invalid
		}
		in.ID, in.Revision = q.Route, int64(q.rev)
		out, err = m.Library.ChangeRoute(q, q.actor, q.key, in, q.Operation == "deleteRoute")
	case "getModelMatrix":
		items, e := m.Library.ModelMatrix(q)
		if e != nil {
			return nil, ts.ErrUnavailable
		}
		visible := items[:0]
		for _, item := range items {
			if q.allowed(Access{Operation: "listConnections", Connection: item.ConnectionID}) {
				item.Detail = matrixDetail(item)
				visible = append(visible, item)
			}
		}
		out = object{"items": visible}
	case "listConnections":
		items, e := m.Library.List(q)
		if e != nil {
			return nil, ts.ErrUnavailable
		}
		items = slices.DeleteFunc(items, func(c gateway.Connection) bool {
			return !q.allowed(Access{Operation: q.Operation, Connection: c.ID})
		})
		out = object{"items": items}
	case "testConnection":
		out, err = m.Library.TestOnce(q, q.actor, q.key, q.Connection, int64(q.body["revision"].(float64)))
	case "saveConnection", "deleteConnection":
		in := gateway.Fields{Revision: int64(q.rev)}
		if q.Operation == "saveConnection" {
			if json.Unmarshal(encode(q.body), &in) != nil || in.Revision != int64(q.rev) {
				return nil, invalid
			}
		}
		out, err = m.Library.Change(q, q.actor, q.key, q.Connection, in, q.Operation == "deleteConnection")
	default:
		return nil, invalid
	}
	switch {
	case errors.Is(err, gateway.ErrConflict):
		return nil, ts.ErrConflict
	case errors.Is(err, gateway.ErrMissing), errors.Is(err, gateway.ErrRouteMissing):
		return nil, ts.ErrNotFound
	case errors.Is(err, gateway.ErrProbeUnknown):
		return nil, ts.ErrUnknown
	case errors.Is(err, gateway.ErrReuse):
		return nil, ts.ErrKeyReuse
	case errors.Is(err, gateway.ErrInvalid), errors.Is(err, gateway.ErrRoute):
		return nil, invalid
	}
	return out, err
}

// The panel renders detail as text. Never forward a provider response or an
// unrecognized diagnostic from the library.
func matrixDetail(item gateway.ModelMatrixItem) string {
	if item.Status == "stale" {
		return "С проверки прошла минута или больше. Результат больше не влияет на выбор."
	}
	switch item.Detail {
	case "disabled":
		return "Подключение выключено и пропускается при выборе."
	case "not_checked":
		return "Для текущей версии подключения ещё нет проверки каталога."
	case "model_listed":
		if len(item.Inference) != 0 {
			return "Модель есть в каталоге. Каталог не подтверждает генерацию или остаток квоты."
		}
		return "Модель есть в каталоге. Генерация и остаток квоты не проверялись."
	case "model_not_listed":
		return "Модель отсутствует в ответе каталога. Подключение временно исключено."
	case "denied":
		return "Провайдер отклонил доступ к каталогу. Подключение временно исключено."
	case "egress_denied":
		return "Сетевая политика не разрешила запрос каталога. Подключение временно исключено."
	case "rate_limited":
		return "Провайдер ограничил частоту запросов. Подключение временно исключено."
	case "unreachable":
		return "Не удалось связаться с провайдером. Подключение временно исключено."
	case "missing_key_or_binding":
		return "Для проверки нет ключа, привязанного к адресу провайдера."
	case "catalog_unsupported":
		return "Провайдер не поддерживает запрос каталога. Доступность модели неизвестна."
	case "invalid_catalog", "catalog_error", "invalid_url":
		return "Не удалось получить корректный каталог. Доступность модели неизвестна."
	default:
		return "Не удалось подтвердить результат проверки каталога."
	}
}
