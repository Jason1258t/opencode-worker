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
  await dialog.getByText('Как подключить приватный репозиторий').click()
  await expect(dialog.getByRole('link', { name: 'Создать GitHub App' })).toHaveAttribute(
    'href',
    /public=false.*contents=write&pull_requests=write/,
  )
  await expect(dialog).toContainText('Client ID')
  await dialog.getByText('Как подключить приватный репозиторий').click()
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

const accesses = [
  { id: 'viewer', repository: input.repository, canPublish: false },
  { id: 'writer', repository: input.repository, canPublish: true },
]
const remote = { accessId: 'writer', remoteBranch: 'forge/website' }
test('repository · private access pins URL, protects read-only credentials and publishes only by choice', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 })
  const state = await setup(page)
  await page.route('**/api/v1/repository-profiles', (r) => {
    if (r.request().method() === 'GET')
      return r.fulfill({ json: { environments, accesses, items: state.items } })
    const body = r.request().postDataJSON()
    expect(body).toEqual({ ...input, ...remote })
    state.items = [{ ...profile, ...remote, revision: 1 }]
    state.projects.push('product')
    return r.fulfill({ json: state.items[0] })
  })
  await fill(page)
  const dialog = page.getByRole('dialog')
  await page.getByLabel('Доступ GitHub').selectOption('writer')
  await expect(page.getByLabel('Доставка')).toHaveValue('local')
  await expect(page.locator('input[name=repository]')).toHaveCount(0)
  await expect(dialog).toContainText(input.repository)
  await page.getByLabel('Доставка').selectOption('remote')
  await page.getByLabel('Удалённая ветка').fill('main')
  await connect(page).click()
  await expect(page.getByRole('alert')).toContainText('отдельную ветку')
  await page.getByLabel('Доступ GitHub').selectOption('viewer')
  await expect(page.getByLabel('Доставка')).toHaveCount(0)
  await expect(page.getByLabel('Удалённая ветка')).toHaveCount(0)
  await page.getByLabel('Доступ GitHub').selectOption('writer')
  await expect(page.getByLabel('Доставка')).toHaveValue('local')
  await page.getByLabel('Доставка').selectOption('remote')
  await page.getByLabel('Удалённая ветка').fill(remote.remoteBranch)
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await connect(page).click()
  await expect(projects(page)).toHaveValue('product')
  await button(page, 'Репозитории проектов').click()
  await expect(dialog).toContainText(remote.remoteBranch)
})

test('repository · edit preserves binding, recovers a lost reply and checks the new revision', async ({
  page,
}) => {
  const state = await setup(page)
  const initial = { ...profile, ...remote, projectId: 'old', revision: 4 }
  state.items = [initial]
  const expected = {
    ...input,
    ...remote,
    projectId: 'old',
    revision: 4,
    timeoutSeconds: 86,
    environment: 'web',
    route: 'front',
    check: 'lint',
    paths: ['web/index.html'],
  }
  await page.route('**/api/v1/repository-profiles', (r) => {
    const req = r.request()
    if (req.method() === 'GET')
      return r.fulfill({ json: { environments, accesses, items: state.items } })
    state.writes.push({ key: req.headers()['idempotency-key'], body: req.postDataJSON() })
    const count = state.writes.length
    state.items = [
      {
        ...initial,
        ...expected,
        revision: count === 1 ? 4 : 5,
        commit: count === 2 ? 'b'.repeat(40) : initial.commit,
      },
    ]
    return r.abort()
  })
  await button(page, 'Репозитории проектов').click()
  await button(page, 'Изменить настройки').click()
  await expect(page.getByLabel('Исходная ветка')).toHaveCount(0)
  await expect(page.getByLabel('Доставка')).toHaveCount(0)
  await expect(page.getByLabel('Разрешённые файлы')).toHaveValue(input.paths.join('\n'))
  await expect(page.getByLabel('Маршрут')).toHaveValue(input.route)
  await page.getByLabel('Среда').selectOption('web')
  await page.getByLabel('Тайм-аут, с').fill('86')
  await page.getByLabel('Разрешённые файлы').fill('web/index.html')
  for (let i = 1; i <= 2; i++) {
    await button(page, 'Сохранить настройки').click()
    await expect.poll(() => state.writes.length).toBe(i)
    await expect(page.getByRole('alert')).toContainText('Исход неизвестен')
  }
  await button(page, 'Сохранить настройки').click()
  await expect(page.getByRole('status')).toContainText('Настройки сохранены')
  await expect(page.getByRole('dialog')).toContainText('web/index.html')
  expect(state.writes).toEqual([
    { key: expect.any(String), body: expected },
    state.writes[0],
    state.writes[0],
  ])
  await button(page, 'Готово').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('repository · stale settings cannot overwrite a concurrent update', async ({ page }) => {
  const state = await setup(page)
  state.items = [{ ...profile, projectId: 'old', revision: 2 }]
  await page.route('**/api/v1/repository-profiles', (r) => {
    if (r.request().method() === 'GET') return r.fallback()
    expect(r.request().postDataJSON().revision).toBe(2)
    state.items = [{ ...profile, projectId: 'old', revision: 3, timeoutSeconds: 450 }]
    return r.fulfill({ status: 409, json: { code: 'state_conflict' } })
  })
  await button(page, 'Репозитории проектов').click()
  await button(page, 'Изменить настройки').click()
  await page.getByLabel('Тайм-аут, с').fill('80')
  await button(page, 'Сохранить настройки').click()
  await expect(page.getByRole('alert')).toContainText('версия настроек изменилась')
  await expect(button(page, 'Сохранить настройки')).toBeDisabled()
  await button(page, 'Отменить правки и перечитать профиль').click()
  await button(page, 'Изменить настройки').click()
  await expect(page.getByLabel('Тайм-аут, с')).toHaveValue('450')
})

test('repository · revoked route cannot silently select a new provider on edit', async ({ page }) => {
  const state = await setup(page)
  state.items = [{ ...profile, projectId: 'old', route: 'retired', revision: 4 }]
  await button(page, 'Репозитории проектов').click()
  await button(page, 'Изменить настройки').click()
  await expect(page.getByLabel('Маршрут')).toHaveValue('retired')
  await page.getByLabel('Тайм-аут, с').fill('120')
  await button(page, 'Сохранить настройки').click()
  await expect(page.getByRole('alert')).toContainText('Выберите доступную среду')
  expect(state.writes).toHaveLength(0)
})

test('repository · revoked publishing scope is visible before a new task', async ({ page }) => {
  const state = await setup(page)
  state.items = [{ ...profile, ...remote, projectId: 'old', revision: 2 }]
  await page.route('**/api/v1/repository-profiles', (r) =>
    r.fulfill({ json: { environments, accesses: accesses.map((a) => ({...a, canPublish: false})), items: state.items } }),
  )
  await button(page, 'Репозитории проектов').click()
  await expect(page.getByRole('alert')).toContainText('Публикация отключена')
  await expect(button(page, 'Изменить настройки')).toBeDisabled()
})
