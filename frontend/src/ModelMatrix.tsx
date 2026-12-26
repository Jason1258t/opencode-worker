import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, FlaskConical, Minus, RefreshCw, Search, Table2 } from 'lucide-react'
import { api } from './api'
import { harnessName, harnessNames, type Connection } from './library'
import { HarnessSelect, ModuleError, useCatalogProbe } from './libraryUi'
import { catalogStates, type ModelEntry } from './matrix'
import { demo, Problem } from './types'
import { ErrorBox, Loading, Select } from './ui'
import s from './style.module.css'
import c from './library.module.css'

function Probe({ item, detail }: { item?: Connection; detail: string }) {
  const test = useCatalogProbe(item)
  if (!item) return <small>Для проверки обновите данные подключения.</small>
  return (
    <>
      <button disabled={test.busy} className={s.outline} onClick={() => test.mutate()}>
        <FlaskConical />
        {test.busy ? 'Проверка…' : 'Проверить каталог'}
      </button>
      {test.error && (
        <ErrorBox
          error={
            test.error instanceof Problem && test.error.code === 'revision_conflict'
              ? new Error('Подключение изменилось. Обновите матрицу.')
              : test.error
          }
        />
      )}
      {test.data && (
        <small role="status">
          {test.data.ok ? 'Проверка пройдена' : 'Проверка не пройдена'} · {test.data.latencyMs} мс
          {!test.data.ok && detail !== test.data.detail && ' · ' + test.data.detail}
        </small>
      )}
    </>
  )
}

const when = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'medium' })

function Catalog({ row }: { row: ModelEntry }) {
  const [label, color] = catalogStates[row.status]
  return (
    <>
      <strong data-color={color}>{label}</strong>
      {row.observedAt ? (
        <time dateTime={row.observedAt} title={row.observedAt}>
          {when.format(new Date(row.observedAt))}
        </time>
      ) : (
        <small>Нет времени проверки</small>
      )}
      {row.detail && <p>{row.detail}</p>}
    </>
  )
}

export function ModelMatrix() {
  const matrix = useQuery({ queryKey: ['model-matrix'], queryFn: api.getModelMatrix, gcTime: 0 })
  const library = useQuery({ queryKey: ['connections'], queryFn: api.connections })
  const [text, search] = useState('')
  const [cli, choose] = useState('')
  const [status, filter] = useState('')
  const rows = matrix.data ?? []
  const columns = Array.from(
    new Set([...Object.keys(harnessNames), ...rows.flatMap((row) => row.harnesses)]),
  )
  const visible = rows.filter(
    (row) =>
      (!cli || row.harnesses.includes(cli)) &&
      (!status || row.status === status) &&
      [row.connectionId, row.model].some((value) =>
        value.toLowerCase().includes(text.trim().toLowerCase()),
      ),
  )
  function refresh() {
    void matrix.refetch()
    void library.refetch()
  }
  return (
    <>
      <div className={c.heading}>
        <div>
          <h1>Матрица моделей</h1>
          <p>
            {demo && 'Демо. '}Наличие модели в каталоге не подтверждает генерацию или доступную квоту.
          </p>
        </div>
        <button
          className={s.outline}
          disabled={matrix.isFetching || library.isFetching}
          onClick={refresh}
        >
          <RefreshCw />
          Обновить матрицу
        </button>
      </div>
      <div className={c.filters}>
        <label className={s.search}>
          <Search />
          <input
            type="search"
            aria-label="Поиск моделей"
            placeholder="Модель или ID подключения"
            value={text}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <HarnessSelect value={cli} change={choose} options={columns} />
        <Select
          label="Состояние каталога"
          value={status}
          onChange={filter}
          content={status ? catalogStates[status as ModelEntry['status']][0] : 'Все состояния'}
        >
          <option value="">Все состояния</option>
          {Object.entries(catalogStates).map(([v, [label]]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </Select>
      </div>
      {matrix.error ? (
        <ModuleError error={matrix.error} retry={refresh} />
      ) : matrix.isPending ? (
        <Loading />
      ) : !visible.length ? (
        <div className={c.empty}>
          <Table2 />
          <h2>{rows.length ? 'Нет совпадений' : 'Моделей пока нет'}</h2>
          {rows.length ? (
            <button
              className={s.outline}
              onClick={() => {
                search('')
                choose('')
                filter('')
              }}
            >
              Сбросить фильтры
            </button>
          ) : (
            <p>Добавьте подключение в библиотеке.</p>
          )}
        </div>
      ) : (
        <>
          <p className={c.legend}>
            Время местное. Обновление читает сохранённые данные. Проверка запрашивает каталог без
            генерации.
          </p>
          {library.error && <ErrorBox error={library.error} retry={library.refetch} />}
          <div className={c.matrix}>
            <table aria-label="Матрица моделей">
              <thead>
                <tr>
                  <th scope="col">Модель и подключение</th>
                  {columns.map((h) => (
                    <th key={h} scope="col">
                      {harnessName(h)}
                    </th>
                  ))}
                  <th scope="col">Каталог и время проверки</th>
                  <th scope="col">Проверка</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => {
                  const item = library.error
                    ? undefined
                    : library.data?.find((x) => x.id === row.connectionId && x.model === row.model)
                  return (
                    <tr key={JSON.stringify([row.connectionId, row.model])}>
                      <th scope="row">
                        {row.model}
                        <code>{row.connectionId}</code>
                        <small>{row.enabled ? 'Подключение включено' : 'Подключение выключено'}</small>
                      </th>
                      {columns.map((h) => {
                        const supported = row.harnesses.includes(h)
                        const Icon = supported ? Check : Minus
                        return (
                          <td key={h} className={c.compatible}>
                            <span>{harnessName(h)}</span>
                            <Icon
                              role="img"
                              aria-label={supported ? 'Совместимо' : 'Несовместимо'}
                              data-color={supported ? 'green' : 'muted'}
                            />
                          </td>
                        )
                      })}
                      <td className={c.catalog}>
                        <Catalog row={row} />
                      </td>
                      <td className={c.probe}>
                        {library.isPending ? (
                          <Loading />
                        ) : (
                          <Probe key={item?.revision} item={item} detail={row.detail} />
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  )
}
