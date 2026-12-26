import { expect, test } from 'vitest'
import { modelEntries, routeView, type ModelEntry } from '../src/matrix'

const row: ModelEntry = {
  connectionId: 'local',
  model: 'model',
  harnesses: ['opencode'],
  enabled: true,
  status: 'listed',
  observedAt: '2026-03-01T04:05:06.123456789+03:00',
  detail: 'В каталоге',
}

test('model matrix · require complete entries and valid timestamps without inferring freshness', () => {
  const unknown: ModelEntry = { ...row, status: 'unknown', observedAt: null, harnesses: [] }
  expect(modelEntries({ items: [row, unknown] })).toEqual([row, unknown])
  expect(modelEntries({ items: [] })).toEqual([])
  for (const field of Object.keys(row)) {
    expect(() => modelEntries({ items: [row, { ...row, [field]: undefined }] })).toThrow()
  }
  for (const observedAt of ['2026-02-30T12:00:00Z', '2026-01-10', '2026-01-10T00:00:00', 'not a date']) {
    expect(() => modelEntries({ items: [{ ...row, observedAt }] })).toThrow()
  }
  for (const bad of [
    { status: 'healthy' },
    { enabled: 1 },
    { harnesses: [false] },
    { harnesses: ['codex', 'codex'] },
    { connectionId: '../wrong' },
    { model: 'bad model' },
    { detail: '' },
  ]) {
    expect(() => modelEntries({ items: [{ ...row, ...bad } as ModelEntry] })).toThrow()
  }
})

const success = {
  harness: 'opencode',
  status: 'success' as const,
  observedAt: '2026-03-01T04:05:06Z',
  retryAfter: null,
}

test('model matrix · inference is optional, but every reported observation must be complete', () => {
  const page = [row, { ...row, inference: [] }, { ...row, inference: [success] }]
  expect(modelEntries({ items: page })).toEqual(page)
  for (const inference of [
    null,
    {},
    [null],
    ['success'],
    ...[
      { harness: ' ' },
      { status: 'listed' },
      { status: 'toString' },
      { reason: 'http_429' },
      { reason: 'deadline_exceeded', status: 'error' },
      { reason: 'http_429', status: 'unknown' },
      { reason: 'provider-private', status: 'unknown' },
      { observedAt: null },
      { observedAt: '2026-02-29T04:05:06Z' },
      { retryAfter: 'tomorrow' },
      { retryAfter: undefined },
    ].map((bad) => [{ ...success, ...bad }]),
  ]) {
    expect(() => modelEntries({ items: [{ ...row, inference } as ModelEntry] })).toThrow(
      'Некорректный ответ',
    )
  }
})

test('model matrix · only the latest compatible outcome counts, regardless of catalog freshness', () => {
  const retryAfter = '2026-03-01T05:00:00Z'
  const end = Date.parse(retryAfter)
  const failed = { ...success, status: 'error' as const, observedAt: '2026-03-01T04:30:00Z', retryAfter }
  const mixed: ModelEntry = {
    ...row,
    status: 'stale',
    harnesses: ['opencode', 'codex'],
    inference: [failed, success, { ...success, harness: 'codex' }],
  }
  expect(routeView(mixed, '', end - 1)).toMatchObject({ successful: true, excluded: true })
  expect(routeView(mixed, 'opencode', end - 1)).toMatchObject({ successful: false, excluded: true })
  expect(routeView(mixed, 'opencode', end)).toMatchObject({ successful: false, excluded: false })
  expect(routeView(mixed, 'codex', end - 1)).toMatchObject({ successful: true, excluded: false })
  for (const candidate of [
    row,
    { ...mixed, enabled: false },
    { ...mixed, harnesses: ['deepseek'] },
    { ...row, inference: [{ ...success, retryAfter }] },
  ]) {
    expect(routeView(candidate, '', end - 1).successful).toBe(false)
  }
})
