import { rememberCommand } from './commands'
import {
  profile,
  repositoryPage,
  type RepositoryInput,
  type RepositoryPage,
  type RepositoryProfile,
} from './repository'
import { modelEntries } from './matrix'
import { route, routeFields, routePage, type Route, type RouteFields } from './routeSettings'
import { operationsSnapshot, type Operations } from './operations'
import { connection, observation, settings, type Connection, type Settings, type Probe } from './library'
import { Problem, mode, type Transport, type S, type Write, type Task } from './types'
export const policy = { timeout: 12000, retries: 3, backoff: (n: number) => 500 * 2 ** n }
function retryAfter(value: string | null) {
  if (!value) return 0
  return Math.max(0, Number.isFinite(+value) ? +value * 1000 : Date.parse(value) - Date.now()) || 0
}
export const http: Transport = {
  async request(path, write, key) {
    const response = await fetch('/api/v1' + path, {
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(path === '/repository-profiles' && write ? 30000 : policy.timeout),
      method: write?.method,
      body: JSON.stringify(write?.body),
      headers: {
        ...(write?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
        ...(write?.revision ? { 'If-Match': '"' + write.revision + '"' } : {}),
      },
    })
    if (!response.ok) {
      const error: S['Problem'] | null = await response.json().catch(() => null)
      const status = response.status
      const code =
        error?.code ??
        (
          {
            401: 'unauthenticated',
            403: 'forbidden',
            410: 'cursor_expired',
            412: 'revision_conflict',
          } as Record<number, string>
        )[status] ??
        (write && status >= 500 ? 'outcome_unknown' : 'http')
      throw new Problem(
        code,
        error?.message || 'Ошибка HTTP ' + status,
        error?.retryable ?? [429, 503].includes(status),
        retryAfter(response.headers.get('Retry-After')),
        status,
      )
    }
    if (
      write &&
      path.startsWith('/routes/') &&
      response.status !== (write.method === 'DELETE' ? 204 : 200)
    )
      throw new Problem('outcome_unknown', 'Нет подтверждения изменения маршрута')
    if (write && path === repositories && response.status !== 200)
      throw new Problem('outcome_unknown', 'Нет подтверждения привязки')
    if (response.status === 204) return
    return /^\/workers\/[^/]+\/artifacts\/[^/]+\/content$/.test(path) ? response.blob() : response.json()
  },
  listen(scope, after, emit, close) {
    const url = new URL('/api/v1/events', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url)
    socket.onopen = () => socket.send(JSON.stringify({ type: 'subscribe', scope, after }))
    socket.onmessage = (event) => {
      try {
        emit(JSON.parse(event.data))
      } catch {
        close()
      }
    }
    socket.onclose = (e) => close([1008, 4401, 4403].includes(e.code))
    return () => {
      socket.onopen = socket.onmessage = socket.onclose = null
      socket.close()
    }
  },
}
const transport =
  import.meta.env.MODE === 'demo' ? import('./demo').then((m) => m.createDemo()) : Promise.resolve(http)
export const connect = () => transport
const id = (s: string) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(s)) throw new Error('Недопустимый идентификатор')
  return s
}
async function read<T>(path: string): Promise<T> {
  try {
    return (await (await transport).request(path)) as T
  } catch (e) {
    if (e instanceof Problem) throw e
    throw new Problem('offline', 'Нет ответа от Backend', true)
  }
}
type Page = { items: unknown[]; nextCursor: string | null; cursor?: string }
export async function pages<T extends Page>(path: string, get = read<T>, restart = true): Promise<T> {
  const seen = new Set<string>()
  try {
    const first = await get(path)
    const result = { ...first, items: [...first.items] }
    let cursor = first.nextCursor
    while (cursor) {
      if (seen.has(cursor)) throw new Error('Повтор страницы')
      seen.add(cursor)
      const page = await get(path + '?cursor=' + id(cursor))
      if (page.cursor !== first.cursor) throw new Problem('cursor_expired', 'Снимок изменился')
      result.items.push(...page.items)
      cursor = page.nextCursor
    }
    return { ...result, nextCursor: null }
  } catch (e) {
    if (restart && e instanceof Problem && e.code === 'cursor_expired') return pages<T>(path, get, false)
    throw e
  }
}
// Only a fingerprint and original key survive a lost reply. Never resend in the background.
export const intentPrefix = 'forge:' + mode + ':intent:'
export async function send<T>(
  path: string,
  write: Write,
  adapter?: Transport,
  verify?: (result: T) => void,
): Promise<T> {
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([path, write])),
  )
  const slot = intentPrefix + Array.from(new Uint8Array(hash)).join('.')
  const saved = localStorage.getItem(slot)
  const { key, at } = saved ? JSON.parse(saved) : { key: crypto.randomUUID(), at: Date.now() }
  if (Date.now() - at >= 86400000)
    throw new Error('Ключ старше суток. Сверьте результат с администратором перед новой записью.')
  const kind =
    path === repositories
      ? 'Репозиторий'
      : path.startsWith('/routes/')
        ? 'Маршрут · ' + path.slice(8)
        : write.method === 'POST' && path.endsWith('/test')
          ? 'Тест подключения'
          : path.startsWith('/connections/')
            ? 'Подключение'
            : path.startsWith('/workers/') && path.endsWith('/commands')
              ? 'Команда'
              : path.endsWith('/queue')
                ? 'Очередь'
                : write.method === 'POST'
                  ? 'Создание'
                  : write.method === 'DELETE'
                    ? 'Удаление'
                    : 'Изменение'
  localStorage.setItem(slot, JSON.stringify({ key, at, kind }))
  try {
    const result = (await (adapter ?? (await transport)).request(path, write, key)) as T
    verify?.(result)
    localStorage.removeItem(slot)
    return result
  } catch (e) {
    if (e instanceof Problem && e.code !== 'outcome_unknown') {
      if (!saved && !e.retry) localStorage.removeItem(slot)
      throw e
    }
    throw new Problem(
      'outcome_unknown',
      'Исход неизвестен. Сверьте результат, повтор без изменений использует тот же ключ.',
    )
  } finally {
    if (typeof window !== 'undefined') window.dispatchEvent?.(new Event('forge-intents'))
  }
}
const tasks = (p: string) => '/projects/' + id(p) + '/tasks'
const task = (p: string, t: string) => tasks(p) + '/' + id(t)
const worker = (w: string) => '/workers/' + id(w)
const repositories = '/repository-profiles'
async function listRepositoryProfiles() {
  return repositoryPage(await read<RepositoryPage>(repositories))
}

// Resolve a lost POST from the saved profile and its new revision. Only send() owns the original
// key and clears it after a matching readback. Never replay a POST in the background.
function connectRepository(body: RepositoryInput, pinnedCommit?: string) {
  return send<RepositoryProfile>(
    repositories,
    { method: 'POST', body },
    {
      ...http,
      async request(path, write, key) {
        let receipt: RepositoryProfile | undefined
        try {
          receipt = (await (await transport).request(path, write, key)) as RepositoryProfile
        } catch (error) {
          if (error instanceof Problem && error.code !== 'outcome_unknown') throw error
        }
        const page = await listRepositoryProfiles().catch(() => undefined)
        const saved = page?.items.find((p) => p.projectId === body.projectId)
        if (
          !saved ||
          (pinnedCommit && saved.commit !== pinnedCommit) ||
          (receipt && profile(receipt, body).commit !== saved.commit)
        )
          throw new Error('Не удалось сверить привязку')
        return profile(saved, body)
      },
    },
  )
}
export const api = {
  listRepositoryProfiles,
  connectRepository,
  operationsSummary: async (project = '') => {
    const data = operationsSnapshot(
      await read<Operations>('/operations' + (project ? '?projectId=' + id(project) : '')),
    )
    if (project && data.projectId !== project) throw new Error('Сводка относится к другому проекту')
    return data
  },
  routes: async () => routePage(await read<S['RoutePage']>('/routes')),
  saveRoute: async (name: string, fields: RouteFields, revision: number) => {
    const body = routeFields(fields)
    const result = await send<Route>(
      '/routes/' + id(name),
      { method: 'PUT', body, revision: String(revision) },
      undefined,
      (response) => {
        const saved = route(response)
        if (
          saved.id !== name ||
          saved.revision <= revision ||
          JSON.stringify(routeFields(saved)) !== JSON.stringify(body)
        )
          throw new Error('Ответ не соответствует маршруту')
      },
    )
    return route(result)
  },
  deleteRoute: (r: Route) =>
    send<void>(
      '/routes/' + id(r.id),
      { method: 'DELETE', revision: String(r.revision) },
      undefined,
      (result) => {
        if (result !== undefined) throw new Error('Удаление маршрута не подтверждено')
      },
    ),
  getModelMatrix: async () => modelEntries(await read<S['ModelMatrix']>('/model-matrix')),
  connections: async () => (await read<{ items: Connection[] }>('/connections')).items.map(connection),
  analytics: async () => {
    const { items, incomplete } = await read<S['AnalyticsSummary']>('/analytics')
    if (incomplete !== undefined && incomplete !== true) throw new Error('Некорректный ответ аналитики')
    return { items: items.map(observation), incomplete }
  },
  saveConnection: async (name: string, config: Settings) =>
    connection(
      await send<Connection>('/connections/' + id(name), {
        method: 'PUT',
        body: settings(config),
        revision: String(config.revision),
      }),
    ),
  deleteConnection: (c: Connection) =>
    send<void>('/connections/' + id(c.id), { method: 'DELETE', revision: String(c.revision) }),
  probe: (c: Connection) =>
    send<Probe>('/connections/' + id(c.id) + '/test', {
      method: 'POST',
      body: { revision: c.revision },
    }),

  projects: () => pages<S['ProjectPage']>('/projects'),
  workers: () => pages<S['WorkerPage']>('/workers'),
  tasks: (p: string) => pages<S['TaskPage']>(tasks(p)),
  task: (p: string, t: string) => read<Task>(task(p, t)),
  attempts: (p: string, t: string) => pages<S['AttemptPage']>(task(p, t) + '/attempts'),
  save: (p: string, body: S['TaskFields'], base?: Task) =>
    base
      ? send<Task>(task(p, base.taskId), { method: 'PUT', body, revision: base.revision })
      : send<Task>(tasks(p), { method: 'POST', body }),
  remove: (t: Task) =>
    send<void>(task(t.projectId, t.taskId), { method: 'DELETE', revision: t.revision }),
  queue: (t: Task) =>
    send<Task>(task(t.projectId, t.taskId) + '/queue', {
      method: 'POST',
      body: { expectedRevision: t.revision },
    }),
  snapshot: (w: string) => read<S['Snapshot']>(worker(w) + '/snapshot'),
  attempt: (w: string, a: string) => read<S['Attempt']>(worker(w) + '/attempts/' + id(a)),
  session: (w: string, s: string) => read<S['Session']>(worker(w) + '/sessions/' + id(s)),
  report: (w: string, r: string) => read<S['Report']>(worker(w) + '/reports/' + id(r)),
  artifact: (w: string, a: string) => read<Blob>(worker(w) + '/artifacts/' + id(a) + '/content'),
  submit: (w: string, body: S['CommandRequest']) =>
    send<S['Command']>(worker(w) + '/commands', { method: 'POST', body }, undefined, (receipt) =>
      rememberCommand(w, receipt, body),
    ),
  command: async (w: string, c: string) => {
    const receipt = await read<S['Command']>(worker(w) + '/commands/' + id(c))
    rememberCommand(w, receipt, c)
    return receipt
  },
}
