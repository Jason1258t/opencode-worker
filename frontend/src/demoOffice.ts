import type { Operations } from './operations'

const startedAt = Date.now()
export function demoOffice(empty: boolean): Operations {
  const at = (minutes: number) => new Date(startedAt + minutes * 60_000).toISOString()
  return {
    generatedAt: new Date().toISOString(),
    projectId: 'orbit',
    orders: empty
      ? []
      : [
          {
            id: 'ORD-218',
            kind: 'acceptance',
            state: 'running',
            target: 'review-web',
            deadline: at(35),
          },
          { id: 'ORD-217', kind: 'delivery', state: 'unknown', target: 'staging', deadline: at(-15) },
          {
            id: 'ORD-216',
            kind: 'maintenance',
            state: 'issued',
            target: 'cache-build',
            deadline: at(-10),
          },
          {
            id: 'ORD-215',
            kind: 'delivery',
            state: 'submitted',
            target: 'release-preview',
            deadline: at(120),
          },
          {
            id: 'ORD-214',
            kind: 'acceptance',
            state: 'approved',
            target: 'review-api',
            deadline: at(-60),
          },
        ],
    modules: empty
      ? []
      : [
          { id: 'TaskService', version: '1.0.0', state: 'enabled' },
          { id: 'LogStorage', version: '1.2.0', state: 'enabled' },
          { id: 'SessionStorage', version: '1.0.2', state: 'enabled' },
          { id: 'TaskReports', version: '1.1.0', state: 'enabled' },
          { id: 'OfficeMemory', version: '0.4.0', state: 'disabled' },
        ],
    routes: empty
      ? []
      : [
          {
            id: 'development',
            harness: 'opencode',
            connections: ['forge', 'reserve'],
            fallbackOnLimit: true,
          },
          { id: 'code-review', harness: 'claude-code', connections: ['review'], fallbackOnLimit: false },
        ],
    policies: empty
      ? []
      : [
          { kind: 'capabilities', targets: ['review-web', 'review-api', 'verify'] },
          { kind: 'destinations', targets: ['staging', 'release-preview'] },
          { kind: 'caches', targets: ['cache-build', 'cache-tests'] },
        ],
  }
}
