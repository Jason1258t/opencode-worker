import { Repositories } from './Repositories'
import { Office } from './Office'
import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Building2,
  FlaskConical,
  GitFork,
  Layers3,
  ListTodo,
  Plus,
  Users,
  Network,
  ChartNoAxesColumn,
} from 'lucide-react'
import '@fontsource-variable/manrope'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/cyrillic-400.css'
import './theme.css'
import s from './style.module.css'
import { api, intentPrefix, policy } from './api'
import { demo, mode, Problem, type S } from './types'
import { ErrorBox, Loading, Modal, Select } from './ui'
import { useStream } from './stream'
import { Connections } from './Connections'
import { Analytics } from './Analytics'
import { Detail, Editor, TaskList } from './Tasks'
import { NoWorkers, Roster, WorkerCard, WorkerList } from './Workers'
const qc = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (n, e) => e instanceof Problem && e.retry && n < policy.retries && e.delay <= 30000,
      retryDelay: (n, e) => Math.max(policy.backoff(n), e instanceof Problem ? e.delay : 0),
      networkMode: 'always',
    },
    mutations: { retry: false, networkMode: 'always' },
  },
})
const cases = {
  live: 'Демо',
  empty: 'Без Worker',
  conflict: 'Конфликт',
  denied: 'Нет доступа',
  versions: 'Две версии',
  gap: 'Пропуск',
  long: 'Длинная сессия',
  lost: 'Потеря ответа',
}
function Pending() {
  function load() {
    return Object.keys(localStorage)
      .filter((k) => k.startsWith(intentPrefix))
      .map((slot) => {
        const { key, at, kind } = JSON.parse(localStorage.getItem(slot)!)
        return { slot, key: String(key), at: Number(at), kind: String(kind) }
      })
  }
  const [entries, update] = useState(load)
  useEffect(() => {
    const refresh = () => update(load())
    window.addEventListener('forge-intents', refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener('forge-intents', refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])
  const item = entries[0]
  if (!item) return null
  return (
    <div className={s.pending}>
      Требуется сверка ({entries.length}) · {item.kind} · {new Date(item.at).toLocaleString('ru-RU')}{' '}
      <code>{item.key}</code>
      <button
        onClick={() => {
          if (
            window.confirm(
              'Результат проверен у получателя? После удаления ключа повтор будет новой записью.',
            )
          ) {
            localStorage.removeItem(item.slot)
            update(load())
          }
        }}
      >
        Сверено
      </button>
    </div>
  )
}
function App() {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects })
  const [id, select] = useState('')
  if (projects.error) return <ErrorBox error={projects.error} retry={projects.refetch} />
  if (!projects.data) return <Loading />
  const all = projects.data.items
  const project = all.find((p) => p.projectId === id) ?? all[0]

  return (
    <Workspace key={project?.projectId ?? 'no-project'} project={project} all={all} select={select} />
  )
}
function Workspace({
  project,
  all,
  select,
}: {
  project?: S['Project']
  all: S['Project'][]
  select: (id: string) => void
}) {
  const p = project?.projectId ?? ''
  const [section, view] = useState<'tasks' | 'workers' | 'connections' | 'analytics' | 'office'>('tasks')
  const workspace = section === 'tasks' || section === 'workers'
  const client = useQueryClient()
  const tasks = useQuery({
    queryKey: ['tasks', p],
    enabled: !!p && workspace,
    queryFn: () => api.tasks(p),
  })
  const workers = useQuery({
    queryKey: ['workers'],
    enabled: workspace,
    queryFn: api.workers,
    refetchInterval: (q) => (q.state.data?.items.length === 0 && !q.state.error ? 3000 : 30000),
  })
  const [id, set] = useState<string>()
  const [narrow, resize] = useState(matchMedia('(max-width:740px)').matches)
  useEffect(() => {
    const mq = matchMedia('(max-width:740px)')
    const change = () => resize(mq.matches)
    mq.addEventListener('change', change)
    return () => mq.removeEventListener('change', change)
  }, [])
  const [mobile, show] = useState(false)

  const [repositories, manage] = useState(false)
  const [create, form] = useState(false)
  const [worker, pick] = useState('')
  const items = tasks.data?.items ?? []
  const current = id ?? items.findLast((t) => t.status === 'running')?.taskId ?? items.at(-1)?.taskId
  useEffect(() => {
    if (!id && current) set(current)
  }, [current, id])
  function open(t: string) {
    set(t)
    show(true)
    view('tasks')
  }
  function refresh(taskId?: string) {
    for (const k of ['task', 'attempts'])
      void client.invalidateQueries({ queryKey: taskId ? [k, p, taskId] : [k, p] })
  }
  const link = useStream(
    { projectId: p },
    workspace ? tasks.data?.cursor : undefined,
    (f) => {
      if (f.type === 'task.changed') {
        if (!workers.data?.items.length) void workers.refetch()
        refresh(f.taskId)
        void tasks.refetch()
      }
    },
    async () => {
      refresh()
      const r = await tasks.refetch()
      return r.isSuccess ? r.data.cursor : undefined
    },
  )
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        !document.querySelector('dialog[open]') &&
        !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)
      ) {
        e.preventDefault()
        if (!workspace) {
          document.querySelector<HTMLInputElement>('input[type=search]')?.focus()
          return
        }
        view('tasks')
        show(false)
        requestAnimationFrame(() =>
          document.querySelector<HTMLInputElement>('input[type=search]')?.focus(),
        )
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [workspace])
  const scenario = new URLSearchParams(location.search).get('case') ?? 'live'
  function switchCase(value: string) {
    if (value !== 'reset') {
      location.search = '?case=' + value
      return
    }
    if (!window.confirm('Сбросить изменения текущего демосценария?')) return
    localStorage.removeItem('forge:demo:v1:' + scenario)
    for (const k of Object.keys(localStorage))
      if (k.startsWith(intentPrefix) || k.startsWith('forge:' + mode + '/workers/'))
        localStorage.removeItem(k)
    location.reload()
  }
  const workerError = workers.error ? (
    <ErrorBox error={workers.error} retry={workers.refetch} />
  ) : workers.isPending ? (
    <Loading />
  ) : null
  return (
    <>
      <header className={s.header}>
        <div className={s.brand}>
          <img src="/spirit.svg" alt="" width="34" height="34" />
          <span>Forge Spirits</span>
        </div>
        {project && (workspace || (!demo && section === 'office')) && (
          <Select
            label="Проект"
            value={p}
            onChange={select}
            content={
              <>
                <Layers3 data-color="iris" />
                <span>{project.name}</span>
              </>
            }
          >
            {all.map((x) => (
              <option key={x.projectId} value={x.projectId}>
                {x.name}
              </option>
            ))}
          </Select>
        )}
        {!demo && workspace && (
          <button
            className={s.repository}
            aria-label="Репозитории проектов"
            title="Репозитории проектов"
            onClick={() => manage(true)}
          >
            <GitFork />
            <span>Репозитории</span>
          </button>
        )}
        <nav>
          <button
            aria-pressed={section === 'tasks'}
            onClick={() => {
              view('tasks')
              show(false)
            }}
          >
            <ListTodo />
            Задачи
          </button>
          <button aria-pressed={section === 'workers'} onClick={() => view('workers')}>
            <Users />
            Исполнители
          </button>
          <button aria-pressed={section === 'office'} onClick={() => view('office')}>
            <Building2 />
            Офис
          </button>
          <button aria-pressed={section === 'connections'} onClick={() => view('connections')}>
            <Network />
            Подключения
          </button>
          <button aria-pressed={section === 'analytics'} onClick={() => view('analytics')}>
            <ChartNoAxesColumn />
            Аналитика
          </button>
        </nav>
        <span className={s.spacer} />
        {demo && (
          <Select
            label="Сценарий демо"
            value={scenario}
            onChange={switchCase}
            content={
              <>
                <FlaskConical />
                {cases[scenario as keyof typeof cases] ?? 'Демо'}
              </>
            }
          >
            {Object.entries(cases).map(([v, t]) => (
              <option key={v} value={v}>
                {t}
              </option>
            ))}
            <option value="reset">Сбросить демо</option>
          </Select>
        )}
        {workspace && project && (
          <button aria-label="Новая задача" className={s.primary} onClick={() => form(true)}>
            <Plus />
            <span>Новая задача</span>
          </button>
        )}
      </header>
      <Pending />
      {section === 'office' ? (
        <Office projectId={demo ? '' : p} />
      ) : section === 'connections' ? (
        <Connections />
      ) : section === 'analytics' ? (
        <Analytics />
      ) : section === 'workers' ? (
        (workerError ?? <WorkerList workers={workers.data!.items} tasks={items} open={open} />)
      ) : !project ? (
        <div className={s.empty}>
          Нет доступных проектов
          {!demo && (
            <button className={s.outline} onClick={() => manage(true)}>
              Подключить репозиторий
            </button>
          )}
        </div>
      ) : tasks.error ? (
        <ErrorBox error={tasks.error} retry={tasks.refetch} />
      ) : tasks.isPending ? (
        <Loading />
      ) : (
        <main className={s.workspace} data-mobile={mobile}>
          <TaskList items={items} selected={current} open={open} link={link} />
          {narrow && !mobile ? null : current ? (
            <Detail
              key={current}
              p={p}
              id={current}
              items={items}
              workers={workers.data?.items ?? []}
              open={open}
              pick={pick}
              workerError={workerError}
              back={() => {
                show(false)
                set(undefined)
              }}
            />
          ) : (
            <>
              <div className={s.empty}>Добавьте первую задачу проекта</div>
              <aside className={s.right}>
                {workerError ??
                  (workers.data?.items.length === 1 ? (
                    <WorkerCard id={workers.data.items[0].workerId} open={pick} />
                  ) : workers.data?.items.length ? (
                    <Roster workers={workers.data.items} pick={pick} />
                  ) : (
                    <NoWorkers />
                  ))}
              </aside>
            </>
          )}
        </main>
      )}
      {repositories && (
        <Repositories
          projectId={p}
          close={() => manage(false)}
          select={(id) => {
            manage(false)
            select(id)
            view('tasks')
            show(false)
          }}
        />
      )}
      {create && (
        <Editor
          p={p}
          items={items}
          close={() => form(false)}
          done={(t) => {
            form(false)
            open(t.taskId)
          }}
        />
      )}
      {worker && (
        <Modal title="Состояние машины" close={() => pick('')}>
          <WorkerCard key={worker} id={worker} details />
        </Modal>
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={qc}>
    <App />
  </QueryClientProvider>,
)
