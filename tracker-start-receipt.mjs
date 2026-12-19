const idPattern = /^[a-f0-9-]{36}$/;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const hold = (reason) => ({ action: 'hold', reason });

/** Proposed authenticated tracker read contract; no model, write/replay, or legacy status inference. */
export function reconcileTrackerStart({ expected, response } = {}) {
  if (
    !positive(expected?.devId) ||
    !positive(expected?.generation) ||
    !positive(expected?.attempt) ||
    !idPattern.test(expected?.queueId ?? '') ||
    !idPattern.test(expected?.claimIdentity ?? '') ||
    typeof expected?.project !== 'string' ||
    typeof expected?.holder !== 'string'
  )
    return hold('invalid-expectation');
  const task = response?.task,
    receipt = response?.startReceipt;
  if (!receipt || receipt.schema !== 1) return hold('no-exact-receipt');
  if (
    task?.id !== expected.devId ||
    task.project !== expected.project ||
    task.queueGeneration !== expected.generation ||
    task.status !== 'doing' ||
    task.assignee !== expected.holder ||
    !positive(task.rev) ||
    receipt.devId !== expected.devId ||
    receipt.project !== expected.project ||
    receipt.queueId !== expected.queueId ||
    receipt.generation !== expected.generation ||
    receipt.attempt !== expected.attempt ||
    receipt.claimIdentity !== expected.claimIdentity ||
    receipt.holder !== expected.holder ||
    receipt.committedRev !== task.rev ||
    receipt.state !== 'current'
  )
    return hold('receipt-not-current');
  return { action: 'continue-exact-attempt', committedRev: task.rev };
}
