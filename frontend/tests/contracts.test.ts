import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import Ajv from 'ajv/dist/2020'
import formats from 'ajv-formats'
import fixture from '../../contracts/fixtures/panel.json'
import live from '../../contracts/fixtures/live-stream.json'
import project from '../../contracts/fixtures/panel-stream.json'
import events from '../../contracts/panel/v1/stream.schema.json'
import { createDemo } from '../src/demo'
import { pages, send } from '../src/api'
import { Problem, type Line, type S, type Task, type Transport } from '../src/types'
import { merge, normalize, tokens } from '../src/stream'

const ajv = new Ajv({ strict: false })
formats(ajv)
const { components } = parse(readFileSync('../contracts/panel/v1/openapi.yaml', 'utf8'))
ajv.addSchema({ $id: 'urn:forge:panel', components })
const frame = ajv.compile(events)
function validate(name: string, value: unknown) {
  const check = ajv.getSchema('urn:forge:panel#/components/schemas/' + name)!
  expect(check(value), name + ' ' + ajv.errorsText(check.errors)).toBe(true)
}
beforeEach(() => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  })
  vi.stubGlobal('window', globalThis)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
describe('v1', () => {
  it('requires an access alias for remote delivery and a GitHub source for that alias', () => {
    const repository = 'https://github.com/acme/code.git'
    const input = {
      projectId: 'example',
      repository,
      branch: 'main',
      environment: 'linux',
      route: 'cloud',
      check: 'json',
      paths: ['config.json'],
      timeoutSeconds: 300,
    }
    const remote = { ...input, accessId: 'ci', remoteBranch: 'forge/work', revision: 2 }
    validate('RepositoryInput', input)
    validate('RepositoryInput', remote)
    validate('RepositoryProfilePage', {
      items: [
        { ...remote, revision: 3, state: 'ready', deliveryBranch: 'work', commit: 'a'.repeat(40) },
      ],
      environments: [],
      accesses: [{ id: 'ci', repository, canPublish: true }],
    })
    const check = ajv.getSchema('urn:forge:panel#/components/schemas/RepositoryInput')!
    expect(check({ ...input, remoteBranch: 'forge/work' })).toBe(false)
    expect(check({ ...remote, repository: 'local:example' })).toBe(false)
    expect(check({ ...remote, revision: 0 })).toBe(false)
  })
  it('validates every supplied public example and rejects drift', () => {
    for (const [name, value] of Object.entries(fixture)) validate(name, value)
    for (const x of [...live, ...project]) expect(frame(x)).toBe(true)
    expect(frame({ ...live[2], line: { ...live[2].line, revision: 1 } })).toBe(false)
  })
  it('validates demo projects, linked projections, queue and commands', async () => {
    const api = createDemo('live')
    const get = async <T extends keyof S>(name: T, path: string) => {
      const v = await api.request(path)
      validate(name, v)
      return v as S[T]
    }
    const workers = await get('WorkerPage', '/workers')
    for (const w of workers.items) await get('Snapshot', '/workers/' + w.workerId + '/snapshot')
    for (const p of (await get('ProjectPage', '/projects')).items) {
      const base = '/projects/' + p.projectId + '/tasks'
      for (const t of (await get('TaskPage', base)).items) {
        await get('Task', base + '/' + t.taskId)
        for (const a of (await get('AttemptPage', base + '/' + t.taskId + '/attempts')).items) {
          const path = '/workers/' + a.workerId
          await get('Attempt', path + '/attempts/' + a.attemptId)
          for (const id of a.sessionIds) await get('Session', path + '/sessions/' + id)
          if (a.reportId) await get('Report', path + '/reports/' + a.reportId)
        }
      }
    }
    const cmd = (await api.request(
      '/workers/w1/commands',
      { method: 'POST', body: { action: 'pause', expectedEpoch: 'boot7' } },
      'k',
    )) as S['Command']
    validate('Command', cmd)
    await get('Command', '/workers/w1/commands/' + cmd.commandId)
  })
  it.each(['versions', 'long', 'gap', 'live'])('checks demo frames · %s', async (scenario) => {
    vi.useFakeTimers()
    const api = createDemo(scenario),
      url = '/workers/w1/sessions/s1282'
    const session = (await api.request(url)) as S['Session']
    validate('Session', session)
    const seen: string[] = []
    const stop = api.listen(
      { workerId: 'w1', sessionId: session.sessionId },
      session.cursor,
      (f) => {
        expect(frame(f), ajv.errorsText(frame.errors)).toBe(true)
        seen.push(f.type)
      },
      () => {},
    )
    vi.advanceTimersByTime(16000)
    stop()
    expect(seen).toContain(scenario === 'gap' ? 'reset' : 'session.line')
    validate('Session', await api.request(url))
  })
  it('keeps a snapshot cursor distinct from the page token and restarts expired snapshots once', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ items: [1], cursor: 'old', nextCursor: 'p2' })
      .mockRejectedValueOnce(new Problem('cursor_expired', 'expired'))
      .mockResolvedValueOnce({ items: [2], cursor: 'current', nextCursor: 'p3' })
      .mockResolvedValueOnce({ items: [3], cursor: 'current', nextCursor: null })
    expect(await pages('/tasks', get)).toEqual({ items: [2, 3], cursor: 'current', nextCursor: null })
    expect(get.mock.calls.flat()).toEqual(['/tasks', '/tasks?cursor=p2', '/tasks', '/tasks?cursor=p3'])
  })
  it('replays a lost queue receipt across adapter restart, never changes generation twice', async () => {
    const path = '/projects/site/tasks/t7/queue'
    const write = { method: 'POST' as const, body: fixture.QueueRequest }
    const first = createDemo('lost')
    const spy = vi.spyOn(first, 'request')
    await expect(send(path, write, first)).rejects.toMatchObject({ code: 'outcome_unknown' })
    const second = createDemo('lost')
    const spy2 = vi.spyOn(second, 'request')
    expect(await send(path, write, second)).toEqual(fixture.Task)
    const key = spy.mock.calls[0][2]
    expect(spy2.mock.calls[0][2]).toBe(key)
    await expect(
      second.request(path, { ...write, body: { expectedRevision: '5' } }, key),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' })
  })
  it('blocks dependent tasks and rejects cycles and stale revisions', async () => {
    const api: Transport = createDemo('empty')
    const path = '/projects/orbit/tasks/FS-124'
    const t = (await api.request(path)) as Task
    const body = { ...t.fields, dependsOn: ['FS-123'] }
    await api.request(path, { method: 'PUT', body, revision: '5' }, 'k1')
    await expect(
      api.request(
        '/projects/orbit/tasks/FS-123',
        { method: 'PUT', body: { ...body, dependsOn: ['FS-124'] }, revision: '5' },
        'k2',
      ),
    ).rejects.toMatchObject({ code: 'invalid_dependency' })
    await expect(api.request(path, { method: 'DELETE', revision: '5' }, 'k3')).rejects.toMatchObject({
      code: 'revision_conflict',
    })
    const result = await api.request(
      path + '/queue',
      { method: 'POST', body: { expectedRevision: '6' } },
      'k4',
    )
    validate('Task', result)
    expect(result).toMatchObject({ status: 'blocked' })
  })
})
describe('session', () => {
  const line = fixture.Session.lines[0] as Line
  it('orders revisions numerically and does not add duplicate tokens', () => {
    const first = { ...line, revision: '9', inputTokens: 300 }
    const second = { ...line, revision: '10', position: '3', inputTokens: 42 }
    const s = normalize({ ...fixture.Session, lines: [first, second, first, second] })
    expect(s.lines).toEqual([{ ...second, position: '1' }])
    expect(tokens(s.lines, 'inputTokens')).toBe('42')
    expect(tokens(s.lines, 'outputTokens')).toBe('—')
    expect(() => merge(s, { ...line, eventId: 'other' })).toThrow()
  })
  it('caps the tail, including positions beyond safe integers', () => {
    const rows = Array.from({ length: 1005 }, (_, i) => ({
      ...line,
      eventId: 'e' + i,
      position: String(1000000000000000000n + BigInt(i)),
    }))
    const s = normalize({ ...fixture.Session, lines: rows })
    expect(s.lines).toHaveLength(1000)
    expect(s.truncated).toBe(true)
    expect(merge(s, rows[0])).toBe(s)
  })
})
it('replays a scoped project update once after a duplicate queue request', async () => {
  vi.useFakeTimers()
  const api = createDemo('empty')
  const path = '/projects/site/tasks'
  const { cursor } = (await api.request(path)) as S['TaskPage']
  const changes: string[] = []
  const stop = api.listen(
    { projectId: 'site' },
    cursor,
    (event) => {
      expect(frame(event)).toBe(true)
      if (event.type === 'task.changed') changes.push(event.taskId)
    },
    () => {},
  )
  for (let n = 0; n < 2; n++)
    await api.request(path + '/t7/queue', { method: 'POST', body: fixture.QueueRequest }, 'same')
  vi.advanceTimersByTime(1500)
  stop()
  expect(changes).toEqual(['t7'])
})
