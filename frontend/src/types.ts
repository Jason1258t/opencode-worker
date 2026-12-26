import type { Settings } from './library'
import type { components } from './schema'
export type S = components['schemas']
export type Task = S['Task']
export type Attempt = S['Attempt']
export type Worker = S['Worker']
export type Line = S['SessionLine']
export type Scope = { projectId: string } | { workerId: string; sessionId?: string }
export type Frame = { scope: Scope } & (
  | { type: 'ready'; after: string }
  | { type: 'reset'; reason: 'gap' | 'epoch_changed' | 'cursor_expired' }
  | { type: 'session.line'; cursor: string; line: Line }
  | {
      type: 'task.changed'
      cursor: string
      taskId: string
      revision: string
      change: 'upsert' | 'delete'
    }
  | {
      type: 'worker.changed'
      cursor: string
      resource: 'snapshot' | 'command' | 'attempt' | 'session' | 'report'
      id: string
    }
)
export type Write = {
  method: 'POST' | 'PUT' | 'DELETE'
  body?:
    | import('./repository').RepositoryInput
    | S['TaskFields']
    | S['QueueRequest']
    | S['CommandRequest']
    | Settings
    | S['RouteFields']
    | { revision: number }
  revision?: string
}
export interface Transport {
  request(path: string, write?: Write, key?: string): Promise<unknown>
  listen(
    scope: Scope,
    after: string,
    emit: (f: Frame) => void,
    close: (denied?: boolean) => void,
  ): () => void
}
export class Problem extends Error {
  constructor(
    public code: string,
    message: string,
    public retry = false,
    public delay = 0,
    public status?: number,
  ) {
    super(message)
  }
}
export const demo = import.meta.env.MODE === 'demo'
export const mode = demo ? 'demo:' + (new URLSearchParams(location.search).get('case') ?? 'live') : 'api'
