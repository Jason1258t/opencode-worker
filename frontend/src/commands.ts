import { mode, type S } from './types'

type Command = S['Command']
type Request = S['CommandRequest']

// Keep the original last-command key for existing profiles. Separate keys prevent
// a receipt in one tab from overwriting an unresolved command in another.
const last = (worker: string) => 'forge:' + mode + '/workers/' + worker + '/commands'
const pending = (worker: string) => last(worker) + '/'
export const target = (request: Request) =>
  request.action === 'cancelAttempt' ? 'cancel/' + request.attemptId : 'queue'
export const unresolved = (state?: Command['status']) =>
  !state || ['pending', 'accepted', 'unknown'].includes(state)

export function commandIds(worker: string) {
  const latest = localStorage.getItem(last(worker))
  const prefix = pending(worker)
  const ids = Object.keys(localStorage)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
  return [...new Set(latest ? [latest, ...ids] : ids)]
}

export function pendingTarget(worker: string, command: string) {
  return localStorage.getItem(pending(worker) + command)?.split(':')[0]
}

export function rememberCommand(worker: string, c: Command, expected: Request | string) {
  const req = c.request
  const validId = (id: string) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)
  if (
    c.workerId !== worker ||
    !validId(c.commandId) ||
    !validId(req?.expectedEpoch) ||
    (req.action === 'cancelAttempt'
      ? !validId(req.attemptId)
      : !['pause', 'resume'].includes(req.action)) ||
    !['pending', 'accepted', 'unknown', 'applied', 'failed', 'expired', 'rejected'].includes(c.status) ||
    (typeof expected === 'string'
      ? c.commandId !== expected
      : req.expectedEpoch !== expected.expectedEpoch ||
        req.action !== expected.action ||
        target(req) !== target(expected))
  )
    throw new Error('Ответ не соответствует команде')
  const slot = pending(worker) + c.commandId
  const previous = localStorage.getItem(slot)
  const identity = [target(req), req.action, req.expectedEpoch].join(':')
  if (previous && previous !== identity) throw new Error('Изменилась цель команды')
  if (unresolved(c.status)) localStorage.setItem(slot, identity)
  else localStorage.removeItem(slot)
  // Reading an old command must never make it the latest submission.
  if (typeof expected !== 'string') localStorage.setItem(last(worker), c.commandId)
}
