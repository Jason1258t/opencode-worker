import { lazy, memo, Suspense, useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowDown,
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  FileCode2,
  FilePenLine,
  FilePlus2,
  Maximize2,
  Minimize2,
  Search,
  Terminal,
  X,
} from 'lucide-react'
import { api } from './api'
import { merge, normalize, tokens, useStream } from './stream'
import { active, clock, Connection, ErrorBox, Loading, phases, Spirit } from './ui'
import type { Attempt, Line, S } from './types'
import s from './style.module.css'
const Dots = lazy(() => import('./Dots'))
const Row = memo(function Row({ line: l, w, name }: { line: Line; w: string; name: string }) {
  const time = <time title={l.at + ' · ' + l.eventId + ' · v' + l.revision}>{clock(l.at)}</time>
  const [head, ...rest] = l.text.split('\n'),
    [verb, path] = head.split('  ', 2)
  const tool = l.kind === 'tool',
    agent = l.kind === 'message',
    failed = l.phase === 'failed' || l.kind === 'error'
  const Icon =
    verb === 'Чтение'
      ? FileCode2
      : verb === 'Изменение'
        ? FilePenLine
        : verb === 'Создание'
          ? FilePlus2
          : Terminal
  return (
    <li data-event={l.eventId} data-revision={l.revision} className={s.event} data-kind={l.kind}>
      <span className={s.marker}>
        {agent ? (
          <Spirit id={w} size={24} />
        ) : (
          <i data-color={failed ? 'red' : l.phase === 'streaming' ? 'orange' : 'muted'} />
        )}
      </span>
      {tool ? (
        <details className={s.tool}>
          <summary>
            <ChevronRight size={14} />
            <Icon size={16} />
            <span className={s.command}>
              {path ? (
                <>
                  {verb} <code>{path}</code>
                </>
              ) : (
                <code>{head}</code>
              )}
            </span>
            {failed ? (
              <X aria-label="Ошибка" data-color="red" />
            ) : l.phase === 'complete' ? (
              <Check size={16} aria-label="Выполнено" data-color="green" />
            ) : (
              <i className={s.dot} aria-label="Выполняется" data-color="orange" />
            )}
            {time}
          </summary>
          <pre>
            {rest.length
              ? rest.map((row, i) => (
                  <div
                    key={i}
                    data-color={row.startsWith('+') ? 'green' : row.startsWith('-') ? 'red' : ''}
                  >
                    {row}
                  </div>
                ))
              : l.text}
          </pre>
        </details>
      ) : (
        <div className={s.say} data-color={failed ? 'red' : ''}>
          <div className={s.flex}>
            <strong>
              {agent ? l.agent || name : failed ? 'Ошибка' : l.kind === 'usage' ? 'Расход' : 'Событие'}
            </strong>
            {l.phase === 'streaming' && <small>Печатает…</small>}
            {time}
          </div>
          <div>{l.text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}</div>
        </div>
      )}
    </li>
  )
})
export function Session({
  a,
  id,
  name,
  online,
}: {
  a: Attempt
  id: string
  name: string
  online?: boolean
}) {
  const query = useQuery({
    queryKey: ['session', a.workerId, a.attemptId, id, a.status],
    queryFn: async () => {
      const data = await api.session(a.workerId, id)
      if (data.attemptId !== a.attemptId || data.sessionId !== id)
        throw new Error('Сессия другой попытки')
      return normalize(data)
    },
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  if (query.error) return <ErrorBox error={query.error} retry={query.refetch} />
  if (!query.data) return <Loading />
  return (
    <Transcript
      a={a}
      snapshot={query.data}
      online={online}
      name={name}
      reload={async () => {
        const r = await query.refetch()
        return r.isSuccess ? r.data : undefined
      }}
    />
  )
}
function Transcript({
  a,
  snapshot,
  name,
  online,
  reload,
}: {
  a: Attempt
  snapshot: S['Session']
  name: string
  online?: boolean
  reload: () => Promise<S['Session'] | undefined>
}) {
  const current = useRef(snapshot)
  const initialCursor = useRef(snapshot.cursor)
  const [session, show] = useState(snapshot)
  const [restored, mark] = useState(false)
  const [redacted, clear] = useState(false)
  const [following, follow] = useState(true)
  const [full, expand] = useState(false)
  const [search, find] = useState<string | null>(null)
  const list = useRef<HTMLOListElement>(null)
  const anchor = useRef<{ id: string; top: number } | null>(null)
  const live = active(a.status)
  const link = useStream(
    { workerId: a.workerId, sessionId: session.sessionId },
    live ? initialCursor.current : undefined,
    (f) => {
      if (f.type !== 'session.line') return
      current.current = merge(current.current, f.line)
      show(current.current)
    },
    async () => {
      const fresh = await reload()
      if (fresh) {
        clear(false)
        current.current = fresh
        show(fresh)
        mark(true)
      }
      return fresh?.cursor
    },
  )
  const lines = search
    ? session.lines.filter((x) => x.text.toLowerCase().includes(search.toLowerCase()))
    : session.lines
  const last = session.lines.at(-1),
    model = session.lines.findLast((l) => l.model)?.model
  const playing = live && link.status === 'На связи' && online !== false
  const label = !live
    ? phases[a.status]
    : online === false
      ? 'Канал событий недоступен'
      : !playing
        ? 'Нет свежих данных'
        : last?.phase === 'streaming'
          ? last.kind === 'tool'
            ? 'Выполняет команду'
            : 'Формирует ответ'
          : phases[a.status]
  useLayoutEffect(() => {
    const el = list.current
    if (!el || !following || search) return
    const resize = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight
    })
    resize.observe(el)
    return () => resize.disconnect()
  }, [following, search, link.status])
  function scroll() {
    const el = list.current!
    const end = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    follow(end)
    if (end) {
      anchor.current = null
      return
    }
    const first = Array.from(el.children).find(
      (row) => row.getBoundingClientRect().bottom > el.getBoundingClientRect().top,
    ) as HTMLElement | undefined
    if (first?.dataset.event)
      anchor.current = { id: first.dataset.event, top: first.offsetTop - el.scrollTop }
  }
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    if (following && !search) el.scrollTop = el.scrollHeight
    else if (anchor.current) {
      const item = Array.from(el.children).find(
        (row) => (row as HTMLElement).dataset.event === anchor.current!.id,
      ) as HTMLElement | undefined
      if (item) el.scrollTop = item.offsetTop - anchor.current.top
    }
  }, [session, following, search, full])
  useLayoutEffect(() => {
    if (link.status === 'Нет доступа') clear(true)
  }, [link.status])
  if (redacted || link.status === 'Нет доступа')
    return <ErrorBox error={new Error('Нет доступа к транскрипту')} retry={link.retry} />
  return (
    <section
      className={s.session}
      data-full={full}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          if (search !== null) find(null)
          else expand(false)
        }
      }}
    >
      <div className={s.toolbar}>
        {live ? <Connection link={link} label="Трансляция" /> : <span>Архив сессии</span>}
        {model && <span className={s.model}>{model}</span>}
        <span className={s.spacer} />
        <button aria-label="Поиск по сессии" onClick={() => find(search === null ? '' : null)}>
          <Search />
        </button>
        <button aria-label={full ? 'Свернуть' : 'Развернуть'} onClick={() => expand(!full)}>
          {full ? <Minimize2 /> : <Maximize2 />}
        </button>
      </div>
      {search !== null && (
        <div className={s.flex}>
          <input
            autoFocus
            aria-label="Поиск событий"
            value={search}
            onChange={(e) => find(e.target.value)}
          />
          <button onClick={() => find(null)} aria-label="Закрыть поиск">
            <X />
          </button>
        </div>
      )}
      {(session.truncated || restored) && (
        <small role="status">
          {restored && 'Поток восстановлен. '}
          {session.truncated && 'Начало журнала усечено.'}
        </small>
      )}
      <ol
        tabIndex={0}
        aria-label="Транскрипт"
        ref={list}
        className={s.log}
        onScroll={scroll}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
          if (e.key !== 'Home' && e.key !== 'End') return
          // Stop following before another layout or stream update can reset the viewport.
          e.preventDefault()
          e.currentTarget.scrollTop = e.key === 'Home' ? 0 : e.currentTarget.scrollHeight
          scroll()
        }}
      >
        {lines.map((l) => (
          <Row key={l.eventId} line={l} w={a.workerId} name={name} />
        ))}
        {!lines.length && <li className={s.empty}>{search ? 'Нет совпадений' : 'Пока нет событий'}</li>}
      </ol>
      {!following && !search && (
        <button className={s.follow} onClick={() => follow(true)}>
          <ArrowDown />К последнему
        </button>
      )}
      <footer className={s.footer}>
        <span role="status" className={s.flex} data-color={playing ? 'orange' : 'muted'}>
          {playing && (
            <Suspense fallback={null}>
              <Dots />
            </Suspense>
          )}
          {label}
        </span>
        <span className={s.usage} title="Известные токены в видимой части истории. Вход и выход">
          <ArrowDownLeft data-color="iris" aria-label="Вход" />
          {tokens(session.lines, 'inputTokens')} <ArrowUpRight data-color="green" aria-label="Выход" />
          {tokens(session.lines, 'outputTokens')} <span>токенов</span>
        </span>
      </footer>
    </section>
  )
}
