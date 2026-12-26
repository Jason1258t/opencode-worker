import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Activity,
  ChartNoAxesColumn,
  CheckCheck,
  Layers3,
  RefreshCw,
  Search,
  TriangleAlert,
} from 'lucide-react'
import { api } from './api'
import { demo } from './types'
import { harnessName, summarize } from './library'
import { Loading, Select } from './ui'
import { HarnessSelect, ModuleError } from './Connections'
import s from './style.module.css'
import c from './library.module.css'

const originName = (key: string) =>
  new Map([
    ['live', 'Рабочие запросы'],
    ['benchmark', 'Бенчмарки'],
    ['replay', 'Воспроизведение'],
  ]).get(key) ?? key
const number = (n: number | null) => (n == null ? '—' : n.toLocaleString('ru-RU'))
export function Analytics() {
  const query = useQuery({ queryKey: ['analytics'], queryFn: api.analytics })
  const [source, pick] = useState('live')
  const [harness, select] = useState('')
  const [text, search] = useState('')
  const rows = query.data?.items ?? []
  const incomplete = query.data?.incomplete
  const sources = Array.from(new Set(rows.map((r) => r.origin)))
  const origin = sources.includes(source) ? source : sources[0]
  const sample = rows.filter((r) => r.origin === origin)
  const visible = sample.filter(
    (r) =>
      (!harness || harness === r.harness) && r.model.toLowerCase().includes(text.toLowerCase().trim()),
  )
  const total = summarize(visible)
  const checked = total.passed + total.failed
  return (
    <main className={c.page}>
      <div className={c.heading}>
        <div>
          <h1>Аналитика</h1>
          <p>
            {demo
              ? 'Демо. Все показатели синтетические.'
              : 'Наблюдения по моделям и harness. Каждый источник учитывается отдельно.'}
          </p>
        </div>
        <button className={s.outline} disabled={query.isFetching} onClick={() => void query.refetch()}>
          <RefreshCw />
          Обновить
        </button>
      </div>
      {!query.error && incomplete && (
        <div className={c.result} role="status">
          <TriangleAlert data-color="orange" aria-hidden="true" />
          <div>
            <strong>Данные могут быть неполными</strong>
            <p>
              Часть наблюдений могла не попасть в сводку. Показаны только сохранённые данные. Проверьте
              очередь аналитики и последний экспорт.
            </p>
          </div>
        </div>
      )}
      {query.error ? (
        <ModuleError error={query.error} retry={query.refetch} />
      ) : query.isPending ? (
        <Loading />
      ) : !rows.length ? (
        <div className={c.empty}>
          <ChartNoAxesColumn />
          <h2>{incomplete ? 'Нет сохранённых наблюдений' : 'Пока нет наблюдений'}</h2>
          {!incomplete && <p>Данные появятся после работы исполнителей.</p>}
        </div>
      ) : (
        <>
          <div className={c.filters}>
            <label className={s.search}>
              <Search />
              <input
                type="search"
                aria-label="Поиск модели"
                value={text}
                placeholder="Поиск модели"
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <Select
              label="Источник"
              value={origin}
              onChange={(v) => {
                pick(v)
                select('')
                search('')
              }}
              content={
                <>
                  <Layers3 />
                  {originName(origin)}
                </>
              }
            >
              {sources.map((x) => (
                <option key={x} value={x}>
                  {originName(x)}
                </option>
              ))}
            </Select>
            <HarnessSelect
              value={harness}
              change={select}
              options={Array.from(new Set(sample.map((r) => r.harness)))}
            />
          </div>
          {!visible.length ? (
            <div className={c.empty}>
              <h2>Нет совпадений</h2>
              <button
                className={s.outline}
                onClick={() => {
                  search('')
                  select('')
                }}
              >
                Сбросить фильтры
              </button>
            </div>
          ) : (
            <>
              <section className={c.stats} aria-label="Сводка">
                {[
                  ['Логические запросы', number(total.requests), Layers3, 'iris'],
                  ['Физические вызовы', number(total.calls), Activity, 'blue'],
                  ['Ошибки', number(total.errors), TriangleAlert, 'orange'],
                  [
                    'Успешные проверки',
                    checked ? number(total.passed) + ' / ' + number(checked) : '—',
                    CheckCheck,
                    'green',
                  ],
                ].map(([label, value, Icon, color]) => (
                  <div key={String(label)}>
                    <span>
                      <Icon data-color={String(color)} />
                      {String(label)}
                    </span>
                    <strong>{String(value)}</strong>
                  </div>
                ))}
              </section>
              <div className={c.breakdown}>
                <div className={c.tableHead}>
                  <h2>Модели и исполнение</h2>
                  <span>{originName(origin)}</span>
                </div>
                <table aria-label="Статистика моделей">
                  <thead>
                    <tr>
                      {[
                        'Модель',
                        'Harness',
                        'Запросы',
                        'Вызовы',
                        'Ошибки',
                        'TTFT p95',
                        'Токены выхода',
                        'Пройдено',
                        'Провалено',
                      ].map((h) => (
                        <th key={h} scope="col">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((row, i) => (
                      <tr key={i}>
                        <th scope="row">{row.model}</th>
                        <td data-label="Harness">{harnessName(row.harness)}</td>
                        <td data-label="Запросы">{number(row.requests)}</td>
                        <td data-label="Вызовы">{number(row.calls)}</td>
                        <td data-label="Ошибки" data-color={row.errors ? 'orange' : ''}>
                          {number(row.errors)}
                        </td>
                        <td data-label="TTFT p95">
                          {row.ttftP95Ms == null || row.requests < 20
                            ? '—'
                            : number(row.ttftP95Ms) + ' мс'}
                        </td>
                        <td data-label="Токены выхода">{number(row.outputTokens)}</td>
                        <td data-label="Пройдено" data-color="green">
                          {number(row.passed)}
                        </td>
                        <td data-label="Провалено">{number(row.failed)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className={c.foot}>
                  Токены выхода · {number(total.outputTokens)}
                  {total.outputTokens == null && ' (есть пропуски)'}
                </div>
              </div>
              <div className={c.legend}>
                <p>
                  TTFT p95 — время до первого токена у 95% запросов. При выборке менее 20 запросов
                  показатель скрыт.
                </p>
                <p>
                  Прочерк означает нехватку данных. Ошибки вызовов и результаты проверок учитываются
                  отдельно.
                </p>
              </div>
            </>
          )}
        </>
      )}
    </main>
  )
}
