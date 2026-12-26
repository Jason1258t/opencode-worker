import { test, expect, type Page } from '@playwright/test'
import type { RepositoryProfile } from '../src/repository'

const environments = [
  { id: 'web', name: 'Веб', checks: ['lint'], routes: ['front'] },
  { id: 'go', name: 'Go', checks: ['build', 'test'], routes: ['quick', 'review'] },
]
const input = {
  projectId: 'product',
  repository: 'https://github.com/acme/product.git',
  branch: 'release-1.0.0',
  environment: 'go',
  check: 'test',
  route: 'review',
  paths: ['main.go', 'lib/test.go'],
  timeoutSeconds: 90,
}
const profile: RepositoryProfile = {
  ...input,
  state: 'ready',
  commit: 'a'.repeat(40),
  deliveryBranch: 'work',
}
const host = 'http://127.0.0.1:5189'
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
const connect = (p: Page) =>
  p.getByRole('dialog').getByRole('button', { name: 'Подключить репозиторий' })
const projects = (p: Page) => p.getByLabel('Проект', { exact: true })
async function setup(page: Page, empty = false) {
  const state = {
    projects: empty ? ([] as string[]) : ['old'],
    items: [] as RepositoryProfile[],
    reads: 0,
    writes: [] as { key: string; body: unknown }[],
  }
  await page.routeWebSocket('**/api/v1/events', (ws) =>
    ws.onMessage((m) => ws.send(JSON.stringify({ ...JSON.parse(String(m)), type: 'ready' }))),
  )
  await page.route('**/api/v1/**', (r) => {
    const req = r.request()
    const path = new URL(req.url()).pathname.slice(7)
    if (path === '/projects')
      return r.fulfill({
        json: {
          items: state.projects.map((projectId) => ({ projectId, name: projectId })),
          nextCursor: null,
        },
      })
    if (path === '/repository-profiles') {
      if (req.method() === 'POST') {
        state.writes.push({ key: req.headers()['idempotency-key'], body: req.postDataJSON() })
        return r.abort()
      }
      state.reads++
      return r.fulfill({ json: { environments, items: state.items } })
    }
    expect(['/workers', '/projects/old/tasks', '/projects/product/tasks']).toContain(path)
    return r.fulfill({ json: { items: [], cursor: 'p0', nextCursor: null } })
  })
  await page.goto(host)
  return state
}
async function fill(page: Page) {
  await button(page, 'Репозитории проектов').click()
  await page.getByLabel('ID проекта').fill(input.projectId)
  await page.getByLabel('Исходная ветка').fill(input.branch)
  await page.getByLabel('Репозиторий').fill(input.repository)
  await page.getByLabel('Среда').selectOption('go')
  await expect(page.getByLabel('Проверка приёмки')).toHaveValue('build')
  await expect(page.getByLabel('Маршрут')).toHaveValue('quick')
  await page.getByLabel('Проверка приёмки').selectOption('test')
  await page.getByLabel('Маршрут').selectOption('review')
  await page.getByLabel('Тайм-аут, с').fill('90')
  await page.getByLabel('Разрешённые файлы').fill(input.paths.join('\n'))
}
test('repository · mobile, confirmed profile, task scope and project switch', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  const state = await setup(page)
  await page.route('**/api/v1/repository-profiles', (r) => {
    if (r.request().method() === 'GET') return r.fallback()
    expect(r.request().postDataJSON()).toEqual(input)
    expect(r.request().headers()['idempotency-key']).toBeTruthy()
    state.items = [profile]
    state.projects.push('product')
    return r.fulfill({ json: profile })
  })
  await fill(page)
  const dialog = page.getByRole('dialog')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  if (process.env.CAPTURE) await page.screenshot({ path: 'test-results/repo.png' })
  await connect(page).click()
  await expect(projects(page)).toHaveValue('product')
  expect(state.reads).toEqual(2)
  await button(page, 'Репозитории проектов').click()
  await expect(dialog).toContainText(profile.commit)
  await expect(dialog).toContainText('release-1.0.0 → work')
  await expect(dialog).toContainText('lib/test.go')
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await button(page, 'Закрыть').click()
  await projects(page).selectOption('old')
  await button(page, 'Репозитории проектов').click()
  await expect(dialog).toContainText('нет привязки')
  await expect(dialog).not.toContainText(profile.commit)
  await button(page, 'Закрыть').click()
  await projects(page).selectOption('product')
  await button(page, 'Новая задача').click()
  await page.getByLabel('Название').fill('Проверка')
  await page.route('**/api/v1/projects/product/tasks', (r) =>
    r.fulfill({ status: 403, json: { code: 'forbidden' } }),
  )
  const request = page.waitForRequest((req) => req.method() === 'POST')
  await button(page, 'Создать задачу').click()
  expect((await request).url()).toBe(host + '/api/v1/projects/product/tasks')
})
test('repository · lost response, same intent after reload, GET recovery and delayed TaskService', async ({
  page,
}) => {
  const state = await setup(page, true)
  await fill(page)
  await connect(page).click()
  await expect(page.getByRole('alert')).toContainText('Исход неизвестен')
  expect(state.writes).toHaveLength(1)
  await page.reload()
  await fill(page)
  state.items = [profile]
  await connect(page).click()
  await expect(page.getByRole('alert')).toContainText('Обновите список проектов')
  expect(state.writes).toEqual([{ key: expect.any(String), body: input }, state.writes[0]])
  state.projects.push('product')
  await button(page, 'Повторить').click()
  await expect(projects(page)).toHaveValue('product')
  expect(state.writes).toHaveLength(2)
  await expect(page.getByText('Требуется сверка', { exact: false })).toHaveCount(0)
})
test('repository · disabled module, unsafe input and immutable conflict', async ({ page }) => {
  const state = await setup(page)
  await page.route(
    '**/api/v1/repository-profiles',
    (r) => r.fulfill({ status: 503, json: { code: 'unavailable' } }),
    { times: 1 },
  )
  await button(page, 'Репозитории проектов').click()
  await expect(page.getByRole('alert')).toContainText('Модуль репозиториев отключён')
  await button(page, 'Закрыть').click()
  await fill(page)
  await page.getByLabel('Репозиторий').fill('https://user@github.com/org/name')
  await connect(page).click()
  await expect(page.getByRole('alert')).toContainText('без логина')
  expect(state.writes).toHaveLength(0)
  await page.getByLabel('Репозиторий').fill('local:product')
  await page.route('**/api/v1/repository-profiles', (r) =>
    r.fulfill({ status: 409, json: { code: 'state_conflict' } }),
  )
  await connect(page).click()
  await expect(page.getByRole('alert')).toContainText('другими параметрами')
  await expect(projects(page)).toHaveValue('old')
})

test('repository · inconsistent readback cannot switch projects or discard the key', async ({
  page,
}) => {
  const state = await setup(page)
  const keys: string[] = []
  await page.route('**/api/v1/repository-profiles', (r) => {
    const req = r.request()
    if (req.method() === 'GET') return r.fallback()
    keys.push(req.headers()['idempotency-key'])
    state.items = keys.length === 1 ? [{ ...profile, commit: 'b'.repeat(40) }] : [profile]
    state.projects = ['old', 'product']
    return r.fulfill({ json: profile })
  })
  await fill(page)
  await connect(page).click()
  await expect(page.getByRole('alert')).toContainText('Исход неизвестен')
  await expect(projects(page)).toHaveValue('old')
  await connect(page).click()
  await expect(projects(page)).toHaveValue('product')
  expect(keys).toEqual([expect.any(String), keys[0]])
})
