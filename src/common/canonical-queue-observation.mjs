// Display-only observation, never admission authority and never a store write.
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const project = (v) => v === null || (typeof v === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(v));
export function canonicalQueueObservation(rows, permitted, observedAt = Date.now()) {
  if (
    !Array.isArray(rows) ||
    !positive(observedAt) ||
    typeof permitted !== 'boolean' ||
    new Set(rows.map((r) => r?.id)).size !== rows.length ||
    !rows.every(
      (r, i) =>
        r &&
        positive(r.id) &&
        positive(r.rev) &&
        positive(r.queueGeneration) &&
        positive(r.queuedAt) &&
        project(r.project) &&
        r.status === 'queued' &&
        r.workerMayTake === true &&
        (!i || rows[i - 1].queuedAt < r.queuedAt || (rows[i - 1].queuedAt === r.queuedAt && rows[i - 1].id < r.id)),
    )
  )
    throw Error('Не подтверждена полная каноническая очередь');
  return {
    updatedAt: observedAt,
    state: rows.length === 0 ? 'empty' : permitted ? 'ready' : 'held',
    rows: rows.map((r) => ({ devId: r.id, generation: r.queueGeneration, project: r.project })),
  };
}
export function canonicalQueueVisibility(tasks, observation, { now = Date.now(), ttlMs = 30000 } = {}) {
  const pending = tasks.filter((t) => ['pending', 'blocked'].includes(t.status));
  if (
    !observation ||
    !positive(observation.updatedAt) ||
    !positive(now) ||
    !positive(ttlMs) ||
    now < observation.updatedAt ||
    now - observation.updatedAt > ttlMs
  )
    return {
      waiting: pending,
      summary: { schema: 1, state: 'unknown', updatedAt: null, canonicalCount: null, archivalLocalPending: null },
    };
  const waiting = pending.filter((t) =>
    observation.rows.some((r) => r.devId === t.devId && r.generation === t.queueGeneration && r.project === t.project),
  );
  return {
    waiting,
    summary: {
      schema: 1,
      state: observation.state,
      updatedAt: observation.updatedAt,
      canonicalCount: observation.rows.length,
      archivalLocalPending: pending.length - waiting.length,
    },
  };
}
