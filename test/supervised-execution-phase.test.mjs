import test from 'node:test';
import assert from 'node:assert/strict';
import { supervisedExecutionIdentity, supervisedExecutionPhase } from '../src/common/execution-phase.mjs';
const a = {
  number: 1,
  supervisedId: 'private-scope',
  executorId: 'slot',
  ordinaryAdmission: { queueId: 'queue', devId: 42, generation: 2, project: 'repo', executorId: 'slot' },
};
const task = { id: 'queue', devId: 42, queueGeneration: 2, project: 'repo', status: 'running', attempts: [a] };
const evidence = { identity: supervisedExecutionIdentity(task), observedAt: 1000, physical: { state: 'reserved' } };
const phase = (patch = {}) => supervisedExecutionPhase(task, { ...evidence, ...patch }, { now: 2000 });
test('occupied reservation is not activity; only exact observed dispatched running process can be green', () => {
  assert.equal(phase().phase, 'awaiting-dispatch');
  const p = { state: 'dispatched', drained: false, managerInvocation: 'a'.repeat(32), pid: '123' };
  assert.equal(phase({ physical: p }).phase, 'dispatched');
  assert.equal(phase({ physical: { ...p, runnerActive: true } }).phase, 'physically-running');
  assert.equal(phase({ physical: { ...p, pid: null, runnerActive: true } }).phase, 'unknown');
  assert.equal(phase({ physical: { state: 'drained-held', drained: true } }).phase, 'drained-held');
  assert.equal(phase({ physical: { state: 'drained-held', drained: false } }).phase, 'unknown');
  assert.equal(phase({ physical: p, lifecycleHeld: true }).phase, 'held');
  assert.equal(phase({ physical: { state: 'released' }, lifecycleHeld: true }).phase, 'released');
  assert.equal(phase({ physical: { state: 'stop-intent' } }).phase, 'reconciling');
  assert.equal(phase({ physical: { state: 'held-identity' } }).phase, 'unknown');
});
test('stale, malformed and different scope/attempt are not activity, no private physical identifiers in output', () => {
  assert.equal(supervisedExecutionPhase(task, null, { now: 2000 }).phase, 'unknown');
  assert.equal(supervisedExecutionPhase(task, evidence, { now: 32000 }).phase, 'unknown');
  assert.equal(phase({ observedAt: 2001 }).phase, 'unknown');
  for (const k of Object.keys(evidence.identity))
    assert.equal(phase({ identity: { ...evidence.identity, [k]: 'wrong' } }).phase, 'unknown');
  const p = { state: 'dispatched', drained: false, managerInvocation: 'a'.repeat(32), pid: '123', runnerActive: true };
  assert.deepEqual(phase({ physical: p }), {
    schema: 1,
    queueId: 'queue',
    devId: 42,
    generation: 2,
    attempt: 1,
    executorId: 'slot',
    phase: 'physically-running',
    observedAt: 1000,
  });
  assert.equal(supervisedExecutionPhase({ ...task, attempts: [{ ...a, supervisedId: null }] }, evidence), null);
});
