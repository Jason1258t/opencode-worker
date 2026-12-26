import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowRight,
  Boxes,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  Clock3,
  FileCheck2,
  ListChecks,
  RefreshCw,
  Route,
  Search,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react'
import { api } from './api'
import { demo } from './types'
import { harnessName } from './library'
import { overdue, type Operations } from './operations'
import { ModuleError } from './Connections'
import { Loading, Select } from './ui'
import c from './library.module.css'
import s from './style.module.css'
import o from './office.module.css'

const kinds = new Map([
  ['acceptance', 'Приёмка'],
  ['delivery', 'Доставка'],
  ['maintenance', 'Обслуживание'],
  ['cleanup', 'Очистка'],
  ['capability', 'Доступ к ресурсу'],
  ['documentation', 'Документация'],
  ['research', 'Исследование'],
  ['review', 'Сверка опыта'],
])
const policyNames = new Map([
  ['capabilities', 'Возможности'],
  ['destinations', 'Назначения'],
  ['caches', 'Кеши'],
])
const orderStates = new Map<string, [string, string, LucideIcon]>([
  ['issued', ['Выдан', 'blue', CircleDashed]],
  ['running', ['В работе', 'iris', Clock3]],
  ['unknown', ['Исход неизвестен', 'orange', CircleHelp]],
  ['submitted', ['На проверке', 'blue', FileCheck2]],
  ['approved', ['Одобрен', 'green', CircleCheck]],
  ['denied', ['Отказ', 'orange', CircleDashed]],
  ['rejected', ['Отклонён', 'orange', CircleDashed]],
  ['cancelled', ['Отменён', 'muted', CircleDashed]],
  ['withdrawn', ['Отозван', 'muted', CircleDashed]],
])
const stateLabel = (v: string) => orderStates.get(v)?.[0] ?? v
const kindLabel = (v: string) => kinds.get(v) ?? v
const policyLabel = (v: string) => policyNames.get(v) ?? v
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
function Time({ value }: { value: string }) {
  return (
    <time dateTime={value} title={value}>
      {date.format(new Date(value))}
    </time>
  )
}
function Panel({
  title,
  icon: Icon,
  count,
  children,
}: {
  title: string
  icon: LucideIcon
  count: number
  children: ReactNode
}) {
  return (
    <section aria-label={title} className={o.panel}>
      <h2>
        <Icon data-color="iris" />
        {title}
        <span>{count}</span>
      </h2>
      {children}
    </section>
  )
}
function Filter({
  label,
  all,
  value,
  options,
  display,
  change,
}: {
  label: string
  all: string
  value: string
  options: string[]
  display: (v: string) => string
  change: (v: string) => void
}) {
  return (
    <Select label={label} content={value ? display(value) : all} value={value} onChange={change}>
      <option value="">{all}</option>
      {Array.from(new Set(options)).map((v) => (
        <option key={v} value={v}>
          {display(v)}
        </option>
      ))}
    </Select>
  )
}
function Orders({ rows, generatedAt }: { rows: Operations['orders']; generatedAt: string }) {
  const [kind, pick] = useState('')
  const [state, choose] = useState('')
  const filtered = rows.filter((r) => (!kind || r.kind === kind) && (!state || r.state === state))
  return (
    <Panel title="Ордера" icon={ListChecks} count={filtered.length}>
      {rows.length > 0 && (
        <div className={o.filters}>
          <Filter
            label="Вид ордера"
            all="Все виды"
            value={kind}
            change={pick}
            options={[...rows.map((r) => r.kind), ...(kind ? [kind] : [])]}
            display={kindLabel}
          />
          <Filter
            label="Состояние ордера"
            all="Все состояния"
            value={state}
            change={choose}
            options={[...rows.map((r) => r.state), ...(state ? [state] : [])]}
            display={stateLabel}
          />
          {(kind || state) && (
            <button
              onClick={() => {
                pick('')
                choose('')
              }}
            >
              Сбросить
            </button>
          )}
        </div>
      )}
      {!filtered.length ? (
        <p className={o.blank}>{rows.length ? 'Нет подходящих ордеров' : 'Нет ордеров'}</p>
      ) : (
        <table aria-label="Реестр ордеров" className={o.table}>
          <thead>
            <tr>
              <th>Ордер</th>
              <th>Цель</th>
              <th>Состояние</th>
              <th>Срок</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((row) => {
              const [label, color, Icon] =
                orderStates.get(row.state) ?? ([row.state, 'muted', CircleDashed] as const)
              const late = overdue(row, generatedAt)
              return (
                <tr key={row.id}>
                  <th scope="row">
                    <strong>{kindLabel(row.kind)}</strong>
                    <code>{row.id}</code>
                  </th>
                  <td>
                    <code>{row.target}</code>
                  </td>
                  <td>
                    <span className={o.status} data-color={color}>
                      <Icon size={14} />
                      {label}
                    </span>
                  </td>
                  <td data-color={late ? 'red' : ''}>
                    <Time value={row.deadline} />
                    {late && <small>Срок истёк</small>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </Panel>
  )
}

function Summary({ data }: { data: Operations }) {
  const [text, search] = useState('')
  const term = text.toLowerCase().trim()
  const match = (...values: string[]) => values.some((v) => v.toLowerCase().includes(term))
  const orders = data.orders.filter((v) =>
    match(v.id, v.target, v.kind, kindLabel(v.kind), v.state, stateLabel(v.state)),
  )
  const modules = data.modules.filter((v) => match(v.id, v.version, v.state, moduleLabel(v.state)))
  const routes = data.routes.filter((v) =>
    match(v.id, v.harness, harnessName(v.harness), ...v.connections),
  )
  const policies = data.policies.filter((v) => match(v.kind, policyLabel(v.kind), ...v.targets))
  const empty = !orders.length && !modules.length && !routes.length && !policies.length
  return (
    <>
      <div className={o.tools}>
        <label className={s.search}>
          <Search />
          <input
            type="search"
            aria-label="Поиск по офису"
            value={text}
            onChange={(e) => search(e.target.value)}
            placeholder="Поиск по офису"
          />
        </label>
        {term && <button onClick={() => search('')}>Очистить</button>}
        <span>Местное время · {date.resolvedOptions().timeZone}</span>
      </div>
      {empty ? (
        <div className={c.empty}>
          <Boxes />
          <h2>{term ? 'Нет совпадений' : 'Сводка пока пуста'}</h2>
        </div>
      ) : (
        <div className={o.grid}>
          <div className={o.stack}>
            {(!term || orders.length > 0) && <Orders rows={orders} generatedAt={data.generatedAt} />}
            {(!term || routes.length > 0) && (
              <Panel title="Маршрутизация" count={routes.length} icon={Route}>
                {!routes.length && <p className={o.blank}>Нет маршрутов</p>}
                {routes.map((route) => (
                  <div key={route.id} className={o.route}>
                    <div className={o.routeTitle}>
                      <strong>{route.id}</strong>
                      <span data-color={route.fallbackOnLimit ? 'iris' : 'muted'}>
                        {route.fallbackOnLimit ? 'Резерв при лимите' : 'Без перехода при лимите'}
                      </span>
                    </div>
                    <ol aria-label={'Маршрут ' + route.id} className={o.path}>
                      <li>{harnessName(route.harness)}</li>
                      {route.connections.map((id, i) => (
                        <li key={i}>
                          <ArrowRight size={14} />
                          <code>{id}</code>
                        </li>
                      ))}
                      {!route.connections.length && <li>Нет подключений</li>}
                    </ol>
                  </div>
                ))}
              </Panel>
            )}
          </div>
          <div className={o.stack}>
            {(!term || modules.length > 0) && (
              <Panel title="Модули" count={modules.length} icon={Boxes}>
                {!modules.length && <p className={o.blank}>Нет модулей</p>}
                {modules.map((m) => (
                  <div key={m.id} className={o.module}>
                    <strong>{m.id}</strong>
                    <code>{m.version}</code>
                    <span data-color={m.state === 'enabled' ? 'green' : 'muted'}>
                      {moduleLabel(m.state)}
                    </span>
                  </div>
                ))}
              </Panel>
            )}
            {(!term || policies.length > 0) && (
              <Panel title="Политики назначения" count={policies.length} icon={ShieldCheck}>
                {!policies.length && <p className={o.blank}>Нет политик</p>}
                {policies.map((policy, i) => (
                  <div className={o.policy} key={i}>
                    <strong>{policyLabel(policy.kind)}</strong>
                    <div>
                      {policy.targets.length
                        ? policy.targets.map((target, j) => <code key={j}>{target}</code>)
                        : 'Нет целей'}
                    </div>
                  </div>
                ))}
              </Panel>
            )}
          </div>
        </div>
      )}
    </>
  )
}
function moduleLabel(state: string) {
  if (state === 'registered') return 'Зарегистрирован'
  return state === 'enabled' ? 'Включён' : state === 'disabled' ? 'Выключен' : state
}
export function Office({ projectId }: { projectId: string }) {
  const query = useQuery({
    queryKey: ['operations', projectId],
    queryFn: () => api.operationsSummary(projectId),
  })
  const { data, error } = query
  return (
    <main className={c.page}>
      <div className={c.heading}>
        <div>
          <h1>Офис</h1>
          <p>
            {demo ? 'Демо · ' : ''}Только чтение
            {data && !error && (
              <>
                {' '}
                · Проект <code>{data.projectId}</code> · Снимок от <Time value={data.generatedAt} />
              </>
            )}
          </p>
        </div>
        {!error && (
          <button className={s.outline} disabled={query.isFetching} onClick={() => void query.refetch()}>
            <RefreshCw />
            {query.isFetching ? 'Загрузка…' : 'Обновить'}
          </button>
        )}
      </div>
      {error ? (
        <ModuleError error={error} retry={query.refetch} />
      ) : data ? (
        <Summary data={data} key={data.projectId} />
      ) : (
        <Loading />
      )}
    </main>
  )
}
