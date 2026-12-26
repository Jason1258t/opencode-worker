import { Routes } from './Routes'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowRightLeft,
  Check,
  CircleAlert,
  CircleCheck,
  FlaskConical,
  KeyRound,
  Link2,
  Network,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Unplug,
} from 'lucide-react'
import { api } from './api'
import { demo, Problem } from './types'
import {
  formats,
  compatibility,
  harnessName,
  harnessNames,
  reference,
  validAddress,
  type Settings,
  type Connection,
} from './library'
import { ErrorBox, Loading, Modal, Select } from './ui'
import s from './style.module.css'
import c from './library.module.css'

export function ModuleError({ error, retry }: { error: Error; retry: () => void }) {
  const unavailable =
    error instanceof Problem &&
    ([404, 503].includes(error.status ?? 0) || ['not_found', 'unavailable'].includes(error.code))
  return unavailable ? (
    <section className={c.empty} role="alert">
      <Unplug />
      <h2>Модуль недоступен</h2>
      <p>Проверьте настройку модуля на Backend и повторите запрос.</p>
      <button className={s.outline} onClick={retry}>
        <RefreshCw />
        Обновить
      </button>
    </section>
  ) : (
    <ErrorBox error={error} retry={retry} />
  )
}
export function HarnessSelect({
  value,
  change,
  options,
}: {
  value: string
  change: (v: string) => void
  options: string[]
}) {
  return (
    <Select
      value={value}
      label="Фильтр по harness"
      content={
        <>
          <Network />
          {value ? harnessName(value) : 'Все harness'}
        </>
      }
      onChange={change}
    >
      <option value="">Все harness</option>
      {options.map((id) => (
        <option key={id} value={id}>
          {harnessName(id)}
        </option>
      ))}
    </Select>
  )
}
const empty: Settings = {
  name: '',
  format: 'openai-chat',
  baseUrl: '',
  model: '',
  keyRef: '',
  revision: 0,
  enabled: false,
}
function Editor({
  base,
  close,
  done,
}: {
  base?: Connection
  close: () => void
  done: (v: Connection) => void
}) {
  const [id, identify] = useState(base?.id ?? '')
  const [config, update] = useState<Settings>(base ?? empty)
  const [invalidRef, warn] = useState(false)
  const qc = useQueryClient()
  const save = useMutation({ mutationFn: () => api.saveConnection(id, config), onSuccess: done })
  const conflict =
    save.error instanceof Problem &&
    (['revision_conflict', 'state_conflict'].includes(save.error.code) ||
      save.error.status === 412 ||
      save.error.status === 409)
  const reread = useMutation({
    mutationFn: async () => {
      const items = await api.connections()
      qc.setQueryData(['connections'], items)
      return items.find((item) => item.id === id) ?? null
    },
    onSuccess: (current) => {
      if (base && current) {
        update({ ...config, revision: current.revision })
        save.reset()
      }
    },
  })
  const badUrl = !!config.baseUrl && !validAddress(config.baseUrl, config.format)
  const validId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)
  const valid =
    validId &&
    config.name.trim() &&
    config.model.trim() &&
    validAddress(config.baseUrl, config.format) &&
    reference.test(config.keyRef) &&
    !invalidRef &&
    !conflict
  const busy = save.isPending || reread.isPending
  const field = (k: 'name' | 'baseUrl' | 'model', placeholder: string) => (
    <input
      required
      value={config[k]}
      placeholder={placeholder}
      autoComplete="off"
      spellCheck={false}
      onChange={(e) => update({ ...config, [k]: e.target.value })}
    />
  )
  const cancel = () => {
    if (!busy) close()
  }
  return (
    <Modal title={base ? 'Изменить подключение' : 'Новое подключение'} close={cancel}>
      <form
        className={s.form}
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy && valid) save.mutate()
        }}
      >
        <fieldset className={c.editor} disabled={busy}>
          <div className={c.pair}>
            <label>Название{field('name', 'Основной шлюз')}</label>
            <label>
              Идентификатор
              <input
                required
                maxLength={128}
                value={id}
                disabled={!!base}
                placeholder="main-api"
                onChange={(e) => {
                  identify(e.target.value)
                  save.reset()
                  reread.reset()
                }}
              />
            </label>
          </div>
          {id && !validId && (
            <small data-color="red">
              Начните ID с латинской буквы или цифры. Допустимы точка, дефис и подчёркивание.
            </small>
          )}
          <label>
            Формат API
            <select
              value={config.format}
              onChange={(e) => update({ ...config, format: e.target.value as Settings['format'] })}
            >
              {Object.entries(formats).map(([v, name]) => (
                <option value={v} key={v}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <small>
            {base && base.format === config.format
              ? 'Совместимые harness · ' + (base.harnesses.map(harnessName).join(', ') || 'нет')
              : 'Ориентировочно · ' +
                compatibility[config.format].map(harnessName).join(', ') +
                '. После сохранения сверим с сервером.'}
          </small>
          <label>
            Адрес API
            {field(
              'baseUrl',
              config.format === 'anthropic-messages'
                ? 'https://gateway.example'
                : 'https://gateway.example/v1',
            )}
          </label>
          <small data-color={badUrl ? 'red' : ''}>
            {config.format === 'anthropic-messages'
              ? 'Для Anthropic укажите базу без /v1.'
              : 'Для OpenAI добавьте /v1 в конце.'}{' '}
            HTTPS без учётных данных и параметров. HTTP только для loopback.
          </small>
          <label>Модель{field('model', 'provider/model-id')}</label>
          <label>
            Ссылка на ключ
            <input
              required
              value={config.keyRef}
              placeholder="env:MODEL_API_KEY"
              spellCheck={false}
              autoComplete="off"
              aria-invalid={invalidRef}
              onChange={(e) => {
                const v = e.target.value
                const allowed = 'env:'.startsWith(v) || reference.test(v)
                warn(!allowed)
                update({ ...config, keyRef: allowed ? v : '' })
              }}
            />
          </label>
          <small data-color={invalidRef ? 'red' : ''}>
            {invalidRef ? 'Недопустимая ссылка. ' : ''}Только env:NAME. На машине задайте ключ в{' '}
            <code>{reference.test(config.keyRef) ? config.keyRef.slice(4) : 'NAME'}</code>, адрес API в{' '}
            <code>{reference.test(config.keyRef) ? config.keyRef.slice(4) : 'NAME'}_BASE_URL</code>. Не
            вставляйте сам ключ.
          </small>
          <label className={c.check}>
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={(e) => update({ ...config, enabled: e.target.checked })}
            />
            Включить подключение
          </label>
        </fieldset>
        {save.error && <ErrorBox error={save.error} />}
        {conflict && (
          <button type="button" className={s.outline} disabled={busy} onClick={() => reread.mutate()}>
            Перечитать настройки
          </button>
        )}
        {reread.error && <ErrorBox error={reread.error} />}
        {reread.data === null && (
          <div role="alert">Подключение удалено. Создайте новое с другим ID.</div>
        )}
        {reread.data && (
          <div className={s.notice}>
            {base
              ? 'Сравните с серверной версией. Сохранение заменит её вашим черновиком.'
              : 'Этот ID занят. Выберите другой.'}
            <p>
              {reread.data.name} · v{reread.data.revision} ·{' '}
              {reread.data.enabled ? 'Включено' : 'Выключено'}
            </p>
            <code>
              {formats[reread.data.format]} · {reread.data.model} · {reread.data.baseUrl} ·{' '}
              {reread.data.keyRef}
            </code>
          </div>
        )}
        <div className={s.end}>
          <button type="button" disabled={busy} onClick={cancel}>
            Отмена
          </button>
          <button disabled={busy || !valid} className={s.primary}>
            {save.isPending ? 'Сохранение…' : 'Сохранить'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function Tile({
  item,
  edit,
  remove,
  done,
}: {
  item: Connection
  edit: () => void
  remove: () => void
  done: (v: Connection) => void
}) {
  const test = useMutation({ mutationFn: () => api.probe(item) })
  const toggle = useMutation({
    mutationFn: () => api.saveConnection(item.id, { ...item, enabled: !item.enabled }),
    onSuccess: done,
  })
  const busy = test.isPending || toggle.isPending
  const result = test.data
  return (
    <article className={c.card} aria-label={item.name}>
      <div className={c.head}>
        <span className={c.icon} data-format={item.format}>
          <ArrowRightLeft />
        </span>
        <div className={c.title}>
          <h2>{item.name}</h2>
          <code>
            {item.id} · v{item.revision}
          </code>
        </div>
        <button
          role="switch"
          aria-label={'Подключение ' + item.name}
          aria-checked={item.enabled}
          className={c.toggle}
          disabled={busy}
          onClick={() => toggle.mutate()}
          title={item.enabled ? 'Выключить' : 'Включить'}
        >
          <span>{item.enabled ? 'Включено' : 'Выключено'}</span>
          <i />
        </button>
      </div>
      <dl className={c.info}>
        <dt>Модель</dt>
        <dd>
          <code>{item.model}</code>
        </dd>
        <dt>Формат</dt>
        <dd>{formats[item.format]}</dd>
        <dt>
          <Link2 size={14} /> API
        </dt>
        <dd>{item.baseUrl}</dd>
        <dt>
          <KeyRound size={14} /> Ключ
        </dt>
        <dd>
          <code>{item.keyRef}</code>
        </dd>
      </dl>
      <div className={c.support}>
        <h3>Совместимые harness</h3>
        <div>
          {item.harnesses.map((h) => (
            <span key={h}>
              <Check size={13} />
              {harnessName(h)}
            </span>
          ))}
          {!item.harnesses.length && <small>Нет совместимых harness</small>}
        </div>
      </div>
      {(toggle.error || test.error) && <ErrorBox error={(toggle.error ?? test.error)!} />}
      {result && (
        <div className={c.result} role="status" data-color={result.ok ? 'green' : 'red'}>
          {result.ok ? <CircleCheck /> : <CircleAlert />}
          <div>
            <b>
              {result.ok ? 'Проверка пройдена' : 'Проверка не пройдена'} · {result.latencyMs} мс
            </b>
            <p>{result.detail}</p>
          </div>
        </div>
      )}
      <div className={c.actions}>
        <button disabled={busy} className={s.outline} onClick={() => test.mutate()}>
          <FlaskConical />
          {test.isPending ? 'Проверка…' : 'Проверить каталог'}
        </button>
        <button disabled={busy} onClick={edit}>
          <Pencil />
          Изменить
        </button>
        <button disabled={busy} aria-label={'Удалить ' + item.name} title="Удалить" onClick={remove}>
          <Trash2 />
        </button>
      </div>
    </article>
  )
}

function Library() {
  const qc = useQueryClient()
  const query = useQuery({ queryKey: ['connections'], queryFn: api.connections })
  const [editor, setEditor] = useState<Connection | 'new'>()
  const [target, remove] = useState<Connection>()
  const [text, search] = useState('')
  const [harness, filter] = useState('')
  const [state, choose] = useState('')
  const [notice, announce] = useState('')
  const rows = query.data ?? []
  const visible = rows.filter(
    (x) =>
      (!harness || x.harnesses.includes(harness)) &&
      (!state || x.enabled === (state === 'enabled')) &&
      [x.id, x.name, x.model, x.baseUrl, formats[x.format]]
        .join(' ')
        .toLowerCase()
        .includes(text.toLowerCase().trim()),
  )
  const options = Array.from(
    new Set([...Object.keys(harnessNames), ...rows.flatMap((x) => x.harnesses)]),
  )
  function reset() {
    search('')
    filter('')
    choose('')
  }
  function done(saved: Connection) {
    qc.setQueryData<Connection[]>(['connections'], (prev) =>
      prev?.some((x) => x.id === saved.id)
        ? prev.map((x) => (x.id === saved.id ? saved : x))
        : [saved, ...(prev ?? [])],
    )
    announce(saved.name + ' · ' + (saved.enabled ? 'Включено' : 'Выключено') + ' · v' + saved.revision)
    void query.refetch()
  }
  const deletion = useMutation({
    mutationFn: api.deleteConnection,
    onSuccess: (_, removed) => {
      remove(undefined)
      announce('Удалено · ' + removed.name)
      qc.setQueryData<Connection[]>(['connections'], (prev) => prev?.filter((x) => x.id !== removed.id))
      void query.refetch()
    },
  })
  const close = () => {
    if (!deletion.isPending) {
      remove(undefined)
      deletion.reset()
    }
  }
  return (
    <>
      <div className={c.heading}>
        <div>
          <h1>Подключения</h1>
          <p>
            {demo
              ? 'Демо. Проверка каталога моделей имитируется локально.'
              : 'Проверяем только каталог моделей на сервере, без генерации ответа.'}
          </p>
        </div>
        <button
          disabled={!query.data || !!query.error}
          className={s.primary}
          onClick={() => setEditor('new')}
        >
          <Plus />
          Добавить подключение
        </button>
      </div>
      <div className={c.filters}>
        <label className={s.search}>
          <Search />
          <input
            type="search"
            aria-label="Поиск подключений"
            value={text}
            placeholder="Название, модель или адрес"
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <HarnessSelect value={harness} change={filter} options={options} />
        <Select
          value={state}
          label="Состояние подключения"
          onChange={choose}
          content={
            state === 'enabled' ? 'Включённые' : state === 'disabled' ? 'Выключенные' : 'Все состояния'
          }
        >
          <option value="">Все состояния</option>
          <option value="enabled">Включённые</option>
          <option value="disabled">Выключенные</option>
        </Select>
        <button
          aria-label="Обновить подключения"
          disabled={query.isFetching}
          onClick={() => {
            announce('')
            void query.refetch()
          }}
        >
          <RefreshCw />
        </button>
      </div>
      {notice && (
        <div role="status" className={c.notice}>
          {notice}
        </div>
      )}
      {query.error ? (
        <ModuleError error={query.error} retry={query.refetch} />
      ) : query.isPending ? (
        <Loading />
      ) : visible.length ? (
        <div className={c.cards}>
          {visible.map((item) => (
            <Tile
              key={item.id + '/' + item.revision}
              item={item}
              edit={() => setEditor(item)}
              remove={() => remove(item)}
              done={done}
            />
          ))}
        </div>
      ) : (
        <div className={c.empty}>
          <Network />
          <h2>{rows.length ? 'Нет совпадений' : 'Подключений пока нет'}</h2>
          {rows.length > 0 && (
            <button className={s.outline} onClick={reset}>
              Сбросить фильтры
            </button>
          )}
        </div>
      )}
      {editor && (
        <Editor
          base={editor === 'new' ? undefined : editor}
          close={() => setEditor(undefined)}
          done={(saved) => {
            reset()
            setEditor(undefined)
            done(saved)
          }}
        />
      )}
      {target && (
        <Modal title="Удалить подключение?" close={close}>
          <p>
            {target.name} · {target.model} · v{target.revision}
          </p>
          {deletion.error && <ErrorBox error={deletion.error} />}
          <div className={s.end}>
            <button disabled={deletion.isPending} onClick={close}>
              Отмена
            </button>
            <button
              disabled={deletion.isPending}
              className={s.danger}
              onClick={() => deletion.mutate(target)}
            >
              Подтвердить удаление
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}

export function Connections() {
  const [routes, showRoutes] = useState(false)
  return (
    <main className={c.page}>
      <div role="group" aria-label="Настройки подключений" className={c.sections}>
        <button aria-pressed={!routes} onClick={() => showRoutes(false)}>
          <Link2 />
          Библиотека
        </button>
        <button aria-pressed={routes} onClick={() => showRoutes(true)}>
          <Network />
          Маршруты
        </button>
      </div>
      {routes ? <Routes /> : <Library />}
    </main>
  )
}
