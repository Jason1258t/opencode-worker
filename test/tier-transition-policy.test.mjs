import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { modelTiers } from '../model-tiers.mjs';
import {
  createTierTransitionReceipts,
  planAuthorizedTierTransition,
  reserveNotifiedTierTransition,
} from '../tier-transition-policy.mjs';

const now = 100_000;
const task = { id: 'synthetic', project: 'fixture', devId: 900, queueGeneration: 3, status: 'pending', attempts: [] };
const approval = {
  queueId: task.id,
  project: task.project,
  devId: task.devId,
  generation: 3,
  provider: 'nvidia',
  fromTier: 'B',
  toTier: 'A',
  promotionPolicy: 'current-adjacent-B-to-A',
  expiresAt: now + 30_000,
};
const row = (tier, id, status) => ({
  tier,
  id,
  status,
  offered: ['nvidia'],
  provider: 'nvidia',
  checkedAt: now - 1000,
  definitive: true,
});
const evidence = [
  ...modelTiers.B.map((id) => row('B', id, 'unavailable')),
  ...modelTiers.C.map((id) => row('C', id, 'disabled')),
  row('A', modelTiers.A[0], 'available'),
];
const input = { task, approval, evidence, requestedTier: 'B', launchEligible: true, now };

test('only exact untouched task, fresh NVIDIA and historical order are eligible', () => {
  const planned = planAuthorizedTierTransition(input);
  assert.equal(planned.direction, 'promotion');
  assert.equal(planned.model, 'nvidia/' + modelTiers.A[0]);
  assert.equal(planAuthorizedTierTransition({ ...input, approval: null }).action, 'hold');
  assert.equal(planAuthorizedTierTransition({ ...input, launchEligible: false }).reason, 'not-queue-eligible');
  const demotion = planAuthorizedTierTransition({
    ...input,
    approval: { ...approval, toTier: 'C' },
    evidence: [...evidence.filter((e) => e.tier !== 'C'), row('C', modelTiers.C[0], 'available')],
  });
  assert.equal(demotion.direction, 'demotion');
  assert.equal(planAuthorizedTierTransition({ ...input, task: { ...task, attempts: [{}] } }).action, 'hold');
  assert.equal(planAuthorizedTierTransition({ ...input, now: approval.expiresAt }).action, 'hold');
  assert.equal(planAuthorizedTierTransition({ ...input, approval: { ...approval, toTier: 'S' } }).action, 'hold');
  assert.equal(
    planAuthorizedTierTransition({
      ...input,
      evidence: [...evidence, { ...row('B', modelTiers.B[0], 'available'), checkedAt: now }],
    }).reason,
    'same-tier-still-available',
  );
  assert.equal(
    planAuthorizedTierTransition({ ...input, evidence: evidence.filter((e) => e.tier !== 'C') }).reason,
    'earlier-allowed-tier-not-proven-unavailable',
  );
});

test('missing notice, changed proof and consumed reservation never permit a transition', async () => {
  let writes = 0;
  let consumed = false;
  const adapter = {
    readInputs: async () => input,
    beginNotice: async () => true,
    notify: async () => ({ id: 'exact' }),
    verifyNotice: async (receipt) => receipt.id === 'exact',
    reserve: async () => {
      writes++;
      if (consumed) return false;
      consumed = true;
      return true;
    },
  };
  assert.equal(
    (await reserveNotifiedTierTransition({ ...adapter, verifyNotice: async () => false })).reason,
    'notification-not-verified',
  );
  assert.equal(writes, 0);
  let reads = 0;
  assert.equal(
    (
      await reserveNotifiedTierTransition({
        ...adapter,
        readInputs: async () => (++reads === 1 ? input : { ...input, now: approval.expiresAt }),
      })
    ).reason,
    'eligibility-changed',
  );
  assert.equal(writes, 0);
  assert.equal((await reserveNotifiedTierTransition(adapter)).action, 'reserved');
  assert.equal((await reserveNotifiedTierTransition(adapter)).reason, 'reservation-refused');
});

test('archival B promotion ambiguity and lost tracker receipt stay closed across restart', async () => {
  const ambiguous = { ...input, approval: { ...approval, promotionPolicy: undefined } };
  assert.equal(planAuthorizedTierTransition(ambiguous).reason, 'ambiguous-archived-promotion-policy');
  const db = new DatabaseSync(':memory:');
  try {
    let calls = 0;
    const run = (store, lost = false) =>
      reserveNotifiedTierTransition({
        readInputs: async () => input,
        beginNotice: store.beginNotice,
        notify: async () => {
          calls++;
          if (lost) throw new Error('lost');
          return { id: 42 };
        },
        verifyNotice: async (notice) => notice.id === 42,
        reserve: store.reserve,
      });
    const first = createTierTransitionReceipts(db);
    assert.equal((await run(first, true)).reason, 'transition-evidence-unavailable');
    const restarted = createTierTransitionReceipts(db);
    assert.equal((await run(restarted)).reason, 'notice-intent-already-recorded');
    assert.equal(calls, 1);
    const other = { ...input, task: { ...task, queueGeneration: 4 }, approval: { ...approval, generation: 4 } };
    const plan = planAuthorizedTierTransition(other);
    assert.equal(restarted.beginNotice(plan), true);
    assert.equal(restarted.consume(plan, now), false);
    assert.equal(restarted.reserve(plan, { id: 43 }), true);
    assert.equal(restarted.consume(plan, now), true);
    assert.equal(restarted.consume(plan, now), false);
  } finally {
    db.close();
  }
});
