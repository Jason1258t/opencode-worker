import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Network, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react'
import { api } from './api'
import { formats, harnessName, harnessNames, type Connection } from './library'
import { chainError, limits, routeId, validLimit, type Route, type RouteFields } from './routeSettings'
import { Problem } from './types'
import { ErrorBox, Loading, Modal } from './ui'
import c from './library.module.css'
import s from './style.module.css'

const initial: RouteFields = {
  harness: 'opencode',
  connections: [],
  fallbackOnLimit: false,
  maxCalls: 8,
  timeoutSeconds: 120,
}

function Chain({
  fields,
  library,
  change,
}: {
  fields: RouteFields
  library: Connection[]
  change?: (ids: string[]) => void
}) {
  const ids = fields.connections
  function move(i: number, step: number) {
    const next = ids.slice()
    const [item] = next.splice(i, 1)
    next.splice(i + step, 0, item)
    change?.(next)
  }
  return (
    <ol className={c.chain} aria-label="Приоритет подключений">
      {ids.map((id, i) => {
        const item = library.find((x) => x.id === id)
        return (
          <li key={id}>
            <span>{i + 1}</span>
            <div>
              <strong>{item?.name ?? id}</strong>
              {item ? (
                <>
                  <small>
                    {id} · {item.model} · {formats[item.format]}
                  </small>
                  {!item.enabled && <small data-color="orange">Выключено</small>}
                  {change && (
                    <small>
                      {item.baseUrl} · {item.keyRef}
                    </small>
                  )}
                </>
              ) : (
                <small data-color="red">Нет в библиотеке</small>
              )}
            </div>
            {change && (
              <div className={s.flex}>
                <button
                  type="button"
                  aria-label={'Выше · ' + id}
                  disabled={!i}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp />
                </button>
                <button
                  type="button"
                  aria-label={'Ниже · ' + id}
                  disabled={i === ids.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown />
                </button>
                <button
                  type="button"
                  aria-label={'Убрать · ' + id}
                  onClick={() => change(ids.filter((x) => x !== id))}
                >
                  <X />
                </button>
              </div>
            )}
          </li>
        )
      })}
    </ol>
  )
}

function Summary({ item }: { item: Route }) {
  return (
    <dl className={c.info}>
      <dt>Исполнитель</dt>
      <dd>{harnessName(item.harness)}</dd>
      <dt>Лимиты</dt>
      <dd>
        {item.maxCalls} POST · {item.timeoutSeconds} с
      </dd>
      <dt>Резерв при 429</dt>
      <dd>{item.fallbackOnLimit ? 'Разрешён' : 'Запрещён'}</dd>
    </dl>
  )
}

function RouteEditor({
  base,
  library,
  close,
  done,
}: {
  base?: Route
  library: Connection[]
  close: () => void
  done: (saved: Route) => void
}) {
  const [id, identify] = useState(base?.id ?? '')
  const [revision, setRevision] = useState(base?.revision ?? 0)
  const [fields, set] = useState<RouteFields>(base ?? initial)
  const { harness, connections, fallbackOnLimit, maxCalls, timeoutSeconds } = fields
  const qc = useQueryClient()
  const save = useMutation({ mutationFn: () => api.saveRoute(id, fields, revision), onSuccess: done })
  const conflict =
    save.error instanceof Problem &&
    (save.error.code === 'revision_conflict' || save.error.status === 412 || save.error.status === 409)
  const unknown = save.error instanceof Problem && save.error.code === 'outcome_unknown'
  const reread = useMutation({
    mutationFn: async () => {
      const items = await api.routes()
      qc.setQueryData(['routes'], items)
      return items.find((x) => x.id === id) ?? null
    },
    onSuccess: (current) => {
      if (base && current && conflict) {
        setRevision(current.revision)
        save.reset()
      }
    },
  })
  const busy = save.isPending || reread.isPending
  const validId = routeId.test(id)
  const error = chainError(fields, library)
  const reserveError = chainError({ ...fields, fallbackOnLimit: true }, library)
  const valid =
    validId &&
    !conflict &&
    !!connections.length &&
    !error &&
    validLimit(maxCalls, limits.calls) &&
    validLimit(timeoutSeconds, limits.seconds)
  const cancel = () => {
    if (!busy) close()
  }
  const available = library.filter((x) => !connections.includes(x.id))
  const compatible = (item: Connection) => item.harnesses.includes(harness)
  return (
    <Modal title={base ? 'Изменить маршрут' : 'Новый маршрут'} close={cancel}>
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy && valid) {
            reread.reset()
            save.mutate()
          }
        }}
      >
        <fieldset className={c.editor} disabled={busy || unknown}>
          <div className={c.pair}>
            <label>
              ID маршрута
              <input
                required
                autoComplete="off"
                disabled={!!base}
                maxLength={96}
                placeholder="contractor"
                value={id}
                onChange={(e) => {
                  identify(e.target.value)
                  save.reset()
                  reread.reset()
                }}
              />
            </label>
            <label>
              Исполнитель
              <select value={harness} onChange={(e) => set({ ...fields, harness: e.target.value })}>
                {Object.entries(harnessNames).map(([v, name]) => (
                  <option key={v} value={v}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {id && !validId && (
            <small data-color="red">
              Начните ID с латинской буквы или цифры. Допустимы точка, дефис и подчёркивание.
            </small>
          )}
          <label>
            Добавить в цепочку
            <select
              value=""
              disabled={connections.length >= limits.connections || !available.some(compatible)}
              onChange={(e) => set({ ...fields, connections: [...connections, e.target.value] })}
            >
              <option value="" disabled>
                {connections.length >= limits.connections
                  ? 'Достигнут лимит'
                  : available.some(compatible)
                    ? 'Выберите подключение'
                    : 'Нет доступных вариантов'}
              </option>
              {available.map((x) => (
                <option key={x.id} value={x.id} disabled={!compatible(x)}>
                  {x.name} · {x.id} · {formats[x.format]}
                  {!compatible(x) ? ' · Несовместимо' : !x.enabled ? ' · Выключено' : ''}
                </option>
              ))}
            </select>
          </label>
          <small>
            {!connections.length && !available.some(compatible)
              ? 'Нет совместимых подключений. Выберите другого исполнителя или добавьте подключение в библиотеку.'
              : 'До 16 подключений. При запуске шлюз выбирает первое доступное сверху вниз.'}
          </small>
          {connections.length > 0 && (
            <Chain
              fields={fields}
              library={library}
              change={(ids) =>
                set({ ...fields, connections: ids, fallbackOnLimit: fallbackOnLimit && ids.length >= 2 })
              }
            />
          )}
          <label className={c.check}>
            <input
              type="checkbox"
              checked={fallbackOnLimit}
              disabled={!fallbackOnLimit && !!reserveError}
              onChange={(e) => set({ ...fields, fallbackOnLimit: e.target.checked })}
            />
            Резерв при HTTP 429
          </label>
          <small>
            {!fallbackOnLimit && reserveError && !error
              ? reserveError
              : 'Переход к следующему подключению разрешается только при HTTP 429 на первый запрос без продолжения сессии и результатов инструментов.'}
          </small>
          {error && (
            <p role="alert" data-color="red">
              {error}
            </p>
          )}
          <div className={c.pair}>
            <label>
              Лимит вызовов
              <input
                type="number"
                min={1}
                max={limits.calls}
                required
                value={Number.isNaN(maxCalls) ? '' : maxCalls}
                onChange={(e) => set({ ...fields, maxCalls: e.target.valueAsNumber })}
              />
            </label>
            <label>
              Тайм-аут, с
              <input
                type="number"
                min={1}
                max={limits.seconds}
                required
                value={Number.isNaN(timeoutSeconds) ? '' : timeoutSeconds}
                onChange={(e) => set({ ...fields, timeoutSeconds: e.target.valueAsNumber })}
              />
            </label>
          </div>
          <small>
            На один запуск от 1 до 10 000 POST и от 1 до 86 400 секунд. Повторы и резерв расходуют общий
            лимит.
          </small>
          {fallbackOnLimit && maxCalls === 1 && (
            <small data-color="orange">После первого вызова лимита на резерв не останется.</small>
          )}
        </fieldset>
        {save.error && <ErrorBox error={save.error} />}
        {(conflict || unknown) && (
          <button type="button" className={s.outline} disabled={busy} onClick={() => reread.mutate()}>
            Перечитать маршрут
          </button>
        )}
        {reread.error && <ErrorBox error={reread.error} />}
        {reread.data === null && <p role="alert">Маршрут отсутствует в библиотеке.</p>}
        {reread.data && (
          <div className={s.notice}>
            <p>
              На сервере · v{reread.data.revision} · {reread.data.connections.join(' → ')}
            </p>
            <Summary item={reread.data} />
            {unknown
              ? 'Сверьте запись с исходным запросом.'
              : base
                ? 'Сохранение заменит эту версию вашим черновиком.'
                : 'Этот ID занят. Выберите другой.'}
          </div>
        )}
        <div className={s.end}>
          <button type="button" disabled={busy} onClick={cancel}>
            Отмена
          </button>
          <button className={s.primary} disabled={busy || !valid}>
            {unknown ? 'Повторить с тем же ключом' : 'Сохранить маршрут'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

export function Routes() {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: ['routes'], queryFn: api.routes })
  const library = useQuery({ queryKey: ['connections'], queryFn: api.connections })
  const [editor, edit] = useState<Route | 'new'>()
  const [target, remove] = useState<Route>()
  const [notice, announce] = useState('')
  const [text, search] = useState('')
  function changed(message: string) {
    announce(message)
    search('')
    edit(undefined)
    remove(undefined)
    void query.refetch()
    void qc.invalidateQueries({ queryKey: ['operations'] })
  }
  const deletion = useMutation({
    mutationFn: api.deleteRoute,
    onSuccess: (_, item) => changed('Маршрут удалён · ' + item.id),
  })
  const deleteUnknown = deletion.error instanceof Problem && deletion.error.code === 'outcome_unknown'
  function cancel() {
    if (deletion.isPending) return
    remove(undefined)
    deletion.reset()
  }
  const refresh = () => {
    announce('')
    void query.refetch()
    void library.refetch()
  }
  const error = query.error ?? library.error
  const connections = library.data ?? []
  const routes = query.data ?? []
  const visible = routes.filter((item) =>
    [item.id, harnessName(item.harness), ...item.connections]
      .join(' ')
      .toLowerCase()
      .includes(text.toLowerCase().trim()),
  )
  return (
    <>
      <div className={c.heading}>
        <div>
          <h1>Маршруты</h1>
          <p>Выберите исполнителя и приоритет подключений. Сохранение маршрута не запускает CLI.</p>
        </div>
        <button
          className={s.primary}
          disabled={!!error || !query.data || !connections.length}
          onClick={() => edit('new')}
        >
          <Plus />
          Добавить маршрут
        </button>
      </div>
      <div className={c.filters}>
        <label className={s.search}>
          <Search />
          <input
            type="search"
            aria-label="Поиск маршрутов"
            placeholder="Маршрут, исполнитель или ID подключения"
            value={text}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <button
          aria-label="Обновить маршруты"
          disabled={query.isFetching || library.isFetching}
          onClick={refresh}
        >
          <RefreshCw />
        </button>
      </div>
      {notice && (
        <div role="status" className={c.notice}>
          {notice}
        </div>
      )}
      {error ? (
        <ErrorBox
          error={
            error instanceof Problem && error.status === 404 ? new Error('Модуль недоступен') : error
          }
          retry={refresh}
        />
      ) : query.isPending || library.isPending ? (
        <Loading />
      ) : !visible.length ? (
        <div className={c.empty}>
          <Network />
          <h2>{routes.length ? 'Нет совпадений' : 'Маршрутов пока нет'}</h2>
          {!connections.length && <p>Добавьте подключение в разделе «Библиотека».</p>}
          {routes.length > 0 && (
            <button className={s.outline} onClick={() => search('')}>
              Сбросить поиск
            </button>
          )}
        </div>
      ) : (
        <>
          <p className={c.legend}>
            Цепочка отражает настройки библиотеки. После изменения модели, формата, адреса или ссылки на
            ключ проверьте подключения и пересохраните маршрут.
          </p>
          <div className={c.cards}>
            {visible.map((item) => {
              const issue = chainError(item, connections)
              return (
                <article className={c.card} key={item.id} aria-label={'Маршрут ' + item.id}>
                  <div className={c.head}>
                    <span className={c.icon}>
                      <Network />
                    </span>
                    <div className={c.title}>
                      <h2>{item.id}</h2>
                      <code>Ревизия {item.revision}</code>
                    </div>
                  </div>
                  <Summary item={item} />
                  <Chain fields={item} library={connections} />
                  {issue && <small data-color="orange">{issue}</small>}
                  <div className={c.actions}>
                    <button className={s.outline} onClick={() => edit(item)}>
                      <Pencil />
                      Изменить маршрут
                    </button>
                    <button aria-label={'Удалить маршрут ' + item.id} onClick={() => remove(item)}>
                      <Trash2 />
                      Удалить
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        </>
      )}
      {editor && (
        <RouteEditor
          base={editor === 'new' ? undefined : editor}
          library={connections}
          close={() => edit(undefined)}
          done={(item) => changed('Маршрут сохранён · ' + item.id + ' · v' + item.revision)}
        />
      )}
      {target && (
        <Modal title="Удалить маршрут?" close={cancel}>
          <p>
            {target.id} · v{target.revision}. Подключения останутся в библиотеке.
          </p>
          {deletion.error && (
            <>
              <ErrorBox error={deletion.error} />
              <button
                onClick={() => {
                  cancel()
                  refresh()
                }}
              >
                Перечитать маршруты
              </button>
            </>
          )}
          <div className={s.end}>
            <button disabled={deletion.isPending} onClick={cancel}>
              Отмена
            </button>
            <button
              className={s.danger}
              disabled={deletion.isPending || (!!deletion.error && !deleteUnknown)}
              onClick={() => deletion.mutate(target)}
            >
              {deleteUnknown ? 'Повторить с тем же ключом' : 'Подтвердить удаление'}
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}
