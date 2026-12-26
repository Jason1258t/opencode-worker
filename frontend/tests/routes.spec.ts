import { test, expect, type Page } from '@playwright/test'
import type { Connection } from '../src/library'
import type { Route } from '../src/routeSettings'

const host = 'http://127.0.0.1:5189'
const btn = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
async function open(page: Page) {
  await page.goto(host)
  await btn(page, 'Подключения').click()
  await btn(page, 'Маршруты').click()
}
async function library(page: Page) {
  const first: Connection = {
    id: 'forge',
    name: 'Первый шлюз',
    format: 'openai-chat',
    model: 'model',
    baseUrl: 'https://forge.example/v1',
    harnesses: ['opencode', 'deepseek'],
    revision: 1,
    keyRef: 'env:PRIMARY',
    enabled: true,
  }
  const items: Connection[] = [
    first,
    {
      ...first,
      id: 'review',
      name: 'Ревью',
      format: 'anthropic-messages',
      baseUrl: 'https://review.example',
      harnesses: [...first.harnesses, 'claude-code'],
    },
    {
      ...first,
      id: 'reserve',
      name: 'Резерв',
      format: 'openai-responses',
      enabled: false,
      harnesses: [...first.harnesses, 'codex'],
    },
  ]
  items.push({ ...items[0], id: 'second', name: 'Второй шлюз', harnesses: ['opencode'] })
  await page.route('**/api/v1/**', (r) => {
    const path = new URL(r.request().url()).pathname.slice(7)
    if (path === '/connections') return r.fulfill({ json: { items } })
    expect(['/workers', '/projects']).toContain(path)
    return r.fulfill({ json: { items: [], nextCursor: null } })
  })
}

test('routes · ordered CRUD, four CLI, limits, explicit fallback and mobile layout', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 })
  await library(page)
  let items: Route[] = []
  const writes: { method: string; body: unknown; match: string; key: string }[] = []
  await page.route('**/api/v1/routes', (r) => r.fulfill({ json: { items } }))
  await page.route('**/api/v1/routes/contractor', (r) => {
    const req = r.request()
    const body = req.postDataJSON()
    writes.push({
      method: req.method(),
      body,
      match: req.headers()['if-match'],
      key: req.headers()['idempotency-key'],
    })
    if (req.method() === 'DELETE') {
      items = []
      return r.fulfill({ status: 204 })
    }
    items = [{ ...body, id: 'contractor', revision: (items[0]?.revision ?? 0) + 1 }]
    return r.fulfill({ json: items[0] })
  })
  await open(page)
  await btn(page, 'Добавить маршрут').click()
  const form = page.getByRole('dialog', { name: 'Новый маршрут' })
  const cli = form.getByRole('combobox', { name: 'Исполнитель', exact: true })
  const add = form.getByRole('combobox', { name: 'Добавить в цепочку', exact: true })
  const save = btn(page, 'Сохранить маршрут')
  const fallback = form.getByRole('checkbox', { name: 'Резерв при HTTP 429' })
  await expect(cli).toHaveValue('opencode')
  await form.getByLabel('ID маршрута').fill('contractor')
  await expect(save).toBeDisabled()
  for (const [harness, enabled] of [
    ['codex', ['reserve']],
    ['claude-code', ['review']],
    ['deepseek', ['forge', 'review', 'reserve']],
    ['opencode', ['forge', 'review', 'reserve', 'second']],
  ] as const) {
    await cli.selectOption(harness)
    expect(
      await add
        .locator('option:enabled')
        .evaluateAll((nodes) => nodes.map((el) => el.getAttribute('value'))),
    ).toEqual(enabled)
  }
  await add.selectOption('forge')
  await expect(fallback).toBeDisabled()
  await add.selectOption('review')
  await expect(fallback).toBeDisabled()
  await expect(form).toContainText('одного формата')
  await btn(page, 'Убрать · review').click()
  await add.selectOption('second')
  await btn(page, 'Выше · second').click()
  await expect(fallback).not.toBeChecked()
  await fallback.check()
  await cli.selectOption('deepseek')
  await expect(save).toBeDisabled()
  await expect(form.getByRole('alert')).toContainText('не поддерживает DeepSeek')
  await cli.selectOption('opencode')
  await form.getByLabel('Лимит вызовов').fill('10001')
  await expect(save).toBeDisabled()
  await form.getByLabel('Лимит вызовов').fill('12')
  await form.getByLabel('Тайм-аут, с').fill('45')
  expect(await form.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await save.click()
  const card = page.getByRole('article', { name: 'Маршрут contractor' })
  await expect(card).toContainText('Ревизия 1')
  await expect(card.getByRole('listitem').first()).toContainText('Второй шлюз')
  await expect(card).toContainText('Разрешён')
  expect(await page.getByRole('main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await btn(page, 'Изменить маршрут').click()
  await btn(page, 'Убрать · forge').click()
  await save.click()
  await expect(card).toContainText('Ревизия 2')
  await expect(card).toContainText('Запрещён')
  await btn(page, 'Удалить маршрут contractor').click()
  await btn(page, 'Подтвердить удаление').click()
  await expect(card).toHaveCount(0)
  expect(writes.map((x) => [x.method, x.match])).toEqual([
    ['PUT', '"0"'],
    ['PUT', '"1"'],
    ['DELETE', '"2"'],
  ])
  expect(writes[0].body).toEqual({
    harness: 'opencode',
    connections: ['second', 'forge'],
    maxCalls: 12,
    timeoutSeconds: 45,
    fallbackOnLimit: true,
  })
  expect(writes[1].body).not.toHaveProperty('revision')
  expect(writes[1].body).not.toHaveProperty('id')
  expect(writes[2].body).toBeNull()
  expect(new Set(writes.map((x) => x.key)).size).toBe(3)
  expect(writes.every((x) => !!x.key)).toBeTruthy()
})

test('routes · preserve draft on conflict, read back a lost reply and reuse the exact key', async ({
  page,
}) => {
  await library(page)
  let item: Route = {
    id: 'work',
    harness: 'opencode',
    connections: ['forge'],
    revision: 4,
    maxCalls: 3,
    timeoutSeconds: 30,
    fallbackOnLimit: false,
  }
  const writes: { body: string | null; key: string; revision: string }[] = []
  await page.route('**/api/v1/routes', (r) => r.fulfill({ json: { items: [item] } }))
  await page.route('**/api/v1/routes/work', (r) => {
    const req = r.request()
    writes.push({
      body: req.postData(),
      key: req.headers()['idempotency-key'],
      revision: req.headers()['if-match'],
    })
    if (writes.length === 1) {
      item = { ...item, revision: 5, maxCalls: 42 }
      return r.fulfill({ status: 412, json: { code: 'revision_conflict', message: 'Другая ревизия' } })
    }
    if (writes.length === 2) {
      item = { ...req.postDataJSON(), id: 'work', revision: 6 }
      return r.abort()
    }
    return r.fulfill({ json: item })
  })
  await open(page)
  await btn(page, 'Изменить маршрут').click()
  await page.getByLabel('Лимит вызовов').fill('13')
  const save = btn(page, 'Сохранить маршрут')
  await save.click()
  await btn(page, 'Перечитать маршрут').click()
  await expect(page.getByRole('dialog')).toContainText('42 POST')
  await expect(page.getByLabel('Лимит вызовов')).toHaveValue('13')
  await save.click()
  await expect(page.getByRole('alert')).toContainText('Исход неизвестен')
  await btn(page, 'Перечитать маршрут').click()
  await expect(page.getByRole('dialog')).toContainText('На сервере · v6')
  expect(writes.length).toBe(2)
  await btn(page, 'Повторить с тем же ключом').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(writes[1].revision).toBe('"5"')
  expect(writes[2]).toEqual(writes[1])
  expect(writes).toHaveLength(3)
  await expect(page.getByText(/Требуется сверка/)).toHaveCount(0)
})

test('routes · disabled connection, malformed receipt and reconciliation after reload', async ({
  page,
}) => {
  await library(page)
  const keys: string[] = []
  await page.route('**/api/v1/routes', (r) => r.fulfill({ json: { items: [] } }))
  await page.route('**/api/v1/routes/qa', (r) => {
    const req = r.request()
    keys.push(req.headers()['idempotency-key'])
    return r.fulfill({
      json: { ...req.postDataJSON(), revision: 1, id: keys.length === 1 ? 'foreign' : 'qa' },
    })
  })
  async function fill() {
    await open(page)
    await btn(page, 'Добавить маршрут').click()
    await page.getByLabel('ID маршрута').fill('qa')
    await page.getByRole('combobox', { name: 'Исполнитель', exact: true }).selectOption('codex')
    await page.getByRole('combobox', { name: 'Добавить в цепочку', exact: true }).selectOption('reserve')
    await expect(page.getByRole('listitem')).toContainText('Выключено')
  }
  await fill()
  const { AxeBuilder } = await import('@axe-core/playwright')
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expect(result.violations.map((v) => v.id)).toEqual([])
  await btn(page, 'Сохранить маршрут').click()
  await expect(page.getByRole('alert')).toContainText('Исход неизвестен')
  await page.reload()
  await expect(page.getByText(/Требуется сверка/)).toContainText('Маршрут · qa')
  expect(keys).toHaveLength(1)
  await fill()
  await btn(page, 'Сохранить маршрут').click()
  await expect(page.getByText(/Маршрут сохранён/)).toBeVisible()
  expect(keys).toEqual([keys[0], keys[0]])
})

test('routes · unavailable module, separate write access and lost delete receipt', async ({ page }) => {
  await library(page)
  let denied = true
  const keys: string[] = []
  let exists = true
  await page.route('**/api/v1/routes', (r) => {
    if (denied) return r.fulfill({ status: 404, json: { code: 'not_found' } })
    const item = {
      id: 'work',
      revision: 1,
      connections: ['gone'],
      harness: 'opencode',
      maxCalls: 4,
      timeoutSeconds: 20,
      fallbackOnLimit: false,
    }
    return r.fulfill({ json: { items: exists ? [item] : [] } })
  })
  await page.route('**/api/v1/routes/work', (r) => {
    expect(r.request().method()).toBe('DELETE')
    keys.push(r.request().headers()['idempotency-key'])
    if (keys.length === 1) return r.fulfill({ status: 403, json: { code: 'forbidden' } })
    exists = false
    if (keys.length === 2) return r.abort()
    return r.fulfill({ status: 204 })
  })
  await open(page)
  await expect(page.getByRole('alert')).toContainText('Модуль недоступен')
  denied = false
  await btn(page, 'Повторить').click()
  await expect(page.getByRole('article')).toContainText('Нет в библиотеке')
  await btn(page, 'Удалить маршрут work').click()
  await btn(page, 'Подтвердить удаление').click()
  await expect(page.getByRole('alert')).toContainText('Нет доступа')
  await btn(page, 'Перечитать маршруты').click()
  await btn(page, 'Удалить маршрут work').click()
  await btn(page, 'Подтвердить удаление').click()
  await expect(page.getByRole('alert')).toContainText('Исход неизвестен')
  expect(keys).toHaveLength(2)
  await btn(page, 'Повторить с тем же ключом').click()
  await expect(page.getByText('Маршрутов пока нет')).toBeVisible()
  expect(keys[2]).toBe(keys[1])
  expect(keys[0]).not.toBe(keys[1])
})
