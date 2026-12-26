import type { Route } from './routeSettings'
import { demoOffice } from './demoOffice'
import {
  seedChecks,
  seedLibrary,
  demoMatrix,
  routeLibrary,
  operatorRoutes,
  observations,
} from './demoLibrary'
import fixture from '../../contracts/fixtures/panel.json'
import live from '../../contracts/fixtures/live-stream.json'
import {
  Problem,
  type Attempt,
  type Line,
  type S,
  type Task,
  type Transport,
  type Worker,
} from './types'

const sample = fixture as unknown as { [K in keyof typeof fixture]: S[K] }
const fail = (code: string, message: string): never => {
  throw new Problem(code, message)
}
const missing = () => fail('not_found', 'Объект не найден')
const now = () => new Date().toISOString()
const next = (s: string) => String(BigInt(s) + 1n)
const file = 'Orbit Store\nVitest: 18 passed\nPlaywright: 4 passed\n'
const artifact = {
  artifactId: 'tests',
  name: 'test-results.txt',
  sizeBytes: 51,
  sha256: 'cf1a0d99d523ebd33c88c5fd7e4ca6bfbce040ec28cda080445c177a2c6e3ef2',
  available: true,
}
export const projects = [{ projectId: 'orbit', name: 'Orbit Store' }, ...sample.ProjectPage.items]
const page = <T>(items: T[]) => ({ items, nextCursor: null })
function seed(empty: boolean) {
  const card = (
    n: number,
    title: string,
    status: Task['status'],
    description: string,
    criteria: string[],
    dependsOn: string[] = [],
  ): Task => ({
    taskId: 'FS-' + n,
    projectId: 'orbit',
    generation: status === 'pending' ? 0 : n === 128 ? 2 : 1,
    revision: n === 128 ? '8' : '5',
    status,
    fields: { title, description, criteria, dependsOn },
  })
  const tasks: Task[] = [
    card(
      128,
      'Добавить поиск по каталогу',
      'running',
      'Реализовать быстрый поиск по названию и артикулу товара. Показывать результаты без перезагрузки страницы.',
      [
        'Запрос отправляется после паузы в 300 мс',
        'Устаревший ответ не меняет выдачу',
        'Поиск доступен с клавиатуры',
      ],
      ['FS-120'],
    ),
    card(127, 'Обновить страницу товара', 'running', 'Собрать новую галерею и блок характеристик.', [
      'Навигация стрелками',
      'Поддержка сенсорного ввода',
    ]),
    card(126, 'Кэширование изображений', 'queued', 'Повторно использовать загруженные миниатюры.', [
      'Проверить срок хранения кэша',
    ]),
    card(125, 'Тесты для корзины', 'queued', 'Покрыть сценарии изменения количества товаров.', [
      'Проверить удаление последней позиции',
    ]),
    card(124, 'Фильтры по цене и бренду', 'pending', 'Сохранять выбранный диапазон в адресной строке.', [
      'Восстановить фильтры после обновления',
    ]),
    card(123, 'Тёмная тема оформления', 'pending', 'Добавить переключение темы в настройки.', [
      'Учитывать системную тему',
    ]),
    card(
      122,
      'Проверка оформления заказа',
      'blocked',
      'Проверить оформление заказа с купоном.',
      ['Проверить итоговую сумму'],
      ['FS-125'],
    ),
    card(121, 'Мобильное меню', 'review', 'Упростить навигацию в мобильном меню.', [
      'Проверка на 360 px',
    ]),
    card(120, 'API каталога товаров', 'done', 'Выдача товаров с пагинацией и поиском.', [
      'Проверить ответ при пустом запросе',
    ]),
    ...sample.TaskPage.items,
  ]
  const workers: Worker[] = empty
    ? []
    : ['Ember', 'Flux', 'Iris'].map((name, i) => ({
        ...sample.Snapshot.worker,
        name,
        workerId: 'w' + (i + 1),
        observedAt: now(),
        active: i === 2 ? 0 : 1,
        queued: i === 2 ? 0 : 1,
        eventsOnline: i !== 2,
        paused: i === 2,
        actions: i === 2 ? ['resume'] : ['pause', 'cancelAttempt'],
      }))
  const attempts: Attempt[] = [
    ['128', '2', 'running', 'w1'],
    ['128', '1', 'failed', 'w1'],
    ['127', '1', 'running', 'w2'],
    ['121', '1', 'completed', 'w3'],
    ['120', '1', 'completed', 'w1'],
  ].map(([n, g, status, workerId]) => ({
    ...sample.Attempt,
    workerId,
    projectId: 'orbit',
    taskId: 'FS-' + n,
    taskRevision: n === '128' && g === '2' ? '7' : '3',
    generation: +g,
    attemptId: 'a' + n + g,
    sessionIds: ['s' + n + g],
    status: status as Attempt['status'],
    reportId: status === 'running' ? null : 'r' + n + g,
  }))
  if (empty) {
    for (const task of tasks) if (task.status === 'running') task.status = 'queued'
    attempts.splice(0, attempts.length, ...attempts.filter((a) => a.status !== 'running'))
  }
  const connections = seedLibrary()
  return {
    tasks,
    workers,
    attempts,
    connections,
    checks: seedChecks(connections),
    routes: [] as Route[],
    seq: 10,
    changes: [] as {
      seq: number
      projectId: string
      taskId: string
      revision: string
      change: 'upsert' | 'delete'
    }[],
    commands: [] as S['Command'][],
    results: {} as Record<string, { signature: string; result: unknown }>,
  }
}
function line(n: number, kind: Line['kind'], text: string, extra: Partial<Line> = {}): Line {
  return {
    eventId: 'ev' + n,
    position: String(n),
    revision: '1',
    phase: 'complete',
    at: new Date(Date.UTC(2026, 11, 25, 11, 32, n * 17)).toISOString(),
    kind,
    text,
    ...extra,
  }
}
function history(a: Attempt): Line[] {
  if (a.status === 'cancelled') return [line(1, 'status', 'Попытка отменена')]
  if (a.status === 'failed')
    return [
      line(1, 'message', 'Проверяю порядок ответов при быстром вводе.'),
      line(2, 'tool', 'npm test -- search\n1 failed, 12 passed', { phase: 'failed' }),
      line(3, 'error', 'Устаревший ответ заменил свежие результаты.'),
    ]
  if (a.status === 'completed')
    return [
      line(1, 'message', 'Изменения готовы к проверке.'),
      line(2, 'tool', 'npm run test\n18 passed'),
      line(3, 'status', 'Пакет проверен'),
    ]
  if (a.workerId === 'w2')
    return [
      line(1, 'message', 'Проверяю управление галереей с клавиатуры.', {
        agent: 'Flux',
        model: 'GPT-5',
      }),
      line(2, 'tool', 'npm test -- gallery', { phase: 'streaming' }),
    ]
  const agent = { agent: 'Ember', model: 'Claude Sonnet 4.5' }
  return [
    line(
      1,
      'message',
      'Изучу структуру каталога и существующий API, чтобы добавить поиск без лишних запросов.',
      { ...agent, inputTokens: 2340, outputTokens: 368 },
    ),
    line(
      2,
      'tool',
      'Чтение  src/pages/Catalog.tsx\nexport function Catalog() {\n  const products = useProducts()\n  return <ProductGrid items={products} />\n}',
    ),
    line(
      3,
      'tool',
      'Чтение  src/api/products.ts\nexport const getProducts = (params: ProductQuery) => client.get("/products", { params })',
    ),
    line(
      4,
      'message',
      'API уже поддерживает параметр `search`. Добавлю поле поиска с задержкой в `300 мс` и отменой предыдущего запроса.',
      { ...agent, inputTokens: 6080, outputTokens: 1456 },
    ),
    line(
      5,
      'tool',
      'Изменение  src/pages/Catalog.tsx\n- const products = useProducts()\n+ const [query, setQuery] = useState("")\n+ const search = useDebounce(query, 300)\n+ const products = useProducts({ search })',
    ),
    line(
      6,
      'tool',
      'Создание  src/hooks/useDebounce.ts\n+ export function useDebounce(value: string, ms: number) {\n+   const [result, setResult] = useState(value)\n+   useEffect(() => {\n+     const timer = setTimeout(() => setResult(value), ms)\n+     return () => clearTimeout(timer)\n+   }, [value, ms])\n+   return result\n+ }',
    ),
    line(
      7,
      'message',
      'Поиск подключён. Запускаю тесты для проверки фильтрации и быстрого ввода.',
      agent,
    ),
    line(8, 'tool', 'npm run test -- catalog\nRUN  src/pages/Catalog.test.tsx', { phase: 'streaming' }),
  ]
}
export function createDemo(
  scenario = new URLSearchParams(location.search).get('case') ?? 'live',
): Transport {
  const slot = 'forge:demo:v1:' + scenario
  const load = (): ReturnType<typeof seed> =>
    JSON.parse(localStorage.getItem(slot) ?? 'null') ?? seed(scenario === 'empty')
  let db = load()
  const save = () => {
    db.seq++
    localStorage.setItem(slot, JSON.stringify(db))
  }
  if (!localStorage.getItem(slot)) save()
  let conflict = scenario === 'conflict',
    gap = scenario === 'gap',
    lost = scenario === 'lost'
  const streams = new Map<string, S['Session']>()
  const find = (w: string) => db.workers.find((x) => x.workerId === w) ?? missing()
  function record({ projectId, taskId, revision }: Task, change: 'upsert' | 'delete' = 'upsert') {
    db.changes = [...(db.changes ?? []), { seq: db.seq + 1, projectId, taskId, revision, change }].slice(
      -100,
    )
  }
  function settle() {
    for (const c of db.commands) {
      if (c.status !== 'pending' && c.status !== 'accepted') continue
      const age = Date.now() - Date.parse(c.expiresAt) + 30000
      if (age < 700 || (age < 2100 && c.status === 'accepted')) continue
      c.updatedAt = now()
      if (age < 2100) c.status = 'accepted'
      else {
        const w = find(c.workerId),
          r = c.request
        c.status = 'applied'
        if (r.action === 'cancelAttempt') {
          const a =
            db.attempts.find((a) => a.workerId === w.workerId && a.attemptId === r.attemptId) ??
            missing()
          a.status = 'cancelled'
          w.active--
          const t =
            db.tasks.find((t) => t.taskId === a.taskId && t.projectId === a.projectId) ?? missing()
          t.status = 'cancelled'
          t.revision = next(t.revision)
          record(t)
          streams.delete(a.sessionIds[0])
        } else {
          w.paused = r.action === 'pause'
          w.actions = [w.paused ? 'resume' : 'pause', ...(w.active ? ['cancelAttempt' as const] : [])]
        }
        w.revision = next(w.revision)
        w.observedAt = now()
      }
      save()
    }
  }
  function validate(t: Task) {
    const deps = t.fields.dependsOn
    const seen = new Set<string>()
    function walk(d: string) {
      if (d === t.taskId) fail('invalid_dependency', 'Циклическая зависимость')
      if (seen.has(d)) return
      seen.add(d)
      const child = db.tasks.find((x) => x.projectId === t.projectId && x.taskId === d) ?? missing()
      child.fields.dependsOn.forEach(walk)
    }
    deps.forEach(walk)
  }
  function route(path: string, write?: Parameters<Transport['request']>[1]) {
    const [, kind, p, resource, t, action] = path.split('/')
    if (kind === 'routes')
      return operatorRoutes((db.routes ??= []), (db.connections ??= seedLibrary()), p, write)
    if (kind === 'model-matrix' && !write)
      return demoMatrix((db.connections ??= seedLibrary()), (db.checks ??= []))
    if (kind === 'connections')
      return routeLibrary((db.connections ??= seedLibrary()), (db.checks ??= []), p, resource, write)
    if (kind === 'operations' && !write) return demoOffice(scenario === 'empty')
    if (kind === 'analytics') return { items: observations }
    if (kind === 'projects') {
      if (!p) return page(projects)
      if (!projects.some((x) => x.projectId === p)) return missing()
      const tasks = db.tasks.filter((x) => x.projectId === p)
      if (!t) {
        if (!write)
          return {
            ...page(tasks.sort((a, b) => a.taskId.localeCompare(b.taskId))),
            cursor: 'p' + db.seq,
          }
        const entry: Task = {
          projectId: p,
          taskId: 'FS-' + (130 + db.seq),
          revision: '1',
          generation: 0,
          status: 'pending',
          fields: write.body as S['TaskFields'],
        }
        validate(entry)
        db.tasks.push(entry)
        record(entry)
        return entry
      }
      const item = tasks.find((x) => x.taskId === t) ?? missing()
      if (action === 'attempts')
        return page(db.attempts.filter((x) => x.taskId === t && x.projectId === p))
      if (!write) return item
      if (conflict && write.method === 'PUT') {
        conflict = false
        item.revision = next(item.revision)
        item.fields.description += ' Правка из другой вкладки.'
        record(item)
        save()
      }
      if (
        (action === 'queue' ? (write.body as S['QueueRequest']).expectedRevision : write.revision) !==
        item.revision
      )
        fail('revision_conflict', sample.Problem.message)
      if (item.status === 'running') fail('state_conflict', 'У задачи есть активная попытка')
      if (write.method === 'DELETE') {
        if (tasks.some((x) => x.fields.dependsOn.includes(t)))
          fail('invalid_dependency', 'На эту задачу ссылаются другие карточки')
        record({ ...item, revision: next(item.revision) }, 'delete')
        db.tasks.splice(db.tasks.indexOf(item), 1)
        return
      }
      if (action === 'queue') {
        if (!['pending', 'failed'].includes(item.status)) fail('state_conflict', 'Постановка недоступна')
        item.generation++
        item.status = item.fields.dependsOn.every((d) =>
          tasks.some((x) => x.taskId === d && x.status === 'done'),
        )
          ? 'queued'
          : 'blocked'
      } else {
        item.fields = write.body as S['TaskFields']
        validate(item)
      }
      item.revision = next(item.revision)
      record(item)
      return item
    }
    if (!p) return page(db.workers)
    const worker = find(p)
    if (resource === 'snapshot')
      return {
        worker,
        cursor: 'w' + db.seq,
        modules: [{ id: 'runner', name: 'Contractor', version: '1.0.0', health: 'ready' }],
        metrics: {
          windowStart: sample.Snapshot.worker.observedAt,
          windowEnd: worker.observedAt,
          completedAttempts: 9,
          verifiedAttempts: 7,
          logicalRequests: 56,
          observedPhysicalCalls: null,
          inputTokens: 33420,
          outputTokens: null,
          complete: false,
        },
      }
    if (resource === 'commands') {
      if (t) return db.commands.find((c) => c.workerId === p && c.commandId === t) ?? missing()
      const request = write?.body as S['CommandRequest']
      if (worker.epoch !== request.expectedEpoch) fail('stale_epoch', 'Поколение сменилось')
      if (!worker.actions.includes(request.action) || !worker.controlOnline)
        fail('state_conflict', 'Команда недоступна')
      if (
        request.action === 'cancelAttempt' &&
        !db.attempts.some(
          (a) => a.workerId === p && a.attemptId === request.attemptId && a.status === 'running',
        )
      )
        return missing()
      const cmd: S['Command'] = {
        commandId: 'c' + db.seq,
        workerId: p,
        status: 'pending',
        request,
        updatedAt: now(),
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      }
      db.commands.push(cmd)
      return cmd
    }
    if (resource === 'artifacts' && t === 'tests') return new Blob([file])
    const a =
      db.attempts.find(
        (x) =>
          x.workerId === p &&
          (resource === 'sessions'
            ? x.sessionIds.includes(t)
            : resource === 'reports'
              ? x.reportId === t
              : x.attemptId === t),
      ) ?? missing()
    if (resource === 'attempts') return a
    if (resource === 'reports') {
      const ok = a.status === 'completed'
      return {
        ...sample.Report,
        reportId: t,
        attemptId: a.attemptId,
        packageId: 'pkg-' + t,
        verification: ok ? 'passed' : 'failed',
        summary: ok
          ? 'Прошли 18 модульных и 4 браузерных теста.'
          : 'Проверка порядка ответов не прошла. Публикация остановлена.',
        receipts: ok
          ? [
              {
                operationId: 'op2',
                kind: 'branch',
                status: 'confirmed',
                evidence: 'feature/' + a.taskId + ' · 42fbc19',
              },
              { operationId: 'op3', kind: 'pr', status: 'confirmed', evidence: 'PR #42' },
              { operationId: 'op4', kind: 'deploy', status: 'unknown' },
            ]
          : sample.Report.receipts,
        artifacts: ok
          ? [artifact]
          : [{ ...artifact, available: false, name: 'trace.zip', artifactId: 'trace' }],
      }
    }
    if (scenario === 'denied') fail('forbidden', 'Нет доступа к транскрипту')
    if (!streams.has(t)) {
      const lines = history(a)
      if (scenario === 'long')
        lines.unshift(
          ...Array.from({ length: 92 }, (_, i) => ({
            ...line(i + 1, 'status', 'Событие ' + (i + 1)),
            eventId: 'older' + i,
          })),
        )
      if (scenario === 'long') lines.forEach((l, i) => (l.position = String(i + 1)))
      streams.set(t, {
        ...sample.Session,
        sessionId: t,
        attemptId: a.attemptId,
        lines,
        truncated: scenario === 'long',
      })
    }
    return streams.get(t)
  }
  return {
    async request(path, write, key) {
      db = load()
      settle()
      const signature = JSON.stringify([path, write])
      if (key && db.results[key]) {
        const prev = db.results[key]
        if (prev.signature !== signature) fail('idempotency_conflict', 'Ключ уже использован')
        if (path.startsWith('/workers/') && path.endsWith('/commands'))
          return db.commands.find((c) => c.commandId === (prev.result as S['Command']).commandId)
        return prev.result
      }
      const result = route(path, write)
      if (key) {
        db.results[key] = { signature, result }
        save()
        if (lost) {
          lost = false
          throw new Error('lost')
        }
      }
      return structuredClone(result)
    },
    listen(scope, after, emit) {
      let seq = Number(after.slice(1))
      const timers: number[] = []
      const later = (ms: number, f: () => void) => timers.push(window.setTimeout(f, ms))
      later(60, () => emit({ type: 'ready', scope, after }))
      if ('sessionId' in scope && scope.sessionId) {
        const session = streams.get(scope.sessionId)!
        const last = session.lines.at(-1)!
        if (gap)
          later(1300, () => {
            gap = false
            session.lines = [line(9, 'status', 'Пропуск восполнен из снимка')]
            session.truncated = true
            session.cursor = 's20'
            emit({ type: 'reset', scope, reason: 'gap' })
          })
        else if (last.phase === 'streaming' && ['ev8', 'answer'].includes(last.eventId)) {
          const update = (l: Line, cursor: string) => {
            session.cursor = cursor
            session.lines = session.lines.filter((x) => x.eventId !== l.eventId).concat(l)
            emit({ type: 'session.line', scope, cursor, line: l })
          }
          const rev = scenario === 'versions'
          const first = rev
            ? { ...(live[2].line as Line), eventId: 'answer', position: '9', inputTokens: 125 }
            : last
          if (rev && after !== 's11') later(150, () => update(first, 's11'))
          later(rev ? 1800 : 14000, () => {
            const replacement = rev
              ? { ...first, ...(live[3].line as Line), eventId: 'answer', position: '9' }
              : { ...last, revision: '2', text: last.text + '\n✓ 18 passed', phase: 'complete' as const }
            update(replacement, 's12')
            if (!rev)
              update(
                line(session.lines.length + 1, 'tool', 'npx playwright test search.spec.ts', {
                  phase: 'streaming',
                }),
                's13',
              )
          })
        }
      } else {
        const tick = window.setInterval(() => {
          const current = load()
          if (current.seq === seq) return
          if ('projectId' in scope) {
            if (current.seq < seq || current.seq - seq > 100)
              emit({ type: 'reset', scope, reason: 'gap' })
            else
              for (const event of current.changes ?? []) {
                if (event.seq > seq && event.projectId === scope.projectId) {
                  const { taskId, revision, change } = event
                  emit({
                    type: 'task.changed',
                    scope,
                    taskId,
                    revision,
                    change,
                    cursor: 'p' + event.seq,
                  })
                }
              }
          } else
            emit({
              type: 'worker.changed',
              scope,
              resource: 'snapshot',
              id: scope.workerId,
              cursor: 'w' + current.seq,
            })
          seq = current.seq
        }, 500)
        timers.push(tick)
      }
      return () => timers.forEach(clearTimeout)
    },
  }
}
