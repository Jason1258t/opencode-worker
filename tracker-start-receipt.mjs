import { classifyAttemptStage } from './attempt-stage.mjs';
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

/** At most one read. Preserve the original decisive/ambiguous error if proof is not exact. */
export async function performVerifiedTrackerStart({ expected, start, readCurrent }) {
  try {
    await start();
    return { recovered: false };
  } catch (original) {
    if (!expected || !classifyAttemptStage('tracker-claim', original.network).claimOutcomeUncertain) throw original;
    let proof;
    try {
      proof = reconcileTrackerStart({ expected, response: await readCurrent(expected.claimIdentity) });
    } catch {
      /* Deliberately retain original ambiguity rather than interpreting a failed GET. */
    }
    if (proof?.action !== 'continue-exact-attempt') throw original;
    return { recovered: true };
  }
}
