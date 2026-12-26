import { expect, test, vi } from 'vitest'
import { chainError, routeFields, routePage, type Route } from '../src/routeSettings'
import { seedLibrary } from '../src/demoLibrary'
import { createDemo } from '../src/demo'

const draft = {
  harness: 'opencode',
  connections: ['forge'],
  fallbackOnLimit: false,
  maxCalls: 8,
  timeoutSeconds: 120,
}
const item: Route = { ...draft, id: 'contractor', revision: 1 }

test('routes · validate ordered unique IDs, limits, revisions and response', () => {
  expect(routeFields(item)).toEqual(draft)
  expect(routePage({ items: [item] })).toEqual([item])
  expect(() => routePage({ items: [item, item] })).toThrow()
  expect(() => routePage({ items: [{ ...item, revision: 0 }] })).toThrow()
  for (const change of [
    { connections: [] },
    { connections: ['a', 'a'] },
    { connections: ['?'] },
    { connections: Array.from({ length: 17 }, (_, i) => String(i)) },
    { fallbackOnLimit: true },
    { maxCalls: 1.5 },
    { maxCalls: 10001 },
    { timeoutSeconds: 0 },
    { timeoutSeconds: 86401 },
    { harness: 'other' },
  ])
    expect(() => routeFields({ ...draft, ...change })).toThrow()
  expect(routeFields({ ...draft, maxCalls: 10000, timeoutSeconds: 86400 }).maxCalls).toBe(10000)
})

test('routes · server compatibility, disabled profiles and fallback require separate checks', () => {
  const library = seedLibrary()
  expect(chainError({ ...draft, harness: 'deepseek' }, library)).toBeUndefined()
  expect(chainError({ ...draft, harness: 'codex', connections: ['reserve'] }, library)).toBeUndefined()
  expect(
    chainError({ ...draft, harness: 'claude-code', connections: ['review'] }, library),
  ).toBeUndefined()
  expect(chainError({ ...draft, harness: 'codex' }, library)).toContain('Codex')
  expect(chainError({ ...draft, connections: ['gone'] }, library)).toContain('gone')
  const mixed = { ...draft, connections: ['forge', 'review'] }
  expect(chainError(mixed, library)).toBeUndefined()
  expect(chainError({ ...mixed, fallbackOnLimit: true }, library)).toContain('одного формата')
})

test('routes · demo replay keeps a single mutation after lost response', async () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  })
  try {
    const demo = createDemo('lost')
    const save = () =>
      demo.request('/routes/contractor', { method: 'PUT', body: draft, revision: '0' }, 'only')
    await expect(save()).rejects.toThrow('lost')
    expect(await save()).toEqual(item)
    expect(await demo.request('/routes')).toEqual({ items: [item] })
    await demo.request('/routes/contractor', { method: 'DELETE', revision: '1' }, 'delete')
    expect(await demo.request('/routes')).toEqual({ items: [] })
  } finally {
    vi.unstubAllGlobals()
  }
})
