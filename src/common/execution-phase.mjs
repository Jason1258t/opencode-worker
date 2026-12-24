// Display-only projection of an existing authenticated native observation.
// Never infer physical activity from the local queue's running reservation.
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const identity = (task) => {
  const a = task?.attempts?.at(-1),
    admission = a?.ordinaryAdmission;
  if (
    !a?.supervisedId ||
    !admission ||
    task.id !== admission.queueId ||
    task.devId !== admission.devId ||
    task.queueGeneration !== admission.generation ||
    task.project !== admission.project ||
    a.executorId !== admission.executorId ||
    typeof a.executorId !== 'string' ||
    !a.executorId ||
    typeof task.id !== 'string' ||
    !task.id ||
    !positive(task.devId) ||
    !positive(task.queueGeneration) ||
    !positive(a.number)
  )
    return null;
  return {
    scopeId: a.supervisedId,
    queueId: task.id,
    devId: task.devId,
    generation: task.queueGeneration,
    attempt: a.number,
    executorId: admission.executorId,
  };
};

export function supervisedExecutionPhase(task, evidence, { now = Date.now(), ttlMs = 30000 } = {}) {
  const id = identity(task);
  if (!id) return null;
  // Scope ID is used to bind evidence, never sent to the public snapshot.
  const { scopeId: _privateScope, ...publicId } = id;
  const unknown = () => ({ schema: 1, ...publicId, phase: 'unknown', observedAt: null });
  if (
    !evidence ||
    Object.keys(id).some((k) => evidence.identity?.[k] !== id[k]) ||
    !positive(evidence.observedAt) ||
    !positive(now) ||
    !positive(ttlMs) ||
    ttlMs > 90000 ||
    evidence.observedAt > now ||
    now - evidence.observedAt > ttlMs
  )
    return unknown();
  const p = evidence.physical;
  let phase = 'unknown';
  if (p?.state === 'released' || p?.state === 'withdrawn') phase = 'released';
  else if (p?.state === 'drained-held' && p.drained === true) phase = 'drained-held';
  else if (p?.state === 'cancelled-reserved-held' || p?.state === 'stop-acked' || p?.state === 'stop-intent')
    phase = 'reconciling';
  else if (evidence.lifecycleHeld === true || evidence.stopRequested === true) phase = 'held';
  else if (['not-dispatched', 'staged', 'reserved'].includes(p?.state)) phase = 'awaiting-dispatch';
  else if (
    p?.state === 'dispatched' &&
    p.drained === false &&
    typeof p.managerInvocation === 'string' &&
    /^[a-f0-9]{32}$/.test(p.managerInvocation) &&
    typeof p.pid === 'string' &&
    /^[1-9][0-9]*$/.test(p.pid)
  )
    phase = p.runnerActive === true ? 'physically-running' : 'dispatched';
  return { schema: 1, ...publicId, phase, observedAt: evidence.observedAt };
}

// Capture the immutable public identity at the point where a lane's exact
// authenticated inspection already occurred; never collect another observation
// just to build a presentation snapshot.
export function supervisedExecutionIdentity(task) {
  return identity(task);
}
