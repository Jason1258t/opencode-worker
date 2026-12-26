import type { Attempt } from './types'

export function sameAttempt(a: Attempt, b: Attempt) {
  return (
    a.workerId === b.workerId &&
    a.attemptId === b.attemptId &&
    a.projectId === b.projectId &&
    a.taskId === b.taskId &&
    a.generation === b.generation &&
    a.taskRevision === b.taskRevision
  )
}

// v1 has no report sequence. IDs are opaque and taskRevision predates execution.
// Only compare known lifecycle transitions within the very same attempt.
export function reconcileAttempt(previous: Attempt | undefined, incoming: Attempt): Attempt {
  if (
    previous?.status === 'completed' &&
    previous.reportId &&
    sameAttempt(previous, incoming) &&
    ['preparing', 'running', 'waiting', 'verifying', 'delivering'].includes(incoming.status)
  )
    return previous
  return incoming
}
