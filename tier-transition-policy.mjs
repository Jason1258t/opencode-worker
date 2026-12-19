import { modelTiers } from './model-tiers.mjs';

const order = ['S', 'A', 'B', 'C'];
const matrix = Object.freeze({ S: ['A', 'B', 'C'], A: ['B', 'C'], B: ['C', 'A'], C: ['B'] });
const maxAgeMs = 5 * 60_000;
const provider = 'nvidia';
const hold = (reason) => ({ action: 'hold', reason });

/** Pure planning from existing trusted control results. No request, config write, or launch. */
export function planAuthorizedTierTransition({
  task,
  requestedTier,
  launchEligible,
  approval,
  evidence,
  now = Date.now(),
} = {}) {
  const validTier = order.includes(requestedTier);
  const target = approval?.toTier;
  if (
    !approval ||
    approval.provider !== provider ||
    !task ||
    approval.queueId !== task.id ||
    approval.project !== task.project ||
    approval.devId !== task.devId ||
    !Number.isSafeInteger(task.queueGeneration) ||
    task.queueGeneration <= 0 ||
    approval.generation !== task.queueGeneration ||
    approval.fromTier !== requestedTier ||
    !Number.isSafeInteger(approval.expiresAt) ||
    approval.expiresAt <= now ||
    approval.expiresAt - now > maxAgeMs
  )
    return hold('missing-exact-approval');
  if (!validTier || !matrix[requestedTier].includes(target)) return hold('transition-outside-matrix');
  // doc:92 table says B->S, contradicting its own 'one tier only'; current tier order yields B->A.
  // Never infer permission across this conflict. Require a second exact, protected interpretation.
  if (requestedTier === 'B' && target === 'A' && approval.promotionPolicy !== 'current-adjacent-B-to-A')
    return hold('ambiguous-archived-promotion-policy');

  if (!Array.isArray(task.attempts) || task.attempts.length || task.recovery || task.startedAt || task.cancelRequested)
    return hold('existing-or-ambiguous-execution');
  if (launchEligible !== true || !['pending', 'blocked'].includes(task.status)) return hold('not-queue-eligible');
  if (!Array.isArray(evidence)) return hold('unknown-control-results');
  const current = (id, tier) => {
    const matches = evidence
      .filter(
        (row) =>
          row?.id === id &&
          row.tier === tier &&
          row.provider === provider &&
          Number.isSafeInteger(row.checkedAt) &&
          row.checkedAt <= now &&
          now - row.checkedAt < maxAgeMs,
      )
      .sort((a, b) => b.checkedAt - a.checkedAt);
    const latest = matches[0];
    if (!latest || matches.some((row) => row.checkedAt === latest.checkedAt && row.status !== latest.status))
      return null;
    return latest;
  };
  const declared = (tier) => modelTiers[tier].map((id) => current(id, tier));
  const usable = (row) => row?.status === 'available' && row.offered?.includes(provider);
  const definitivelyOut = (row) =>
    row?.definitive === true && (row.status === 'disabled' || row.status === 'unavailable');
  const same = declared(requestedTier);
  if (same.some(usable)) return hold('same-tier-still-available');
  if (!same.every(definitivelyOut)) return hold('same-tier-not-proven-unavailable');
  // Historical fallback precedence remains, including B -> C before the one-rank promotion B -> A.
  for (const earlier of matrix[requestedTier].slice(0, matrix[requestedTier].indexOf(target))) {
    if (!declared(earlier).every(definitivelyOut)) return hold('earlier-allowed-tier-not-proven-unavailable');
  }
  const eligible = declared(target).find(usable);
  if (!eligible) return hold('target-not-verified');
  return {
    action: 'eligible',
    provider,
    model: provider + '/' + eligible.id,
    fromTier: requestedTier,
    toTier: target,
    direction: order.indexOf(target) > order.indexOf(requestedTier) ? 'demotion' : 'promotion',
    queueId: task.id,
    devId: task.devId,
    project: task.project,
    generation: task.queueGeneration,
    evidenceAt: eligible.checkedAt,
    expiresAt: approval.expiresAt,
  };
}

function binding(p) {
  return JSON.stringify([
    p.queueId,
    p.devId,
    p.project,
    p.generation,
    p.provider,
    p.model,
    p.fromTier,
    p.toTier,
    p.direction,
    p.evidenceAt,
    p.expiresAt,
  ]);
}

/** A coordinator may persist permission only after a verified existing tracker/status notice.
 * This boundary is deliberately not attached to dispatch until a trusted receipt adapter is available. */
export async function reserveNotifiedTierTransition({ readInputs, beginNotice, notify, verifyNotice, reserve } = {}) {
  try {
    const planned = planAuthorizedTierTransition(await readInputs());
    if (planned.action !== 'eligible') return planned;
    if ((await beginNotice(planned)) !== true) return hold('notice-intent-already-recorded');
    const notice = await notify(planned);
    if (!notice || (await verifyNotice(notice, planned)) !== true) return hold('notification-not-verified');
    const fresh = planAuthorizedTierTransition(await readInputs());
    if (fresh.action !== 'eligible' || binding(fresh) !== binding(planned)) return hold('eligibility-changed');
    // reserve is an atomic one-shot CAS supplied by the orchestration layer; no executor capability here.
    if ((await reserve(fresh, notice)) !== true) return hold('reservation-refused');
    return { ...fresh, action: 'reserved' };
  } catch {
    return hold('transition-evidence-unavailable');
  }
}

/** Durable controller storage; database permissions and operator grant verification remain upstream. */
export function createTierTransitionReceipts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS tier_transition_receipts (
    queue_id TEXT NOT NULL, generation INTEGER NOT NULL, binding TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('notice-pending','reserved','consumed')),
    notice_id INTEGER, PRIMARY KEY(queue_id,generation));`);
  return {
    beginNotice(p) {
      return (
        db
          .prepare(
            `INSERT INTO tier_transition_receipts(queue_id,generation,binding,state)
        VALUES(?,?,?,'notice-pending') ON CONFLICT(queue_id,generation) DO NOTHING`,
          )
          .run(p.queueId, p.generation, binding(p)).changes === 1
      );
    },
    reserve(p, notice) {
      if (!Number.isSafeInteger(notice?.id) || notice.id <= 0) return false;
      return (
        db
          .prepare(
            `UPDATE tier_transition_receipts SET state='reserved',notice_id=?
        WHERE queue_id=? AND generation=? AND binding=? AND state='notice-pending'`,
          )
          .run(notice.id, p.queueId, p.generation, binding(p)).changes === 1
      );
    },
    consume(p, now = Date.now()) {
      if (p.expiresAt <= now) return false;
      return (
        db
          .prepare(
            `UPDATE tier_transition_receipts SET state='consumed'
        WHERE queue_id=? AND generation=? AND binding=? AND state='reserved' AND notice_id IS NOT NULL`,
          )
          .run(p.queueId, p.generation, binding(p)).changes === 1
      );
    },
  };
}
