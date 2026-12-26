import { test, expect, type Page } from '@playwright/test'
import type { Connection } from '../src/library'
const nav = (p: Page, name: string) => p.getByRole('button', { name, exact: true }).click()
async function create(p: Page) {
  await nav(p, 'Добавить подключение')
  await p.getByLabel('Название', { exact: true }).fill('Локальный шлюз')
  await p.getByLabel('Идентификатор').fill('local')
  await p.getByLabel('Модель', { exact: true }).fill('test-model')
  await p.getByLabel('Адрес API').fill('http://127.0.0.1:8080/v1')
  await p.getByLabel('Ссылка на ключ').fill('invalid-input')
  await expect(p.getByLabel('Ссылка на ключ')).toHaveValue('')
  await expect(p.getByRole('button', { name: 'Сохранить' })).toBeDisabled()
  await p.getByLabel('Ссылка на ключ').fill('env:FS_MODEL_DEMO')
  await expect(p.getByText('FS_MODEL_DEMO_BASE_URL', { exact: true })).toBeVisible()
  await nav(p, 'Сохранить')
}
test('demo · manage library and inspect distinct analytics sources on mobile', async ({ page: p }) => {
  await p.setViewportSize({ width: 375, height: 812 })
  await p.goto('/')
  await nav(p, 'Подключения')
  await p.getByRole('article', { name: 'Резервный шлюз' }).getByText('Проверить каталог').click()
  await expect(p.getByText(/Проверка не пройдена/)).toBeVisible()
  await create(p)
  const card = p.getByRole('article', { name: 'Локальный шлюз' })
  await card.getByRole('switch').click()
  await expect(card.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
  await card.getByText('Изменить').click()
  await p.getByLabel('Модель', { exact: true }).fill('new-model')
  await nav(p, 'Сохранить')
  await expect(card).toContainText('new-model')
  await p.reload()
  await nav(p, 'Подключения')
  await expect(card).toContainText('new-model')
  await card.getByRole('button', { name: /Удалить/ }).click()
  await nav(p, 'Подтвердить удаление')
  await expect(card).toHaveCount(0)
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
  await nav(p, 'Аналитика')
  await expect(p.getByText(/есть пропуски/)).toBeVisible()
  await p.getByLabel('Источник', { exact: true }).selectOption('replay')
  await expect(p.getByRole('table')).toContainText('atlas-mini')
  await expect(p.getByRole('table')).not.toContainText('forge-coder')
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
})
test('API · revision preconditions, catalog only, server compatibility and absent analytics', async ({
  page: p,
}) => {
  let items: Connection[] = []
  const writes: { method: string; revision?: string; key: string; body: unknown }[] = []
  await p.route('**/api/v1/**', (r) => {
    const req = r.request(),
      path = new URL(req.url()).pathname.slice(7)
    if (path === '/analytics') return r.fulfill({ status: 404, json: { code: 'not_found' } })
    if (path === '/connections') return r.fulfill({ json: { items } })
    if (!path.startsWith('/connections/local'))
      return r.fulfill({ json: { items: [], nextCursor: null } })
    const method = req.method(),
      body = req.postDataJSON()
    writes.push({
      method,
      revision: req.headers()['if-match'],
      key: req.headers()['idempotency-key'],
      body,
    })
    if (path.endsWith('/test'))
      return r.fulfill({ json: { ok: true, latencyMs: 47, detail: 'Доступен' } })
    if (method === 'DELETE') {
      items = []
      return r.fulfill({ status: 204 })
    }
    items = [{ ...body, id: 'local', revision: body.revision + 1, harnesses: ['opencode'] }]
    return r.fulfill({ json: items[0] })
  })
  await p.goto('http://127.0.0.1:5189')
  await nav(p, 'Подключения')
  await create(p)
  const tile = p.getByRole('article', { name: 'Локальный шлюз' })
  await expect(tile).toContainText('OpenCode')
  await expect(tile).not.toContainText('DeepSeek')
  await tile.getByRole('switch').click()
  await expect(tile.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
  await nav(p, 'Проверить каталог')
  await expect(tile).toContainText('47 мс')
  await nav(p, 'Удалить Локальный шлюз')
  await nav(p, 'Подтвердить удаление')
  await expect(tile).toHaveCount(0)
  expect(writes.map((x) => [x.method, x.revision])).toEqual([
    ['PUT', '"0"'],
    ['PUT', '"1"'],
    ['POST', undefined],
    ['DELETE', '"2"'],
  ])
  expect(writes[1].body).toEqual({
    name: 'Локальный шлюз',
    model: 'test-model',
    format: 'openai-chat',
    baseUrl: 'http://127.0.0.1:8080/v1',
    keyRef: 'env:FS_MODEL_DEMO',
    enabled: true,
    revision: 1,
  })
  expect(writes[2].body).toEqual({ revision: 2 })
  expect(new Set(writes.map((x) => x.key)).size).toBe(4)
  expect(writes.every((x) => !!x.key)).toBeTruthy()
  await nav(p, 'Аналитика')
  await expect(p.getByText('Модуль недоступен')).toBeVisible()
})

test('API · keep draft on conflict, reload latest revision, reconcile lost reply after restart', async ({
  page: p,
}) => {
  let item: Connection = {
    id: 'content',
    name: 'Gateway',
    model: 'old',
    baseUrl: 'https://demo.example/v1',
    keyRef: 'env:PRIMARY',
    format: 'openai-chat',
    harnesses: ['opencode'],
    revision: 1,
    enabled: false,
  }
  const keys: string[] = []
  await p.route('**/api/v1/**', (r) => {
    const req = r.request(),
      path = new URL(req.url()).pathname.slice(7)
    if (path === '/connections') return r.fulfill({ json: { items: [item] } })
    if (path !== '/connections/content') return r.fulfill({ json: { items: [], nextCursor: null } })
    keys.push(req.headers()['idempotency-key'])
    if (keys.length === 1) {
      item = { ...item, revision: 2, model: 'other-version' }
      return r.fulfill({
        status: 412,
        json: { code: 'revision_conflict', message: 'Версия изменилась' },
      })
    }
    expect(req.headers()['if-match']).toBe('"2"')
    expect(req.postDataJSON().revision).toBe(2)
    if (keys.length === 2) return r.abort()
    item = { ...item, revision: 3, model: req.postDataJSON().model }
    return r.fulfill({ json: item })
  })
  const edit = async () => {
    await nav(p, 'Подключения')
    await nav(p, 'Изменить')
    await p.getByLabel('Модель', { exact: true }).fill('my-draft')
    await nav(p, 'Сохранить')
  }
  await p.goto('http://127.0.0.1:5189')
  await edit()
  await nav(p, 'Перечитать настройки')
  await expect(p.getByRole('dialog')).toContainText('other-version')
  await expect(p.getByLabel('Модель', { exact: true })).toHaveValue('my-draft')
  await nav(p, 'Сохранить')
  await expect(p.getByText(/Исход неизвестен/)).toBeVisible()
  await p.reload()
  await expect(p.getByText(/Требуется сверка/)).toBeVisible()
  expect(keys.length).toBe(2)
  await edit()
  await expect(p.getByRole('article')).toContainText('my-draft')
  await expect(p.getByText(/Требуется сверка/)).toHaveCount(0)
  expect(keys[2]).toBe(keys[1])
  expect(keys[0]).not.toBe(keys[1])
})
test('library · accessible filters, editor and analytics', async ({ page }) => {
  const { AxeBuilder } = await import('@axe-core/playwright')
  await page.goto('/')
  await nav(page, 'Подключения')
  async function capture(name: string) {
    if (!process.env.CAPTURE) return
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(0, 0)
    await page.screenshot({ path: 'screenshots/' + name + '.png', animations: 'disabled' })
  }
  await expect(page.getByRole('article')).toHaveCount(3)
  await capture('connections')
  await page.getByLabel('Фильтр по harness').selectOption('codex')
  await expect(page.getByRole('article')).toHaveCount(1)
  for (const name of ['', 'Добавить подключение', 'Аналитика']) {
    if (name === 'Аналитика') await page.keyboard.press('Escape')
    if (name) await nav(page, name)
    if (name === 'Аналитика') await expect(page.getByRole('table')).toBeVisible()
    if (name === 'Аналитика') await capture('analytics')
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze()
    expect(result.violations.map((v) => v.id)).toEqual([])
  }
})

test('API · source gaps remain visible across filters and differ from missing token usage', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const row = {
    model: 'writer',
    harness: 'opencode',
    origin: 'live',
    requests: 1,
    calls: 1,
    errors: 0,
    ttftP95Ms: null,
    outputTokens: 7,
    passed: 0,
    failed: 0,
  }
  let summary: unknown = { items: [], incomplete: true }
  await page.route('**/api/v1/**', (route) =>
    route.fulfill({
      json: route.request().url().endsWith('/analytics') ? summary : { items: [], nextCursor: null },
    }),
  )
  await page.goto('http://127.0.0.1:5189')
  await nav(page, 'Аналитика')
  const warning = page.getByText('Данные могут быть неполными')
  await expect(warning).toBeVisible()
  await expect(page.getByText('Нет сохранённых наблюдений')).toBeVisible()
  await expect(page.getByText('Пока нет наблюдений')).toHaveCount(0)
  summary = { items: [row], incomplete: true }
  await nav(page, 'Обновить')
  await expect(page.getByRole('table')).toContainText('writer')
  await expect(warning).toBeVisible()
  await expect(page.getByText(/есть пропуски/)).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
  await page.getByLabel('Поиск модели').fill('other')
  await expect(page.getByText('Нет совпадений')).toBeVisible()
  await expect(warning).toBeVisible()
  await nav(page, 'Сбросить фильтры')
  summary = { items: [{ ...row, outputTokens: null }] }
  await nav(page, 'Обновить')
  await expect(page.getByText(/есть пропуски/)).toBeVisible()
  await expect(warning).toHaveCount(0)
})
