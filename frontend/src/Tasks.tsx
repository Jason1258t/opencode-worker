import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ClipboardList,
  Download,
  FileCheck2,
  Filter,
  History,
  MessagesSquare,
  Pencil,
  Play,
  Search,
  Trash2,
} from 'lucide-react'
import { api } from './api'
import { Problem, type Attempt, type S, type Task, type Worker } from './types'
import { Badge, Connection, ErrorBox, Loading, Modal, phases, Select, states } from './ui'
import { Session } from './Session'
import { Roster, WorkerCard, NoWorkers } from './Workers'
import type { Link } from './stream'
import s from './style.module.css'

export function TaskList({
  items,
  selected,
  open,
  link,
}: {
  items: Task[]
  selected?: string
  open: (id: string) => void
  link: { status: Link; retry: () => void }
}) {
  const [filter, set] = useState('')
  const [query, search] = useState('')

  const visible = items.filter(
    (t) =>
      (!filter || t.status === filter) &&
      [t.taskId, t.fields.title, t.fields.description]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase()),
  )
  return (
    <aside
      className={s.sidebar}
      onKeyDown={(e) => {
        if (e.key === 'Escape') search('')
      }}
    >
      <div className={s.between}>
        <h2>
          Задачи <small className={s.count}>{items.length}</small>
        </h2>
        <Select
          label="Фильтр задач"
          value={filter}
          onChange={set}
          content={<Filter data-color={filter ? 'iris' : ''} />}
        >
          <option value="">Все статусы</option>
          {Object.entries(states).map(([v, [text]]) => (
            <option key={v} value={v}>
              {text}
            </option>
          ))}
        </Select>
      </div>
      <label className={s.search}>
        <Search />
        <input
          type="search"
          aria-label="Поиск задач"
          placeholder="Поиск задач"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <kbd>/</kbd>
      </label>
      {link.status !== 'На связи' && <Connection label="Задачи" link={link} />}
      <div className={s.groups}>
        {(Object.keys(states) as Task['status'][]).map((status) => {
          const group = visible
            .filter((t) => t.status === status)
            .sort((a, b) => b.taskId.localeCompare(a.taskId, undefined, { numeric: true }))
          const [label, Icon, color] = states[status]
          return group.length ? (
            <details key={status} open>
              <summary>
                <Icon size={16} data-color={color} />
                {label}
                <small>{group.length}</small>
                <ChevronDown size={14} />
              </summary>
              {group.map((t) => (
                <button
                  key={t.taskId}
                  aria-current={selected === t.taskId}
                  className={s.task}
                  onClick={() => open(t.taskId)}
                >
                  <code>{t.taskId}</code>
                  <span>{t.fields.title}</span>
                </button>
              ))}
            </details>
          ) : null
        })}
        {!visible.length && (
          <div className={s.empty}>
            {items.length ? 'Задачи не найдены' : 'Задач пока нет'}
            {items.length > 0 && (
              <button
                onClick={() => {
                  set('')
                  search('')
                }}
              >
                Сбросить фильтры
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
function useRefresh(p: string) {
  const qc = useQueryClient()
  return (t?: Task) => {
    if (t) qc.setQueryData(['task', p, t.taskId], t)
    void qc.invalidateQueries({ queryKey: ['tasks', p] })
  }
}
export function Editor({
  p,
  t,
  items,
  done,
  close,
}: {
  p: string
  t?: Task
  items: Task[]
  done: (t: Task) => void
  close: () => void
}) {
  const [base, setBase] = useState(t)
  const [title, name] = useState(t?.fields.title ?? '')
  const [description, describe] = useState(t?.fields.description ?? '')
  const [criteria, check] = useState(t?.fields.criteria.join('\n') ?? '')
  const [deps, depend] = useState(t?.fields.dependsOn ?? [])
  const refresh = useRefresh(p)
  const save = useMutation({
    mutationFn: () =>
      api.save(
        p,
        {
          title: title.trim(),
          description,
          criteria: criteria
            .split('\n')
            .map((v) => v.trim())
            .filter(Boolean),
          dependsOn: deps,
        },
        base,
      ),
    onSuccess: (v) => {
      refresh(v)
      done(v)
    },
  })
  const reload = useMutation({
    mutationFn: () => api.task(p, t!.taskId),
    onSuccess: (v) => {
      setBase(v)
      refresh(v)
      save.reset()
    },
  })
  const oversized = criteria.split('\n').some((x) => x.length > 1024)
  const conflict = save.error instanceof Problem && save.error.code === 'revision_conflict'
  return (
    <Modal
      title={t ? 'Изменить ' + t.taskId : 'Новая задача'}
      close={() => {
        if (!save.isPending) close()
      }}
    >
      <form
        className={s.form}
        onSubmit={(e) => {
          e.preventDefault()
          if (!save.isPending && !oversized && !conflict && title.trim()) save.mutate()
        }}
      >
        <fieldset disabled={save.isPending}>
          <label>
            Название
            <input
              autoFocus
              required
              maxLength={512}
              value={title}
              onChange={(e) => name(e.target.value)}
            />
          </label>
          <label>
            Описание
            <textarea
              rows={3}
              maxLength={16384}
              value={description}
              onChange={(e) => describe(e.target.value)}
            />
          </label>
          <label>
            Критерии приёмки
            <textarea
              rows={3}
              placeholder="Каждый критерий с новой строки"
              value={criteria}
              onChange={(e) => check(e.target.value)}
            />
          </label>
          {oversized && (
            <span role="alert" data-color="red">
              Один критерий может содержать до 1024 символов.
            </span>
          )}
          <details>
            <summary>
              Зависимости · {deps.length}
              <ChevronDown />
            </summary>
            <div className={s.deps}>
              {items
                .filter((x) => x.taskId !== t?.taskId)
                .map((x) => (
                  <label key={x.taskId}>
                    <input
                      type="checkbox"
                      checked={deps.includes(x.taskId)}
                      onChange={(e) =>
                        depend(
                          e.target.checked ? [...deps, x.taskId] : deps.filter((d) => d !== x.taskId),
                        )
                      }
                    />
                    {x.taskId} · {x.fields.title}
                  </label>
                ))}
            </div>
          </details>
        </fieldset>
        {save.error && <ErrorBox error={save.error} />}
        {conflict && (
          <button type="button" disabled={reload.isPending} onClick={() => reload.mutate()}>
            Перечитать версию, сохранив черновик
          </button>
        )}
        {reload.error && <ErrorBox error={reload.error} />}
        {reload.data && (
          <div className={s.notice}>
            Текущая версия {base!.revision} · {base!.fields.title}
            <p>{base!.fields.description}</p>
            {base!.fields.criteria.join(' · ')}
            <p>Зависимости · {base!.fields.dependsOn.join(', ') || 'нет'}</p>Сохранение заменит эту
            версию вашим текстом.
          </div>
        )}
        <div className={s.end}>
          <button disabled={save.isPending} type="button" onClick={close}>
            Отмена
          </button>
          <button
            className={s.primary}
            disabled={conflict || save.isPending || !title.trim() || oversized}
          >
            {t ? 'Сохранить' : 'Создать задачу'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
function Artifact({ file, w }: { file: S['Artifact']; w: string }) {
  const download = useMutation({
    mutationFn: async () => {
      const blob = await api.artifact(w, file.artifactId)
      const sha = Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())),
        (b) => b.toString(16).padStart(2, '0'),
      ).join('')
      if (sha !== file.sha256 || blob.size !== file.sizeBytes)
        throw new Error('Файл не совпадает с отчётом')
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = file.name
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 10000)
    },
  })
  return (
    <div>
      <button disabled={!file.available || download.isPending} onClick={() => download.mutate()}>
        <Download />
        {file.name} · {file.sizeBytes} Б {!file.available && ' · Недоступен'}
      </button>
      <small>SHA-256 · {file.sha256}</small>
      {download.error && <ErrorBox error={download.error} />}
    </div>
  )
}
function Report({ a }: { a: Attempt }) {
  const {
    data: r,
    error,
    refetch,
  } = useQuery({
    queryKey: ['report', a.workerId, a.reportId],
    queryFn: () => api.report(a.workerId, a.reportId!),
    enabled: !!a.reportId,
  })
  if (!a.reportId) return <p className={s.empty}>Для этой попытки пока нет отчёта.</p>
  if (error) return <ErrorBox error={error} retry={refetch} />
  if (!r) return <Loading />
  if (r.attemptId !== a.attemptId || r.reportId !== a.reportId)
    return <ErrorBox error={new Error('Отчёт другой попытки')} />
  return (
    <div className={s.content}>
      <h2>
        Проверка ·{' '}
        {
          {
            passed: 'Пройдена',
            failed: 'Ошибка',
            unknown: 'Неизвестно',
            pending: 'Ожидание',
            blocked: 'Заблокирована',
          }[r.verification]
        }
      </h2>
      <div>{r.summary}</div>
      <code>Пакет · {r.packageId ?? 'не указан'}</code>
      <h3>Доставка</h3>
      {r.receipts.map((x) => (
        <div key={x.operationId} className={s.between}>
          <div>
            {
              {
                branch: 'Ветка',
                pr: 'Pull request',
                merge: 'Слияние',
                release: 'Релиз',
                deploy: 'Деплой',
                terminal: 'Закрытие задачи',
                other: 'Другое',
              }[x.kind]
            }{' '}
            <small>
              {x.operationId} {x.evidence}
            </small>
          </div>
          <span
            data-color={x.status === 'confirmed' ? 'green' : x.status === 'failed' ? 'red' : 'orange'}
          >
            {
              {
                confirmed: 'Подтверждено',
                failed: 'Ошибка',
                unknown: 'Не подтверждено',
                pending: 'Ожидание',
              }[x.status]
            }
          </span>
        </div>
      ))}
      {!r.receipts.length && 'Нет квитанций'}
      <h3>Файлы</h3>
      {r.artifacts.map((f) => (
        <Artifact key={f.artifactId} file={f} w={a.workerId} />
      ))}
      {!r.artifacts.length && 'Файлов нет'}
    </div>
  )
}
function About({ t, open, a }: { t: Task; open: (id: string) => void; a?: Attempt }) {
  return (
    <div className={s.content}>
      <h3>Описание</h3>
      {t.fields.description || 'Без описания'}
      <h3>Критерии приёмки</h3>
      {t.fields.criteria.length ? (
        <ul>
          {t.fields.criteria.map((x, i) => (
            <li key={i}>{x}</li>
          ))}
        </ul>
      ) : (
        'Не заданы'
      )}
      <h3>Зависимости</h3>
      <div className={s.flex}>
        {t.fields.dependsOn.map((x) => (
          <button className={s.outline} key={x} onClick={() => open(x)}>
            {x}
          </button>
        ))}
        {!t.fields.dependsOn.length && 'Нет зависимостей'}
      </div>
      <small>
        Ревизия {t.revision} · Поколение очереди {t.generation}
      </small>
      {a && (
        <small>
          Попытка {a.attemptId} · Ревизия задачи {a.taskRevision} · Поколение {a.generation} ·{' '}
          {phases[a.status]}
        </small>
      )}
    </div>
  )
}
export function Detail({
  p,
  id,
  items,
  workers,
  open,
  pick,
  back,
  workerError,
}: {
  p: string
  id: string
  items: Task[]
  workers: Worker[]
  open: (id: string) => void
  pick: (w: string) => void
  back: () => void
  workerError: ReactNode
}) {
  const task = useQuery({ queryKey: ['task', p, id], queryFn: () => api.task(p, id) })
  const attempts = useQuery({ queryKey: ['attempts', p, id], queryFn: () => api.attempts(p, id) })
  const [choice, choose] = useState('')
  const [session, switchSession] = useState('')
  const [tab, go] = useState<string>()
  const [edit, editing] = useState<Task>()
  const [remove, deleting] = useState<Task>()
  const list = attempts.error
    ? []
    : (attempts.data?.items ?? [])
        .filter((a) => a.projectId === p && a.taskId === id)
        .sort((a, b) => b.generation - a.generation)
  const key = (a: Attempt) => a.workerId + '/' + a.attemptId
  const selected = list.find((a) => key(a) === choice) ?? list[0]
  const attempt = useQuery({
    queryKey: ['attempt', selected?.workerId, selected?.attemptId],
    queryFn: () => api.attempt(selected.workerId, selected.attemptId),
    enabled: !!selected,
  })
  const data = attempt.data
  const a =
    data &&
    selected &&
    !attempt.error &&
    data.taskId === id &&
    data.projectId === p &&
    key(data) === key(selected)
      ? data
      : undefined
  const sid = a?.sessionIds.find((x) => x === session) ?? a?.sessionIds.at(-1)
  const w = workers.find((x) => x.workerId === a?.workerId)
  // A machine can publish the first attempt after TaskService announced running.
  // Subscribe before assignment, without granting cancellation on an unrelated worker.
  const observed = w ?? (workers.length === 1 && !a ? workers[0] : undefined)
  const waiting =
    task.data &&
    ['running', 'review', 'done', 'failed', 'cancelled'].includes(task.data.status) &&
    (!list.length || list[0].generation < task.data.generation)
  const { refetch: readAttempts } = attempts
  useEffect(() => {
    if (!waiting || attempts.error) return
    const timers = [500, 1500, 3500].map((delay) =>
      window.setTimeout(() => {
        if (!document.hidden) void readAttempts({ cancelRefetch: false })
      }, delay),
    )
    return () => timers.forEach(clearTimeout)
  }, [waiting, attempts.error, readAttempts, task.data?.revision])
  const visible = tab ?? (selected ? 'session' : 'about')
  const refresh = useRefresh(p)
  const queue = useMutation({ mutationFn: api.queue, onSuccess: (v) => refresh(v) })
  const qc = useQueryClient()
  const del = useMutation({
    mutationFn: api.remove,
    onSuccess: () => {
      qc.setQueryData<S['TaskPage']>(
        ['tasks', p],
        (old) => old && { ...old, items: old.items.filter((x) => x.taskId !== id) },
      )
      refresh()
      back()
    },
  })
  if (task.error)
    return (
      <div className={s.panel}>
        <button onClick={back}>К списку</button>
        <ErrorBox error={task.error} retry={task.refetch} />
      </div>
    )
  if (!task.data) return <Loading />
  const t = task.data
  if (t.projectId !== p || t.taskId !== id)
    return <ErrorBox error={new Error('Карточка другой задачи')} />
  const failure = attempts.error ?? attempt.error
  const tabs = [
    ['about', 'Задача', ClipboardList],
    ['session', 'Живая сессия', MessagesSquare],
    ['report', 'Отчёт', FileCheck2],
  ] as const
  return (
    <>
      <article className={s.detail}>
        <div className={s.top}>
          <div className={s.flex}>
            <button className={s.back} aria-label="К списку" onClick={back}>
              <ArrowLeft />
            </button>
            <code>{t.taskId}</code>
            <Badge status={t.status} />
            <span className={s.spacer} />
            {['pending', 'failed'].includes(t.status) && (
              <button disabled={queue.isPending} className={s.primary} onClick={() => queue.mutate(t)}>
                <Play />В очередь
              </button>
            )}
            <button aria-label="Изменить" disabled={t.status === 'running'} onClick={() => editing(t)}>
              <Pencil />
            </button>
            <button aria-label="Удалить" disabled={t.status === 'running'} onClick={() => deleting(t)}>
              <Trash2 />
            </button>
          </div>
          <h1>{t.fields.title}</h1>
          {queue.error && (
            <ErrorBox
              error={queue.error}
              retry={() => {
                void task.refetch()
                queue.reset()
              }}
            />
          )}
          <div className={s.tabs}>
            {tabs.map(([v, title, Icon]) => (
              <button key={v} aria-pressed={visible === v} onClick={() => go(v)}>
                <Icon />
                {title}
                {v === 'session' && a && a.status === 'running' && (
                  <i className={s.dot} data-color="green" />
                )}
              </button>
            ))}
            <span className={s.spacer} />
            {selected && (
              <Select
                label="Попытка"
                value={key(selected)}
                onChange={(v) => {
                  choose(v)
                  switchSession('')
                }}
                content={
                  <>
                    <History />
                    Попытка {list.length - list.indexOf(selected)}
                  </>
                }
              >
                {list.map((x, i) => (
                  <option key={key(x)} value={key(x)}>
                    Попытка {list.length - i} · {phases[x.status]} · {x.attemptId}
                  </option>
                ))}
              </Select>
            )}
          </div>
        </div>
        {sid && a && a.sessionIds.length > 1 && visible === 'session' && (
          <Select label="Сессия" value={sid} onChange={switchSession} content={sid}>
            {a.sessionIds.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </Select>
        )}
        {visible === 'about' ? (
          <>
            {attempts.error && <ErrorBox error={attempts.error} retry={attempts.refetch} />}
            <About t={t} open={open} a={a} />
          </>
        ) : failure ? (
          <ErrorBox
            error={failure}
            retry={() => {
              void attempts.refetch()
              if (selected) void attempt.refetch()
            }}
          />
        ) : attempts.isLoading || attempt.isLoading ? (
          <Loading />
        ) : !selected ? (
          <div className={s.empty}>
            {waiting ? 'Ожидаем данные попытки' : 'Попыток пока нет'}
            <button onClick={() => void readAttempts()}>Обновить попытки</button>
          </div>
        ) : !a ? (
          <p className={s.empty}>Данные попытки не совпадают</p>
        ) : visible === 'report' ? (
          <Report a={a} key={key(a)} />
        ) : sid ? (
          <Session
            key={key(a) + '/' + sid + '/' + (w?.epoch ?? '') + '/' + a.status}
            a={a}
            id={sid}
            name={w?.name ?? a.workerId}
            online={w?.eventsOnline ?? false}
          />
        ) : (
          <p className={s.empty}>Сессий пока нет</p>
        )}
        {edit && (
          <Editor
            p={p}
            t={edit}
            items={items}
            close={() => editing(undefined)}
            done={() => editing(undefined)}
          />
        )}
        {remove && (
          <Modal title="Удалить задачу?" close={() => deleting(undefined)}>
            <p>{remove.fields.title}</p>
            {del.error && <ErrorBox error={del.error} />}
            <div className={s.end}>
              <button onClick={() => deleting(undefined)}>Назад</button>
              <button className={s.danger} disabled={del.isPending} onClick={() => del.mutate(remove)}>
                Подтвердить удаление
              </button>
            </div>
          </Modal>
        )}
      </article>
      <aside className={s.right}>
        {workerError ??
          (!workers.length ? (
            <NoWorkers />
          ) : (
            <>
              {observed && (
                <WorkerCard id={observed.workerId} key={observed.workerId} a={a} open={pick} />
              )}
              <Roster workers={workers} omit={observed?.workerId} pick={pick} />
            </>
          ))}
      </aside>
    </>
  )
}
