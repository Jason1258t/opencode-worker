import { expect, test } from 'vitest'
import { modelEntries, type ModelEntry } from '../src/matrix'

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
