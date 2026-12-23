import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  driveEngineeringSuccess,
  lifecyclePolicyAllows,
  neverAdmittedPermitCandidate,
} from '../tools/engineering-lifecycle.mjs';
import { poolSha256, canonicalEngineeringJson } from '../src/common/index.mjs';

function fixture({ failure, wrongReport } = {}) {
  const calls = [],
    storage = new Map(),
    criterion = 'Independent pinned check passes';
  const input = {
    project: 'project-a',
    repository: 'owner/project-a',
    policySha256: 'a'.repeat(64),
    checks: [{ id: 'contract', argv: ['node', '--test', 'test.mjs'] }],
  };
  const ctx = {
    e: { devId: 42, ref: 'dev:42' },
    r: { claimIdentity: randomUUID(), invocation: randomUUID() },
    slot: { scopeHash: 'b'.repeat(64), id: 'c'.repeat(32) },
    candidate: { input },
    pins: { pairScope: Array(14).fill(null) },
  };
  ctx.pins.pairScope[13] = criterion;
  const policy = {
    schema: 1,
    enabled: true,
    projects: [
      {
        project: input.project,
        repository: input.repository,
        policySha256: input.policySha256,
        checksSha256: poolSha256(canonicalEngineeringJson(input.checks)),
        criterionSha256: poolSha256(criterion),
      },
    ],
  };
  const observed = { managerInvocation: 'd'.repeat(32), boot: randomUUID(), saved: { pid: 123 } };
  const artifact = { sourceCommit: 'e'.repeat(40), changes: [] };
  const digest = poolSha256(JSON.stringify(artifact));
  const effect = { artifactSha256: digest };
  const scope = { artifact: digest, reportId: 7 };
  let completion = null;
  const io = {
    has: (area, name) => storage.has(area + '/' + name),
    get: (area, name) => storage.get(area + '/' + name),
    put: (area, name, value) => {
      const key = area + '/' + name;
      if (storage.has(key)) assert.deepEqual(storage.get(key), value);
      else storage.set(key, value);
      return value;
    },
    hold: (reason) => {
      calls.push('hold');
      io.put('operator', 'lifecycle-hold.json', { reason });
      return { state: 'held', reason };
    },
    collect: async () => {
      calls.push('collect');
      io.put('operator', 'artifact.json', {
        action: 'collect',
        scopeHash: ctx.slot.scopeHash,
        invocation: observed.managerInvocation,
        boot: observed.boot,
        pid: observed.saved.pid,
        artifact,
      });
    },
    unit: async (role) => {
      calls.push(role);
      if (role === failure) throw Error('unverified');
      if (role === 'engineering-prepare') return { semanticReceipt: { verified: true }, effect, checkScope: scope };
      if (role === 'review-approve') return { scope, operatorSignature: 'test-operator' };
      if (role === 'engineering-execute') return { state: 'verified', receipt: { record: { effect } } };
      if (role === 'review-check') return { scope, signature: 'test-effect', operatorSignature: 'test-operator' };
      if (role === 'review-witness') return { verified: true };
      throw Error('unexpected role');
    },
    readFence: async () => {
      calls.push('fence');
      return { fence: 'f'.repeat(64) };
    },
    effect: async () => {
      calls.push('effect');
      io.put('operator', 'effect.json', { verified: true });
    },
    completion: () => completion,
  };
  const post = async (ref, operation, body) => {
    assert.equal(ref, ctx.e.ref);
    calls.push(operation);
    if (operation === 'reconciliation-report') {
      assert.equal(body.artifact, digest);
      return { schema: 1, taskId: wrongReport ? 99 : 42, ...body, reportId: 7, recordedAt: 1234, replayed: false };
    }
    assert.equal(operation, 'reconciliation-check-signed');
    return { applied: { done: [] } };
  };
  return {
    ctx,
    observed,
    policy,
    calls,
    io,
    run: () => driveEngineeringSuccess(ctx, observed, { post, policy, io }),
    seal: () => {
      completion = {
        completionId: io.get('lifecycle', 'report-intent.json').completionId,
        start: { claimIdentity: ctx.r.claimIdentity },
        reportId: 7,
      };
      return completion;
    },
  };
}

test('engineering phase driver preserves real role order and immutable completion across repeated ticks', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), { state: 'waiting-controller-seal' });
  assert.deepEqual(f.calls, [
    'collect',
    'reconciliation-report',
    'engineering-prepare',
    'review-approve',
    'engineering-execute',
    'review-check',
    'reconciliation-check-signed',
    'fence',
    'effect',
  ]);
  const seal = f.seal();
  assert.deepEqual(await f.run(), { state: 'waiting-canonical-terminal' });
  assert.deepEqual(await f.run(), { state: 'waiting-canonical-terminal' });
  assert.equal(f.calls.filter((x) => x === 'review-witness').length, 1);
  assert.equal(f.calls.length, 10);
  assert.equal(f.io.get('operator', 'fence.json').completionId, seal.completionId);
});

test('semantic failure or unknown Git effect durably hold without repeat or fabricated success', async () => {
  for (const [failure, reason] of [
    ['engineering-prepare', 'objective-semantic-check-failed-or-unverified'],
    ['engineering-execute', 'git-effect-unknown-or-unverified'],
  ]) {
    const f = fixture({ failure });
    assert.deepEqual(await f.run(), { state: 'held', reason });
    const calls = [...f.calls];
    assert.deepEqual(await f.run(), { state: 'held', reason });
    assert.deepEqual(f.calls, calls);
    assert.ok(!f.calls.includes('review-witness'));
    assert.ok(!f.calls.includes('reconciliation-check-signed'));
  }
});

test('root approval is exact policy, criterion, checks and report identity', async () => {
  const f = fixture({ wrongReport: true });
  assert.equal(lifecyclePolicyAllows(f.policy, f.ctx.candidate, 'wrong criterion'), false);
  assert.equal(lifecyclePolicyAllows(f.policy, f.ctx.candidate, f.ctx.pins.pairScope[13]), true);
  await assert.rejects(f.run(), /held/);
  assert.ok(!f.calls.includes('engineering-prepare'));
});

test('automatic never-admitted permit only for canceled exact never-dispatched start intent', () => {
  const row = { phase: 'start-intent', stop: 1, receipt: null };
  const broker = { state: 'reserved', manager: null, pid: null };
  assert.equal(neverAdmittedPermitCandidate(row, broker, true), true);
  assert.equal(neverAdmittedPermitCandidate(row, broker, false), false);
  for (const bad of [{ stop: 0 }, { receipt: '{}' }, { phase: 'consumed' }])
    assert.equal(neverAdmittedPermitCandidate({ ...row, ...bad }, broker, true), false);
  for (const bad of [{ state: 'dispatched' }, { manager: 'actual' }, { pid: 123 }])
    assert.equal(neverAdmittedPermitCandidate(row, { ...broker, ...bad }, true), false);
});
