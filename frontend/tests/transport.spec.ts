import { test, expect, type Page, type Route, type WebSocketRoute } from '@playwright/test'
import fixture from '../../contracts/fixtures/panel.json' with { type: 'json' }
import frames from '../../contracts/fixtures/live-stream.json' with { type: 'json' }
const host = 'http://127.0.0.1:5189'
const routes: Record<string, unknown> = {
  '/projects': fixture.ProjectPage,
  '/projects/site/tasks': fixture.TaskPage,
  '/projects/site/tasks/t7': fixture.TaskPage.items[0],
  '/projects/site/tasks/t7/attempts': fixture.AttemptPage,
  '/workers': fixture.WorkerPage,
  '/workers/w1/snapshot': fixture.Snapshot,
  '/workers/w1/attempts/a1': fixture.Attempt,
  '/workers/w1/sessions/s1': fixture.Session,
}
async function mock(p: Page) {
  await p.route('**/api/v1/**', (r) => {
    const path = new URL(r.request().url()).pathname.slice(7)
    return path in routes
      ? r.fulfill({ json: routes[path] })
      : r.fulfill({ status: 404, json: fixture.Problem })
  })
}
test('real mode · same origin, resume, hide, access revocation', async ({ page: p }) => {
  await mock(p)
  const cursors: string[] = []
  let closed = 0,
    ws: WebSocketRoute | undefined
  await p.routeWebSocket('**/api/v1/events', (socket) => {
    socket.onMessage((raw) => {
      const msg = JSON.parse(String(raw))
      expect(msg.type).toBe('subscribe')
      socket.send(JSON.stringify({ ...msg, type: 'ready' }))
      if (msg.scope.sessionId) {
        ws = socket
        cursors.push(msg.after)
        socket.onClose(() => {
          closed++
        })
        if (cursors.length === 1) socket.send(JSON.stringify(frames[2]))
        if (cursors.length === 2) socket.send(JSON.stringify(frames[3]))
      }
    })
  })
  await p.goto(host)
  await expect(p.getByText('Готовлю', { exact: true })).toBeVisible()
  await ws!.close({ code: 1012, reason: 'restart' })
  await expect(p.getByText('Готовлю отчёт', { exact: true })).toBeVisible()
  await expect(p.locator('[data-event=ev2]')).toHaveCount(1)
  expect(cursors).toEqual(['s10', 's11'])
  const count = closed
  await p.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect.poll(() => closed).toBeGreaterThan(count)
  await p.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect.poll(() => cursors).toEqual(['s10', 's11', 's12'])
  await ws!.close({ code: 4403, reason: 'denied' })
  await expect(p.getByText('Нет доступа к транскрипту')).toBeVisible()
  await expect(p.locator('[data-event]')).toHaveCount(0)
})
test('real mode · quoted revision and replay after 503 with no blind retry', async ({ page: p }) => {
  await mock(p)
  const writes: { key: string; match: string; body: string }[] = []
  await p.route('**/api/v1/projects/site/tasks/t7', (route) => {
    const req = route.request()
    if (req.method() !== 'PUT') return route.fallback()
    writes.push({
      key: req.headers()['idempotency-key'],
      match: req.headers()['if-match'],
      body: req.postData()!,
    })
    return writes.length === 1
      ? route.fulfill({ status: 503, json: { ...fixture.Problem, code: 'outcome_unknown' } })
      : route.fulfill({
          json: { ...fixture.TaskPage.items[0], revision: '5', fields: req.postDataJSON() },
        })
  })
  await p.routeWebSocket('**/api/v1/events', (ws) =>
    ws.onMessage((m) => ws.send(JSON.stringify({ ...JSON.parse(String(m)), type: 'ready' }))),
  )
  await p.goto(host)
  await p.getByLabel('Изменить', { exact: true }).click()
  await p.getByLabel('Описание').fill('Изменение')
  await p.getByRole('button', { name: 'Сохранить' }).click()
  await expect(p.getByRole('alert')).toContainText('Исход неизвестен')
  expect(writes.length).toBe(1)
  await p.reload()
  await expect(p.getByText(/Требуется сверка/)).toBeVisible()
  await p.getByLabel('Изменить', { exact: true }).click()
  await p.getByLabel('Описание').fill('Изменение')
  await p.getByRole('button', { name: 'Сохранить' }).click()
  await expect(p.getByRole('dialog')).toHaveCount(0)
  await expect(p.getByText(/Требуется сверка/)).toHaveCount(0)
  expect(writes[0].key).toBeTruthy()
  expect(writes[0].match).toBe('"4"')
  expect(writes).toEqual([writes[0], writes[0]])
})
test('real mode · no fallback to demo', async ({ page: p }) => {
  await p.route('**/api/v1/projects', (r) =>
    r.fulfill({ status: 403, json: { ...fixture.Problem, code: 'forbidden' } }),
  )
  await p.goto(host + '/?case=live')
  await expect(p.getByRole('alert')).toContainText('Нет доступа')
  await expect(p.getByText('Orbit Store')).toHaveCount(0)
})
test('reading an earlier event keeps its position across updates above and below it', async ({
  page: p,
}) => {
  await mock(p)
  const base = fixture.Session.lines[0]
  const lines = Array.from({ length: 60 }, (_, i) => ({
    ...base,
    position: String(i + 1),
    eventId: 'x' + i,
    text: 'Строка ' + i,
  }))
  await p.route('**/api/v1/workers/w1/sessions/s1', (r) =>
    r.fulfill({ json: { ...fixture.Session, lines } }),
  )
  let session: WebSocketRoute | undefined
  await p.routeWebSocket('**/api/v1/events', (ws) =>
    ws.onMessage((m) => {
      const msg = JSON.parse(String(m))
      if (msg.scope.sessionId) session = ws
      ws.send(JSON.stringify({ ...msg, type: 'ready' }))
    }),
  )
  await p.goto(host)
  await expect.poll(() => !!session).toBe(true)
  const log = p.getByRole('list', { name: 'Транскрипт' })
  await expect(log.locator('li').last()).toBeInViewport()
  await log.evaluate((el) => (el.scrollTop = el.scrollHeight / 2))
  await expect(p.getByRole('button', { name: 'К последнему' })).toBeVisible()
  const target = log.locator('[data-event=x32]')
  const top = await target.evaluate((el) => el.getBoundingClientRect().top)
  session!.send(
    JSON.stringify({
      ...frames[2],
      line: { ...lines[0], revision: '2', text: 'Значительно более длинное сообщение '.repeat(60) },
    }),
  )
  session!.send(
    JSON.stringify({ ...frames[3], line: { ...base, position: '61', text: 'Свежее сообщение' } }),
  )
  await expect(log.locator('li').last()).toContainText('Свежее сообщение')
  expect(Math.abs(top - (await target.evaluate((el) => el.getBoundingClientRect().top)))).toBeLessThan(2)
  await p.getByRole('button', { name: 'К последнему' }).click()
  await expect(log.locator('li').last()).toBeInViewport()
})

test('first task · Worker projection arrives after project event, then report and verified artifact', async ({
  page,
}) => {
  const content = Buffer.from('{"Demo":true}')
  const { createHash } = await import('node:crypto')
  const sha256 = createHash('sha256').update(content).digest('hex')
  const base = '/projects/site/tasks'
  let created = false,
    started = false,
    projected = false,
    sessionReady = false,
    finished = false
  let worker: WebSocketRoute | undefined, session: WebSocketRoute | undefined
  await page.routeWebSocket('**/api/v1/events', (ws) => {
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw))
      ws.send(JSON.stringify({ ...msg, type: 'ready' }))
      if (msg.scope.sessionId) session = ws
      else if (msg.scope.workerId) worker = ws
    })
  })
  const ready = { ...fixture.TaskPage.items[0], revision: '1' }
  await page.route('**/api/v1/**', (r) => {
    const req = r.request()
    const path = new URL(req.url()).pathname.slice(7)
    const json = (data: unknown, status = 200) => r.fulfill({ json: data, status })
    if (req.method() === 'POST') {
      expect(req.headers()['idempotency-key']).toBeTruthy()
      if (path === base) {
        created = true
        ready.fields = req.postDataJSON()
        return json(ready, 201)
      }
      expect(path).toBe(base + '/t7/queue')
      expect(req.postDataJSON()).toEqual({ expectedRevision: '1' })
      started = true
      return json({ ...ready, status: 'queued', revision: '2', generation: 1 })
    }
    const task = started ? { ...ready, status: 'running', revision: '3', generation: 1 } : ready
    const attempt = {
      ...fixture.Attempt,
      taskRevision: '2',
      ...(finished ? { status: 'completed', reportId: 'r1' } : {}),
    }
    if (path === base) return json({ ...fixture.TaskPage, items: created ? [task] : [] })
    if (path === base + '/t7') return json(task)
    if (path === base + '/t7/attempts')
      return json({ items: projected ? [attempt] : [], nextCursor: null })
    if (path === '/workers/w1/attempts/a1') return json(attempt)
    if (path === '/workers/w1/sessions/s1' && !sessionReady)
      return json({ ...fixture.Problem, code: 'not_found', message: 'not_found' }, 404)
    if (path === '/workers/w1/sessions/s1')
      return json({
        ...fixture.Session,
        lines: [
          {
            ...fixture.Session.lines[0],
            kind: 'message',
            eventId: 'message',
            text: finished ? 'DEMO: done' : 'DEMO: preparing a synthetic package',
            revision: finished ? '2' : '1',
            phase: finished ? 'complete' : 'streaming',
          },
        ],
      })
    if (path === '/workers/w1/reports/r1')
      return json({
        ...fixture.Report,
        artifacts: [
          {
            artifactId: 'ba1',
            name: 'fixture.json',
            sha256,
            sizeBytes: content.length,
            available: true,
          },
        ],
      })
    if (path === '/workers/w1/artifacts/ba1/content')
      return r.fulfill({ body: content, contentType: 'application/octet-stream' })
    return json(routes[path])
  })
  await page.goto(host)
  await expect(page.getByText('Добавьте первую задачу проекта')).toBeVisible()
  await expect(page.getByText('Home', { exact: true })).toBeVisible()
  await page.getByLabel('Новая задача', { exact: true }).click()
  await page.getByLabel('Название').fill('Новая карточка')
  await page.getByRole('button', { name: 'Создать задачу' }).click()
  await page.getByRole('button', { name: 'В очередь', exact: true }).click()
  await expect.poll(() => started && !!worker).toBe(true)
  await page.getByRole('button', { name: 'Живая сессия' }).click()
  await expect(page.getByText('Попыток пока нет')).toBeVisible()
  const changed = (resource: string, id: string, cursor: string) =>
    worker!.send(
      JSON.stringify({ type: 'worker.changed', scope: { workerId: 'w1' }, resource, id, cursor }),
    )
  projected = true
  changed('attempt', 'a1', 'w11')
  await expect(page.getByRole('alert')).toContainText('Данные пока недоступны')
  sessionReady = true
  changed('session', 's1', 'w12')
  await expect(page.getByText('DEMO: preparing a synthetic package')).toBeVisible()
  await expect.poll(() => !!session).toBe(true)
  finished = true
  changed('attempt', 'a1', 'w13')
  await expect(page.getByText('Архив сессии')).toBeVisible()
  await expect(page.locator('[data-event=message]')).toHaveText(/DEMO: done/)
  await page.getByRole('button', { name: 'Отчёт', exact: true }).click()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: /fixture.json/ }).click()
  expect((await download).suggestedFilename()).toBe('fixture.json')
})

test('report · local and terminal receipts cannot confirm external actions', async ({ page }) => {
  await mock(page)
  const attempt = { ...fixture.Attempt, status: 'completed', reportId: 'r1' }
  await page.route('**/tasks/t7/attempts', (r) =>
    r.fulfill({ json: { ...fixture.AttemptPage, items: [attempt] } }),
  )
  await page.route('**/workers/w1/attempts/a1', (r) => r.fulfill({ json: attempt }))
  await page.route('**/reports/r1', (r) =>
    r.fulfill({
      json: {
        ...fixture.Report,
        receipts: [
          { kind: 'other', operationId: 'store-a1', status: 'confirmed' },
          { kind: 'terminal', operationId: 'close-a1', status: 'confirmed' },
        ],
      },
    }),
  )
  await page.routeWebSocket('**/api/v1/events', (ws) =>
    ws.onMessage((m) => ws.send(JSON.stringify({ ...JSON.parse(String(m)), type: 'ready' }))),
  )
  await page.goto(host)
  await page.getByRole('button', { name: 'Отчёт', exact: true }).click()
  const external = page.getByRole('region', { name: 'Внешние действия' })
  await expect(external).toContainText('Нет внешних квитанций')
  await expect(external).toContainText('Доставка не подтверждена')
  await expect(external.getByText('Подтверждено')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Прочие квитанции' })).toContainText('store-a1')
  const task = page.getByRole('region', { name: 'Состояние задачи' })
  await expect(task).toContainText('close-a1')
  await expect(task).toContainText('К выполнению')
  await expect(task).toContainText('другого поколения')
})

test('report · reconnect replaces a preliminary report on a narrow screen, late replies cannot roll it back', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 780 })
  await mock(page)
  const draft = { ...fixture.Attempt, status: 'delivering', reportId: 'z-draft' }
  const final = { ...draft, status: 'completed', reportId: 'a-final' }
  const file = {
    artifactId: 'patch',
    name: 'package.patch',
    sha256: 'a'.repeat(64),
    sizeBytes: 128,
    available: false,
  }
  const report = { ...fixture.Report, reportId: draft.reportId, artifacts: [file] }
  const task = { ...fixture.Task, status: 'review', revision: '9' }
  let current = draft
  let card = task
  let lateAttempt: Route | undefined, lateReport: Route | undefined
  let reads = 0
  let worker: WebSocketRoute
  const cursors: string[] = []
  await page.routeWebSocket('**/api/v1/events', (ws) =>
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw))
      ws.send(JSON.stringify({ ...msg, type: 'ready' }))
      if (msg.scope.workerId && !msg.scope.sessionId) {
        worker = ws
        cursors.push(msg.after)
      }
    }),
  )
  await page.route('**/projects/site/tasks', (r) =>
    r.fulfill({ json: { ...fixture.TaskPage, items: [card] } }),
  )
  await page.route('**/tasks/t7', (r) => r.fulfill({ json: card }))
  await page.route('**/tasks/t7/attempts', (r) =>
    r.fulfill({ json: { ...fixture.AttemptPage, items: [current] } }),
  )
  await page.route('**/workers/w1/attempts/a1', (r) => {
    if (current === final && !lateAttempt) {
      lateAttempt = r
      return
    }
    return r.fulfill({ json: draft })
  })
  await page.route('**/reports/z-draft', (r) => {
    if (current === final) {
      lateReport = r
      return
    }
    return r.fulfill({ json: report })
  })
  await page.route('**/reports/a-final', (r) => {
    if (++reads === 1) return r.abort('failed')
    return r.fulfill({
      json: {
        ...report,
        reportId: final.reportId,
        receipts: [
          {
            kind: 'branch',
            operationId: 'op1',
            status: 'confirmed',
            evidence: 'commit-' + 'b'.repeat(64),
          },
          { kind: 'deploy', operationId: 'x'.repeat(128), status: 'pending' },
          { kind: 'terminal', operationId: 'close', status: 'unknown' },
        ],
      },
    })
  })
  await page.goto(host)
  await page.getByRole('button', { name: /Мобильная вёрстка/ }).click()
  await page.getByRole('button', { name: 'Отчёт', exact: true }).click()
  const external = page.getByRole('region', { name: 'Внешние действия' })
  const state = page.getByRole('region', { name: 'Состояние задачи' })
  const files = page.getByRole('region', { name: 'Файлы' })
  await expect(page.getByText('Предварительный отчёт · z-draft')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Проверка пакета' })).toContainText('Пройдена')
  await expect(external).toContainText('исход неизвестен')
  await expect(external.getByText('Подтверждено', { exact: true })).toHaveCount(0)
  await expect(state).toContainText('На проверке')
  await expect(state).toContainText('Нет квитанции')
  await expect(files).toContainText(file.sha256)
  await expect.poll(() => cursors).toEqual(['w10'])

  current = final
  card = { ...task, status: 'done', revision: '10' }
  await worker!.close({ code: 1012, reason: 'restart' })
  await expect.poll(() => cursors).toEqual(['w10', 'w10'])
  await expect(page.getByText('Отчёт · a-final')).toBeVisible()
  expect(reads).toBe(2)
  await expect(external).toContainText('Подтверждено')
  await expect(external).toContainText('Ожидание')
  await expect(external).not.toContainText('исход неизвестен')
  await expect(state).toContainText('Готово')
  await expect(state).toContainText('исход неизвестен')
  await expect(files).toContainText(file.sha256)
  await expect(files.getByRole('button', { name: /package.patch/ })).toBeDisabled()
  await lateAttempt!.fulfill({ json: draft })
  await lateReport!.fulfill({ json: report })

  // A stale snapshot after reset must not replace the completed attempt or task.
  current = draft
  card = task
  worker!.send(JSON.stringify({ type: 'reset', scope: { workerId: 'w1' }, reason: 'gap' }))
  await expect.poll(() => reads).toBeGreaterThan(2)
  await expect(page.getByText('Отчёт · a-final')).toBeVisible()
  await expect(page.getByLabel('Попытка', { exact: true }).locator('option:checked')).toContainText(
    'Завершена',
  )
  await expect(state).toContainText('Ревизия 10')
  await expect(external).toContainText('commit-')
  await expect(page.getByText(/z-draft/)).toHaveCount(0)
  for (const element of [page.locator('article'), external.locator('..'), external, files]) {
    expect(await element.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  }
})

test('unresolved command survives restart without blocking a different cancellation', async ({
  page: p,
}) => {
  await mock(p)
  await p.routeWebSocket('**/api/v1/events', (ws) =>
    ws.onMessage((m) => ws.send(JSON.stringify({ ...JSON.parse(String(m)), type: 'ready' }))),
  )
  const saved = new Map<string, object>()
  const writes: unknown[] = []
  const reads: string[] = []
  let worker = fixture.Snapshot.worker
  await p.route('**/api/v1/workers/w1/snapshot', (r) =>
    r.fulfill({ json: { ...fixture.Snapshot, worker } }),
  )
  await p.route('**/api/v1/workers/w1/commands**', (r) => {
    const req = r.request()
    if (req.method() === 'POST') {
      const request = req.postDataJSON()
      writes.push(request)
      const commandId = 'c' + writes.length
      const cmd = { ...fixture.Command, request, commandId, status: 'unknown' }
      saved.set(commandId, cmd)
      return r.fulfill({ status: 202, json: cmd })
    }
    const id = req.url().split('/').pop()!
    reads.push(id)
    return r.fulfill({ json: saved.get(id) })
  })
  await p.goto(host)
  const pause = p.getByRole('button', { name: 'Приостановить выдачу' })
  const cancel = p.getByRole('button', { name: 'Отменить попытку' })
  await pause.click()
  await expect(p.getByText(/Исход неизвестен.*c1/)).toBeVisible()
  await expect(pause).toBeDisabled()
  worker = { ...worker, epoch: 'boot8' }
  await p.reload()
  await expect(p.getByText(/c1.*Прежнее поколение/)).toBeVisible()
  await expect(cancel).toBeEnabled()
  await cancel.click()
  await p.getByRole('button', { name: 'Остановить', exact: true }).click()
  await expect(p.getByText(/Исход неизвестен.*c2/)).toBeVisible()
  reads.length = 0
  await p.reload()
  await expect(p.getByText(/c1.*Прежнее поколение/)).toBeVisible()
  await expect(p.getByText(/Исход неизвестен.*c2/)).toBeVisible()
  await expect(cancel).toBeDisabled()
  expect(new Set(reads)).toEqual(new Set(['c1', 'c2']))
  expect(writes).toEqual([
    { action: 'pause', expectedEpoch: 'boot7' },
    { action: 'cancelAttempt', expectedEpoch: 'boot8', attemptId: 'a1' },
  ])
})

test('legacy cancellation is scoped to its attempt and rejects a different epoch on readback', async ({
  page: p,
}) => {
  await mock(p)
  await p.routeWebSocket('**/api/v1/events', (ws) =>
    ws.onMessage((m) => ws.send(JSON.stringify({ ...JSON.parse(String(m)), type: 'ready' }))),
  )
  let epoch = 'boot6'
  const methods: string[] = []
  await p.route('**/api/v1/workers/w1/commands**', (r) => {
    methods.push(r.request().method())
    const request = { action: 'cancelAttempt', expectedEpoch: epoch, attemptId: 'earlier' }
    return r.fulfill({
      json: { ...fixture.Command, request, status: epoch === 'boot6' ? 'unknown' : 'applied' },
    })
  })
  await p.goto(host)
  await p.evaluate(() => localStorage.setItem('forge:api/workers/w1/commands', 'c42'))
  await p.reload()
  const cancel = p.getByRole('button', { name: 'Отменить попытку' })
  await expect(p.getByText(/c42.*earlier.*Прежнее поколение/)).toBeVisible()
  await expect(cancel).toBeEnabled()
  epoch = 'boot7'
  await p.reload()
  await expect(p.getByRole('alert')).toContainText('Изменилась цель команды')
  await expect(p.getByText('Применение подтверждено')).toHaveCount(0)
  await expect(cancel).toBeEnabled()
  expect(methods.every((method) => method === 'GET')).toBe(true)
})
