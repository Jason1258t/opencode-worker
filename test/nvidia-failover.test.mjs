import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planNvidiaSameTierRetry, sameTierRetryOverride } from '../nvidia-failover.mjs';
import { modelTiers } from '../model-tiers.mjs';
import { providerModel } from '../model.mjs';
const now = 1760000000000;
const [superId, kimiId, glmId] = modelTiers.S;
const aId = modelTiers.A[0];
const previous = { model: providerModel(superId), provider: 'nvidia', executorId: 'main', number: 1 };
const task = { id: 'fixture', attempts: [previous], retryCount: 0 };
const result = {
  ok: false,
  retryable: true,
  resumeable: false,
  agentStarted: false,
  toolUsed: false,
  finishedAt: now,
  provenance: { queueId: task.id, attemptNumber: 1, rootSessionId: null },
  network: { operation: 'model', status: 503 },
};
const probe = (id, patch = {}) => ({
  id,
  provider: 'nvidia',
  tier: modelTiers.S.includes(id) ? 'S' : 'A',
  offered: ['nvidia'],
  status: 'available',
  checkedAt: now - 1000,
  ...patch,
});
const options = {
  task,
  attempt: previous,
  result,
  disposition: 'fresh-retry',
  modelSource: 'auto',
  requestedTier: 'S',
  availability: [probe(glmId), probe(kimiId), probe(superId)],
  now,
  random: () => 0,
  retryConfig: { retryBaseMs: 30000, retryMaxMs: 300000, maxAttempts: 4 },
};
const plan = (patch = {}) => planNvidiaSameTierRetry({ ...options, ...patch });

test('static policy order, same NVIDIA tier, and absolute wait; no existing session mutation', () => {
  const selected = plan();
  assert.equal(selected.action, 'retry');
  assert.equal(selected.model, providerModel(kimiId));
  assert.equal(selected.fromModel, previous.model);
  assert.equal(selected.notBefore, now + 30000);
  assert.equal(sameTierRetryOverride(selected, { task, provider: 'nvidia', now }), null);
  assert.equal(sameTierRetryOverride(selected, { task, provider: 'nvidia', now: now + 30000 }), selected.model);
  assert.equal(sameTierRetryOverride(selected, { task, provider: 'freellmapi', now: now + 30000 }), null);
  assert.equal(
    sameTierRetryOverride(selected, {
      task: { ...task, recovery: { sessionId: 'old' } },
      provider: 'nvidia',
      now: now + 30000,
    }),
    null,
  );
  assert.equal(
    sameTierRetryOverride({ ...selected, model: providerModel(aId) }, { task, provider: 'nvidia', now: now + 30000 }),
    null,
  );
  assert.equal(sameTierRetryOverride(selected, { task, provider: 'nvidia', now: selected.validUntil }), null);
});

test('does not turn a listed, out-of-date, timed-out, different-provider or lower-tier model into backup', () => {
  const noReserve = [
    probe(kimiId, { status: 'unavailable' }),
    probe(glmId, { status: 'unavailable' }),
    probe(aId),
    probe(kimiId, { provider: 'freellmapi', offered: ['freellmapi'] }),
  ];
  assert.deepEqual(plan({ availability: noReserve }), {
    action: 'hold',
    reason: 'no-fresh-same-tier-reserve',
    notBefore: now + 30000,
  });
  assert.equal(
    plan({ availability: [probe(kimiId, { checkedAt: now - 60_000 })], evidenceAgeMs: 60_000 }).action,
    'hold',
  );
  assert.equal(plan({ availability: [probe(kimiId, { checkedAt: now + 1 })] }).action, 'hold');
  assert.equal(plan({ availability: [probe(kimiId, { offered: [] })] }).action, 'hold');
  assert.equal(
    plan({ availability: [probe(kimiId), probe(kimiId, { checkedAt: now, status: 'unavailable' })] }).action,
    'hold',
  );
  assert.equal(plan({ availability: [probe(kimiId, { status: 'unverified' })] }).action, 'hold');
});

test('does not rerun an already tried model, or a candidate still cooling; may use independently ready GLM', () => {
  const prior = { ...previous, number: 0, model: providerModel(kimiId) };
  assert.equal(plan({ task: { ...task, attempts: [prior, previous] } }).model, providerModel(glmId));
  assert.equal(plan({ cooldownByModel: { [providerModel(kimiId)]: now + 60000 } }).model, providerModel(glmId));
  assert.equal(
    plan({ cooldownByModel: { [providerModel(kimiId)]: now + 60000, [providerModel(glmId)]: now + 60000 } }).action,
    'hold',
  );
});

test('Retry-After takes precedence; a provider-wide or unattributed 429 does not hop models', () => {
  const ratelimit = { ...result, network: { operation: 'model', status: 429 }, retryAfterMs: 240000 };
  assert.deepEqual(plan({ result: ratelimit }), {
    action: 'hold',
    reason: 'provider-rate-limit',
    notBefore: now + 240000,
  });
  const scoped = plan({ result: ratelimit, rateLimitScope: 'model' });
  assert.equal(scoped.action, 'retry');
  assert.equal(scoped.notBefore, now + 240000);
  assert.equal(plan({ result: { ...ratelimit, retryAfterMs: 3600000 }, rateLimitScope: 'model' }).action, 'hold');
  assert.equal(plan({ task: { ...task, notBefore: now + 300000 } }).notBefore, now + 300000);
});

test('fail closed on any existing/resumable session, actions, unknown provenance, team scope or pin', () => {
  for (const patch of [
    { toolUsed: true },
    { toolUsed: undefined },
    { agentStarted: true },
    { agentStarted: undefined },
    { sessionId: 'session' },
    { resumeable: true },
    { retryable: false },
    { setupBlocked: true },
    { provenance: { queueId: 'another', attemptNumber: 1, rootSessionId: null } },
    { provenance: { queueId: task.id, attemptNumber: 2, rootSessionId: null } },
    { provenance: { queueId: task.id, attemptNumber: 1, rootSessionId: 'existing' } },
  ])
    assert.equal(plan({ result: { ...result, ...patch } }).action, 'unchanged', JSON.stringify(patch));
  for (const patch of [
    { modelSource: 'manual' },
    { requestedTier: 'A' },
    { disposition: 'resume' },
    { task: { ...task, recovery: { sessionId: 'same' } } },
    { task: { ...task, retryCount: 3 } },
    { task: { ...task, cancelRequested: true } },
    { attempt: { ...previous, pilot: true } },
    { attempt: { ...previous, provider: 'freellmapi' } },
  ])
    assert.equal(plan(patch).action, 'unchanged');
});

test('only structured transient model failures accepted; repository/transport/auth errors do not switch', () => {
  for (const network of [
    { operation: 'git', status: 503 },
    { operation: 'model', status: 401 },
    { operation: 'model', status: 403 },
    { operation: 'model', status: 404 },
    { operation: 'model', status: 400 },
    { operation: 'catalog', status: 503 },
    { operation: 'model', status: null, cause: { code: 'ENOTFOUND' } },
    { operation: 'model', status: null, cause: { message: 'timed out' } },
  ])
    assert.equal(plan({ result: { ...result, network } }).action, 'unchanged');
  assert.equal(
    plan({
      result: { ...result, network: { operation: 'model', status: null, cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } } },
    }).action,
    'retry',
  );
});
