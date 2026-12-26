import { test, expect, type Page } from '@playwright/test'
import { AxeBuilder } from '@axe-core/playwright'
import type { ModelEntry } from '../src/matrix'
import type { Connection } from '../src/library'

const api = 'http://127.0.0.1:5189'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const table = (page: Page) => page.getByRole('table', { name: 'Матрица моделей' })
const profile: Connection = {
  id: 'writer',
  name: 'Автор',
  model: 'text-local',
  enabled: true,
  revision: 8,
  harnesses: ['opencode', 'deepseek'],
  format: 'openai-chat',
  baseUrl: 'https://gateway.example/v1',
  keyRef: 'env:LOCAL',
}
const entry: ModelEntry = {
  connectionId: 'writer',
  model: profile.model,
  enabled: true,
  harnesses: ['opencode'],
  status: 'unknown',
  detail: 'Ещё не проверяли',
  observedAt: null,
}
const time = '2026-12-25T10:11:12Z'

async function open(page: Page) {
  await page.route('**/api/v1/**', (r) => {
    const path = new URL(r.request().url()).pathname.slice(7)
    if (path.startsWith('/model-matrix') || path.endsWith('/test')) return r.fallback()
    expect(r.request().method()).toBe('GET')
    if (path === '/connections') return r.fulfill({ json: { items: [profile] } })
    expect(['/workers', '/projects', '/routes']).toContain(path)
    return r.fulfill({ json: { items: [], nextCursor: null } })
  })
  await page.goto(api)
  await button(page, 'Подключения').click()
  await button(page, 'Матрица моделей').click()
}

test('matrix · read-only observations, explicit revision-bound test, compatibility and narrow view', async ({
  page,
}) => {
  const items: ModelEntry[] = [
    entry,
    {
      ...entry,
      connectionId: 'review',
      status: 'unavailable',
      observedAt: time,
      detail: 'Каталог отклонил запрос',
      harnesses: ['claude-code'],
    },
    {
      ...entry,
      connectionId: 'backup',
      status: 'stale',
      observedAt: time,
      detail: 'Нужна новая проверка',
      harnesses: ['codex'],
    },
    {
      ...entry,
      connectionId: 'off',
      model: 'long-model-' + 'x'.repeat(100),
      status: 'disabled',
      enabled: false,
      detail: 'Исключено из выбора',
      harnesses: [],
    },
  ]
  let reads = 0,
    checks = 0
  await page.route('**/api/v1/model-matrix', (r) => {
    expect(r.request().method()).toBe('GET')
    reads++
    return r.fulfill({ json: { items } })
  })
  await page.route('**/api/v1/connections/writer/test', (r) => {
    const req = r.request()
    expect(req.method()).toBe('POST')
    expect(req.headers()['idempotency-key']).toBeTruthy()
    expect(req.postDataJSON()).toEqual({ revision: 8 })
    checks++
    items[0] = { ...entry, status: 'listed', detail: 'Модель найдена в каталоге', observedAt: time }
    return r.fulfill({ json: { ok: true, latencyMs: 45, detail: 'Ответ получен' } })
  })
  await open(page)
  const matrix = table(page)
  const row = matrix.getByRole('row').filter({ hasText: 'writer' })
  await expect(page.getByText(/не подтверждает генерацию/)).toBeVisible()
  await expect(row).toContainText('Нет данных')
  await expect(row.getByRole('img', { name: 'Совместимо', exact: true })).toHaveCount(1)
  await expect(matrix).toContainText('Каталог отклонил запрос')
  await expect(matrix).toContainText('Данные устарели')
  await expect(matrix).toContainText('Выключено')
  await expect(matrix.getByRole('button', { name: 'Проверить каталог' })).toHaveCount(1)
  await button(page, 'Обновить матрицу').click()
  await expect.poll(() => reads).toBe(2)
  expect(checks).toBe(0)
  await row.getByRole('button', { name: 'Проверить каталог' }).click()
  await expect(row).toContainText('В каталоге')
  await expect(row).toContainText('45 мс')
  await expect(row.locator('time')).toHaveAttribute('datetime', time)
  expect(reads).toBe(3)
  expect(checks).toBe(1)
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expect(result.violations.map((v) => v.id)).toEqual([])
  await page.setViewportSize({ width: 320, height: 760 })
  await expect(row.getByText('OpenCode')).toBeVisible()
  for (const el of [
    page.getByRole('main'),
    page.getByRole('group', { name: 'Настройки подключений' }),
    matrix,
    row,
  ]) {
    expect(await el.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThan(2)
  }
  await page.getByLabel('Фильтр по harness').selectOption('codex')
  await expect(matrix).toContainText('backup')
  await expect(matrix).not.toContainText('writer')
  await page.getByLabel('Состояние каталога').selectOption('listed')
  await expect(page.getByText('Нет совпадений')).toBeVisible()
  await button(page, 'Сбросить фильтры').click()
  await page.getByRole('searchbox').fill('review')
  await expect(matrix).toContainText('Недоступно')
  await expect(matrix).not.toContainText('writer')
  await button(page, 'Маршруты').click()
  await expect(page.getByText('Маршрутов пока нет')).toBeVisible()
  expect(checks).toBe(1)
})

test('matrix · module absence, invalid data, empty result and permission denial are distinct', async ({
  page,
}) => {
  let reads = 0
  await page.route('**/api/v1/model-matrix', (r) => {
    reads++
    if (reads === 1) return r.fulfill({ status: 404, json: { code: 'not_found' } })
    if (reads === 2) return r.fulfill({ json: { items: [{ ...entry, observedAt: 'bad' }] } })
    if (reads === 3) return r.fulfill({ json: { items: [] } })
    return r.fulfill({ status: 403, json: { code: 'forbidden' } })
  })
  await open(page)
  await expect(page.getByRole('alert')).toContainText('Модуль недоступен')
  await button(page, 'Обновить').click()
  await expect(page.getByRole('alert')).toContainText('Некорректный ответ')
  await button(page, 'Повторить').click()
  await expect(page.getByText('Моделей пока нет')).toBeVisible()
  await button(page, 'Обновить матрицу').click()
  await expect(page.getByRole('alert')).toContainText('Нет доступа')
  await expect(table(page)).toHaveCount(0)
  await button(page, 'Библиотека').click()
  await expect(page.getByRole('article', { name: 'Автор' })).toBeVisible()
})

test('matrix · demo check in library updates matrix and changing the connection resets evidence', async ({
  page,
}) => {
  await page.goto('/')
  await button(page, 'Подключения').click()
  const card = page.getByRole('article', { name: 'Основной шлюз' })
  await card.getByRole('button', { name: 'Проверить каталог' }).click()
  await expect(card).toContainText('Проверка пройдена')
  await button(page, 'Матрица моделей').click()
  await expect(table(page)).toContainText('В каталоге')
  await expect(table(page)).toContainText('Успешно')
  await expect(table(page)).toContainText('Исключён до')
  await button(page, 'Библиотека').click()
  await card.getByRole('button', { name: 'Изменить' }).click()
  await page.getByLabel('Модель', { exact: true }).fill('updated')
  await button(page, 'Сохранить').click()
  await expect(card).toContainText('updated')
  await button(page, 'Матрица моделей').click()
  const updated = table(page).getByRole('row').filter({ hasText: 'updated' })
  await expect(updated).toContainText('Нет данных')
  await expect(updated).toContainText('Нет наблюдений')
})

test('matrix · lost probe reply triggers readback without another test or fabricated success', async ({
  page,
}) => {
  let checks = 0
  await page.route('**/api/v1/model-matrix', (r) =>
    r.fulfill({
      json: {
        items: [
          checks
            ? { ...entry, status: 'unavailable', observedAt: time, detail: 'Доступ к каталогу отклонён' }
            : entry,
        ],
      },
    }),
  )
  await page.route('**/api/v1/connections/writer/test', (r) => {
    checks++
    return r.abort()
  })
  await open(page)
  await button(page, 'Проверить каталог').click()
  await expect(table(page)).toContainText('Доступ к каталогу отклонён')
  await expect(table(page)).toContainText('Исход неизвестен')
  await expect(table(page)).not.toContainText('Проверка пройдена')
  await button(page, 'Обновить матрицу').click()
  await expect(button(page, 'Обновить матрицу')).toBeEnabled()
  expect(checks).toBe(1)
})

test('matrix · last calls, CLI-specific ordering, exclusions and legacy rows', async ({ page }) => {
  const success = { harness: 'opencode', status: 'success' as const, observedAt: time, retryAfter: null }
  const retryAfter = '2026-12-25T10:16:00Z'
  await page.clock.install({ time: new Date('2026-12-25T10:13:00Z') })
  const items: ModelEntry[] = [
    { ...entry, connectionId: 'off', enabled: false, status: 'disabled', inference: [success] },
    { ...entry, connectionId: 'legacy', status: 'listed', observedAt: time, detail: 'Модель найдена' },
    {
      ...entry,
      connectionId: 'slow',
      inference: [{ ...success, status: 'error', reason: 'http_429', retryAfter }],
    },
    { ...entry, connectionId: 'older', inference: [success] },
    {
      ...entry,
      status: 'stale',
      detail: 'Проверьте каталог',
      observedAt: time,
      harnesses: profile.harnesses,
      inference: [
        { ...success, harness: 'deepseek', observedAt: '2026-12-25T10:12:00Z' },
        { ...success, status: 'unknown', reason: 'deadline_exceeded', retryAfter },
      ],
    },
  ]
  let reads = 0
  await page.route('**/api/v1/model-matrix', (r) => {
    reads++
    return r.fulfill({ json: { items } })
  })
  await open(page)
  const matrix = table(page)
  const ids = matrix.locator('tbody code')
  await expect(ids).toHaveText(['writer', 'older', 'legacy', 'slow', 'off'])
  const writer = matrix.getByRole('row').filter({ hasText: 'writer' })
  await expect(writer).toContainText('Данные устарели')
  await expect(writer).toContainText('Успешно')
  await expect(writer).toContainText('Исход неизвестен')
  await expect(writer).toContainText(/Исключён до 25\.12\.(20)?26, 13:16:00/)
  await expect(matrix.getByRole('row').filter({ hasText: 'legacy' })).toContainText('Нет наблюдений')
  await expect(matrix).toContainText('Ошибка')
  await expect(matrix).toContainText('HTTP 429')
  await expect(writer).toContainText('Истекло время ожидания вызова')
  await expect(writer).toContainText('Перед повтором сверьте сессию')
  await expect(writer).not.toContainText('HTTP 429')
  await page.setViewportSize({ width: 320, height: 760 })
  for (const element of [page.getByRole('main'), matrix, writer]) {
    expect(await element.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  }
  await page.getByLabel('Состояние каталога').selectOption('stale')
  for (const label of ['Фильтр по harness', 'Состояние каталога', 'Вызовы модели']) {
    const overflow = await page.getByLabel(label).evaluate((el) => {
      const field = el.closest('label')!
      return field.scrollWidth - field.clientWidth
    })
    expect(overflow).toBeLessThan(2)
  }
  await page.getByLabel('Состояние каталога').selectOption('')
  const outcome = page.getByLabel('Вызовы модели')
  await outcome.selectOption('success')
  await expect(ids).toHaveText(['writer', 'older'])
  await page.getByLabel('Фильтр по harness').selectOption('opencode')
  await expect(ids).toHaveText(['older'])
  await outcome.selectOption('excluded')
  await expect(ids).toHaveText(['slow', 'writer'])
  await expect(writer).not.toContainText('Успешно')
  await page.clock.fastForward(180001)
  await expect(page.getByText('Нет совпадений')).toBeVisible()
  await outcome.selectOption('')
  await expect(writer).toContainText('Срок исключения истёк')
  await expect(writer).toContainText('Исход неизвестен')
  expect(reads).toBe(1)
})

test('matrix · malformed inference hides the previous success until a valid refresh', async ({
  page,
}) => {
  let reads = 0
  await page.route('**/api/v1/model-matrix', (r) => {
    const call = {
      harness: 'opencode',
      status: 'success',
      observedAt: time,
      retryAfter: ++reads === 2 ? 'bad' : null,
    }
    return r.fulfill({ json: { items: [reads > 2 ? entry : { ...entry, inference: [call] }] } })
  })
  await open(page)
  await expect(table(page)).toContainText('Успешно')
  await button(page, 'Обновить матрицу').click()
  await expect(page.getByRole('alert')).toContainText('Некорректный ответ')
  await expect(table(page)).toHaveCount(0)
  await button(page, 'Повторить').click()
  await expect(table(page)).toContainText('Нет наблюдений')
  await expect(table(page)).not.toContainText('Успешно')
})
