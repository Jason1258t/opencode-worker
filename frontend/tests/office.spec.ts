import { test, expect, type Page } from '@playwright/test'
import { AxeBuilder } from '@axe-core/playwright'
import type { Operations } from '../src/operations'
const open = (page: Page) => page.getByRole('button', { name: 'Офис', exact: true }).click()
const table = (page: Page) => page.getByRole('table', { name: 'Реестр ордеров' })
async function shot(page: Page, name: string) {
  if (!process.env.CAPTURE) return
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(0, 0)
  await page.screenshot({ path: 'screenshots/' + name + '.png', animations: 'disabled' })
}

test('office · inspect demo, filter orders, search policies and follow ordered fallback', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1080 })
  await page.goto('/')
  await open(page)
  await expect(table(page)).toContainText('Срок истёк')
  await expect(page.getByRole('list', { name: 'Маршрут development' }).getByRole('listitem')).toHaveText(
    ['OpenCode', 'forge', 'reserve'],
  )
  await expect(page.getByRole('region', { name: 'Модули' })).toContainText('Выключен')
  await shot(page, 'office')
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expect(result.violations.map((v) => v.id)).toEqual([])
  await page.getByLabel('Вид ордера').selectOption('delivery')
  await page.getByLabel('Состояние ордера').selectOption('unknown')
  await expect(table(page).locator('tbody tr')).toHaveCount(1)
  await expect(table(page)).toContainText('Исход неизвестен')
  await page.getByLabel('Состояние ордера').selectOption('running')
  await expect(page.getByText('Нет подходящих ордеров')).toBeVisible()
  await page.getByRole('button', { name: 'Сбросить', exact: true }).click()
  await page.keyboard.press('/')
  const search = page.getByRole('searchbox', { name: 'Поиск по офису' })
  await expect(search).toBeFocused()
  await search.fill('cache-tests')
  await expect(page.getByRole('region', { name: 'Политики назначения' })).toContainText('Кеши')
  await expect(table(page)).toHaveCount(0)
  await search.fill('missing')
  await expect(page.getByText('Нет совпадений')).toBeVisible()
  await page.getByRole('button', { name: 'Очистить', exact: true }).click()
  await page.setViewportSize({ width: 320, height: 820 })
  await expect(table(page)).toBeVisible()
  for (const locator of [page.locator('header nav'), page.locator('main'), table(page)]) {
    expect(await locator.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  }
  await shot(page, 'office-mobile')
  await page.goto('/?case=empty')
  await open(page)
  await expect(page.getByText('Сводка пока пуста')).toBeVisible()
})
test('office · read-only API, missing module, invalid snapshot, recovery and refresh', async ({
  page,
}) => {
  const snapshot: Operations = {
    generatedAt: '2026-12-20T19:22:13Z',
    projectId: 'external-project',
    orders: [
      {
        id: 'ext-order',
        target: 'target-x',
        kind: 'audit',
        state: 'deferred',
        deadline: '2026-12-21T06:00:00Z',
      },
    ],
    routes: [{ id: 'single', harness: 'custom', fallbackOnLimit: false, connections: ['one'] }],
    modules: [],
    policies: [{ kind: 'destinations', targets: [] }],
  }
  const requests: string[] = []
  await page.route('**/api/v1/**', (r) => {
    const req = r.request()
    if (!req.url().endsWith('/api/v1/operations'))
      return r.fulfill({ json: { items: [], nextCursor: null } })
    requests.push(req.method())
    if (requests.length === 1)
      return r.fulfill({
        status: 503,
        json: { code: 'unavailable', message: 'unavailable', retryable: false },
      })
    if (requests.length === 2) return r.fulfill({ json: { ...snapshot, routes: null } })
    if (requests.length === 3) return r.fulfill({ json: snapshot })
    return r.fulfill({ json: { ...snapshot, orders: [] } })
  })
  await page.goto('http://127.0.0.1:5189/')
  await open(page)
  await expect(page.getByText('Модуль недоступен')).toBeVisible()
  await expect(page.getByText('Сводка пока пуста')).toHaveCount(0)
  const refresh = page.getByRole('button', { name: 'Обновить', exact: true })
  await refresh.click()
  await expect(page.getByRole('alert')).toContainText('Некорректная сводка')
  await page.getByRole('button', { name: 'Повторить' }).click()
  await expect(page.getByText('external-project')).toBeVisible()
  await expect(table(page)).toContainText('deferred')
  await expect(table(page)).toContainText('09:00')
  await expect(page.getByText('Нет модулей')).toBeVisible()
  await expect(page.getByText('Нет целей')).toBeVisible()
  await expect(page.getByText('Без перехода при лимите')).toBeVisible()
  await expect(page.getByText('ORD-217')).toHaveCount(0)
  await refresh.click()
  await expect(page.getByText('Нет ордеров')).toBeVisible()
  await expect(table(page)).toHaveCount(0)
  expect(requests).toEqual(['GET', 'GET', 'GET', 'GET'])
})
