import { test, expect, type Page, type WebSocketRoute } from '@playwright/test'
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
