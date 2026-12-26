import { test, expect } from 'vitest'
import { demoOffice } from '../src/demoOffice'
import { operationsSnapshot, overdue } from '../src/operations'

test('office · an empty snapshot is valid, missing or malformed data is not', () => {
  const full = demoOffice(false)
  expect(operationsSnapshot(full)).toEqual(full)
  expect(operationsSnapshot(demoOffice(true)).routes).toEqual([])
  for (const key of Object.keys(full)) {
    expect(() => operationsSnapshot({ ...full, [key]: undefined })).toThrow('Некорректная сводка')
  }
  for (const change of [
    { generatedAt: '2026-01-02' },
    { orders: [{ ...full.orders[0], deadline: 'n/a' }] },
    { routes: [{ ...full.routes[0], fallbackOnLimit: 'false' }] },
    { modules: [{ ...full.modules[0], version: 1 }] },
    { policies: [{ kind: 'caches', targets: [null] }] },
  ])
    expect(() => operationsSnapshot({ ...full, ...change } as typeof full)).toThrow(
      'Некорректная сводка',
    )
})
test('office · compare deadlines to snapshot time, do not infer missing outcomes', () => {
  const snapshot = demoOffice(false)
  const order = { ...snapshot.orders[0], deadline: '2026-02-01T10:00:00+02:00' }
  expect(overdue(order, '2026-02-01T08:00:00Z')).toBe(false)
  expect(overdue(order, '2026-02-01T08:00:01Z')).toBe(true)
  for (const state of ['submitted', 'approved', 'unknown', 'future-state']) {
    expect(overdue({ ...order, state }, '2026-02-01T08:00:01Z')).toBe(false)
  }
})
