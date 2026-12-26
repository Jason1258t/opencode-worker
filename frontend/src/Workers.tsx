import { useEffect, useState } from 'react'
import { useMutation, useQueries, useQuery, useQueryClient, queryOptions } from '@tanstack/react-query'
import { ChevronRight, Cpu, ListOrdered, Pause, Play, Square, Radio, Waypoints } from 'lucide-react'
import { api } from './api'
import { commandIds, pendingTarget, target, unresolved } from './commands'
import { useStream } from './stream'
import { active, Badge, clock, Connection, ErrorBox, Loading, Modal, Online, Spirit } from './ui'
import { Problem, type Attempt, type S, type Task, type Worker } from './types'
import s from './style.module.css'

export function Roster({
  workers,
  pick,
  omit,
}: {
  workers: Worker[]
  pick: (w: string) => void
  omit?: string
}) {
  const others = workers.filter((w) => w.workerId !== omit)
  if (!others.length) return null
  return (
    <section className={s.panel}>
      <h3>{omit ? 'Другие исполнители' : 'Исполнители'}</h3>
      {others.map((w) => (
        <button className={s.person} key={w.workerId} onClick={() => pick(w.workerId)}>
          <Spirit id={w.workerId} size={29} />
          <b>{w.name}</b>
          <Online w={w} />
          <ChevronRight size={15} />
        </button>
      ))}
    </section>
  )
}
const actionText = { pause: 'Пауза', resume: 'Возобновление', cancelAttempt: 'Отмена попытки' }
const statusText = {
  pending: 'Запрос отправлен',
  accepted: 'Принято, ждём применения',
  applied: 'Применение подтверждено',
  unknown: 'Исход неизвестен, идёт сверка',
  failed: 'Ошибка',
  expired: 'Срок истёк',
  rejected: 'Отклонено',
}
function Commands({ w, a }: { w: Worker; a?: Attempt }) {
  const qc = useQueryClient()
  const id = w.workerId
  const [ids, set] = useState(() => commandIds(id))
  useEffect(() => {
    const refresh = () => set(commandIds(id))
    window.addEventListener('storage', refresh)
    window.addEventListener('forge-intents', refresh)
    return () => {
      window.removeEventListener('storage', refresh)
      window.removeEventListener('forge-intents', refresh)
    }
  }, [id])
  const [cancel, ask] = useState<{ attempt: string; epoch: string }>()
  const results = useQueries({
    queries: ids.map((cmd) =>
      queryOptions({
        queryKey: ['command', id, cmd],
        queryFn: async () => {
          const c = await api.command(id, cmd)
          if (!unresolved(c.status))
            for (const k of ['snapshot', 'workers', 'tasks', 'task', 'attempts', 'attempt'])
              void qc.invalidateQueries({ queryKey: [k] })
          return c
        },
        refetchInterval: (q) =>
          q.state.error || !unresolved(q.state.data?.status)
            ? false
            : q.state.data?.status === 'unknown'
              ? 8000
              : 1000,
        staleTime: Infinity,
      }),
    ),
  })
  const action = useMutation({
    mutationFn: (body: S['CommandRequest']) => api.submit(id, body),
    onSuccess: (c) => {
      qc.setQueryData(['command', id, c.commandId], c)
      ask(undefined)
      void qc.invalidateQueries({ queryKey: ['command', id, c.commandId] })
    },
    onError: () => {
      ask(undefined)
      void qc.invalidateQueries({ queryKey: ['snapshot', id] })
    },
  })
  const disabled = (scope: string) =>
    !w.controlOnline ||
    action.isPending ||
    results.some(({ data }, i) => {
      if (data) return unresolved(data.status) && target(data.request) === scope
      // Legacy profiles have only the receipt ID. Wait for the first successful GET.
      const saved = pendingTarget(id, ids[i])
      return !saved || saved === scope
    })
  const toggle = w.paused ? 'resume' : 'pause'
  return (
    <>
      {w.actions.includes(toggle) && (
        <button
          disabled={disabled('queue')}
          className={s.outline}
          title="Текущие процессы продолжат работу"
          onClick={() => action.mutate({ action: toggle, expectedEpoch: w.epoch })}
        >
          {w.paused ? <Play /> : <Pause />}
          {w.paused ? 'Возобновить выдачу' : 'Приостановить выдачу'}
        </button>
      )}
      {a && active(a.status) && w.actions.includes('cancelAttempt') && (
        <button
          className={s.stop}
          disabled={disabled('cancel/' + a.attemptId)}
          onClick={() => ask({ attempt: a.attemptId, epoch: w.epoch })}
        >
          <Square size={13} />
          Отменить попытку
        </button>
      )}
      {cancel && a && cancel.attempt === a.attemptId && cancel.epoch === w.epoch && (
        <Modal title="Отменить попытку?" close={() => ask(undefined)}>
          <p>
            Остановить {a.attemptId} на {w.name}?
          </p>
          <div className={s.end}>
            <button onClick={() => ask(undefined)}>Назад</button>
            <button
              disabled={disabled('cancel/' + a.attemptId)}
              className={s.danger}
              onClick={() =>
                action.mutate({
                  action: 'cancelAttempt',
                  attemptId: a.attemptId,
                  expectedEpoch: w.epoch,
                })
              }
            >
              Остановить
            </button>
          </div>
        </Modal>
      )}
      {action.isPending && <small>Отправка запроса…</small>}
      {action.error && <ErrorBox error={action.error} />}
      {results.map(({ error, refetch, data: c }, i) =>
        error ? (
          <div key={ids[i]}>
            <small>Команда {ids[i]} · требуется сверка</small>
            <ErrorBox error={error} retry={refetch} />
          </div>
        ) : (
          c && (
            <div key={c.commandId} role="status" className={s.notice}>
              {statusText[c.status]} · {c.commandId} · {actionText[c.request.action]}
              {c.request.action === 'cancelAttempt' && ' ' + c.request.attemptId} · {clock(c.updatedAt)}{' '}
              {c.reasonCode}
              {c.request.expectedEpoch !== w.epoch && ' · Прежнее поколение'}
            </div>
          )
        ),
      )}
    </>
  )
}
export function WorkerCard({
  id,
  a,
  details = false,
  open,
}: {
  id: string
  a?: Attempt
  details?: boolean
  open?: (id: string) => void
}) {
  const qc = useQueryClient()
  const query = useQuery({
    queryKey: ['snapshot', id],
    queryFn: async () => {
      const snapshot = await api.snapshot(id)
      const last = qc.getQueryData<S['Snapshot']>(['snapshot', id])
      if (
        last &&
        snapshot.worker.epoch === last.worker.epoch &&
        BigInt(snapshot.worker.revision) < BigInt(last.worker.revision)
      )
        throw new Error('Получена устаревшая ревизия исполнителя')
      return snapshot
    },
  })
  // A resource may already be included in this cursor but absent from the
  // earlier project request. The worker stream only replays later changes.
  const epoch = query.data?.worker.epoch
  useEffect(() => {
    if (epoch) void qc.invalidateQueries({ queryKey: ['attempts'] })
  }, [epoch, id, qc])
  function refresh() {
    void qc.invalidateQueries({
      queryKey: ['session', id],
      predicate: (q) =>
        q.state.status === 'error' &&
        q.state.error instanceof Problem &&
        q.state.error.code === 'not_found',
    })
    for (const k of ['workers', 'attempts']) void qc.invalidateQueries({ queryKey: [k] })
    for (const k of ['attempt', 'report', 'command']) void qc.invalidateQueries({ queryKey: [k, id] })
  }
  function reconcile() {
    refresh()
    if (a) void qc.invalidateQueries({ queryKey: ['task', a.projectId, a.taskId] })
  }
  const link = useStream(
    { workerId: id },
    query.data?.cursor,
    () => {
      refresh()
      void query.refetch()
    },
    async () => {
      const r = await query.refetch()
      if (r.isSuccess) reconcile()
      return r.isSuccess ? r.data.cursor : undefined
    },
    reconcile,
  )
  if (query.error) return <ErrorBox error={query.error} retry={query.refetch} />
  if (!query.data) return <Loading />
  const { worker: w, modules, metrics: m } = query.data
  if (w.workerId !== id) return <ErrorBox error={new Error('Снимок другого исполнителя')} />
  return (
    <section className={s.panel}>
      <div className={s.between}>
        <h3>{details ? w.workerId : 'Исполнитель'}</h3>
        {open && (
          <button onClick={() => open(id)} aria-label="Подробнее об исполнителе">
            <ChevronRight />
          </button>
        )}
      </div>
      <div className={s.sky}>
        <Spirit id={id} size={66} />
      </div>
      <div className={s.between}>
        <h2>{w.name}</h2>
        <Online w={w} />
      </div>
      <div className={s.table}>
        <span>
          <Cpu />
          Активные процессы
        </span>
        <b>{w.active}</b>
        <span>
          <ListOrdered />В очереди
        </span>
        <b>{w.queued}</b>
      </div>
      <div className={s.table}>
        <span>
          <Waypoints />
          Управление
        </span>
        <span
          aria-label={w.controlOnline ? 'Управление доступно' : 'Управление недоступно'}
          data-color={w.controlOnline ? 'green' : 'red'}
        >
          <i className={s.dot} />
          {!w.controlOnline && 'Нет '}gRPC
        </span>
        <span>
          <Radio />
          События
        </span>
        <span
          aria-label={w.eventsOnline ? 'События поступают' : 'События недоступны'}
          data-color={w.eventsOnline ? 'green' : 'red'}
        >
          <i className={s.dot} />
          {!w.eventsOnline && 'Нет '}WS
        </span>
      </div>
      {!details && (!w.eventsOnline || !w.controlOnline || link.status !== 'На связи') && (
        <small>Снимок от {new Date(w.observedAt).toLocaleString('ru-RU')}</small>
      )}
      {(details || link.status !== 'На связи') && (
        <span className={s.between}>
          Поток панели <Connection label="Поток панели" link={link} />
        </span>
      )}
      <Commands key={id} w={w} a={a} />
      {details && (
        <>
          <details className={s.meta}>
            <summary>
              Последний снимок
              <ChevronRight />
            </summary>
            <div>
              {new Date(w.observedAt).toLocaleString('ru-RU')} · {w.epoch} · v{w.revision}
            </div>
            <h3>Модули</h3>
            {modules.map((x) => (
              <span key={x.id}>
                {x.name} · {x.version} ·{' '}
                {
                  {
                    ready: 'Готов',
                    degraded: 'С ограничениями',
                    unavailable: 'Недоступен',
                    unknown: 'Неизвестно',
                  }[x.health]
                }{' '}
                {x.detail}
              </span>
            ))}
            {!modules.length && 'Нет данных'}
            <h3>Измерения</h3>
            {m ? (
              <>
                <small>
                  {new Date(m.windowStart).toLocaleString('ru-RU')} —{' '}
                  {new Date(m.windowEnd).toLocaleString('ru-RU')}
                </small>
                <span>
                  Завершено {m.completedAttempts}, проверено {m.verifiedAttempts}
                </span>
                <span>
                  Запросы {m.logicalRequests} · Вызовы {m.observedPhysicalCalls ?? '—'}
                </span>
                <span>
                  Вход {m.inputTokens ?? '—'} · Выход {m.outputTokens ?? '—'}
                </span>
                {!m.complete && <small>Данные неполные</small>}
              </>
            ) : (
              'Нет данных'
            )}
          </details>
        </>
      )}
    </section>
  )
}
export function NoWorkers() {
  return (
    <div className={s.panel}>
      <h3>Нет исполнителей</h3>
      <span>
        Можно создавать задачи и ставить их в очередь. Исполнение начнётся после подключения Worker.
      </span>
    </div>
  )
}
export function WorkerList({
  workers,
  tasks,
  open,
}: {
  workers: Worker[]
  tasks: Task[]
  open: (t: string) => void
}) {
  return (
    <main className={s.fleet}>
      <div className={s.between}>
        <h1>Исполнители</h1>
        <small>
          Подключено {workers.filter((w) => w.controlOnline).length} из {workers.length}
        </small>
      </div>
      <div className={s.grid}>
        {workers.map((w) => (
          <div key={w.workerId}>
            <WorkerCard id={w.workerId} details />
          </div>
        ))}
      </div>
      {!workers.length && <NoWorkers />}
      <h2>В работе и в очереди проекта</h2>
      {tasks
        .filter((t) => ['queued', 'running', 'blocked'].includes(t.status))
        .map((t) => (
          <button className={s.person} key={t.taskId} onClick={() => open(t.taskId)}>
            <code>{t.taskId}</code>
            {t.fields.title}
            <Badge status={t.status} />
            <ChevronRight />
          </button>
        ))}
    </main>
  )
}
