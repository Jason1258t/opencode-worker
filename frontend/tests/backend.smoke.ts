import { test, expect } from '@playwright/test'

test('Go Backend · empty project, create, queue and observe project stream in another tab', async ({
  page,
  context,
}) => {
  const observer = await context.newPage()
  const ready = observer
    .waitForEvent('websocket', (ws) => ws.url().endsWith('/api/v1/events'))
    .then((ws) =>
      ws.waitForEvent('framereceived', (f) => JSON.parse(String(f.payload)).type === 'ready'),
    )
  await observer.goto('/')
  await ready
  await page.goto('/')
  await expect(page.getByText('Нет исполнителей')).toBeVisible()
  await expect(page.getByLabel('Сценарий демо')).toHaveCount(0)
  await page.getByLabel('Новая задача', { exact: true }).click()
  await page.getByLabel('Название').fill('Проверка API')
  await page.getByRole('button', { name: 'Создать задачу' }).click()
  await expect(observer.getByRole('heading', { name: 'Проверка API' })).toBeVisible()
  await page.getByRole('button', { name: 'В очередь', exact: true }).click()
  await expect(observer.getByRole('article')).toContainText('В очереди')
  await expect(observer.getByRole('article')).toContainText('Поколение очереди 1')
})

test('Go Backend · office is unavailable without an operations provider', async ({ page }) => {
  await page.goto('/')
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/operations')
  await page.getByRole('button', { name: 'Офис', exact: true }).click()
  expect([404, 503]).toContain((await response).status())
  await expect(page.getByText('Модуль недоступен')).toBeVisible({ timeout: 10000 })
  await expect(page.getByText('ORD-217')).toHaveCount(0)
})
