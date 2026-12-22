import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  validateSupervisedLaunch,
  supervisedEffectBinding,
  validateSupervisedTerminal,
  validateSupervisedEffect,
} from '../supervised-evidence.mjs';

function evidence() {
  const admission = {
    id: 'a'.repeat(32),
    project: 'example',
    devId: 7,
    generation: 2,
    attempt: 1,
    version: 1,
    expiresAt: Date.now() + 1000,
  };
  const request = {
    queueId: randomUUID(),
    generation: 2,
    attempt: 1,
    project: 'example',
    expectedRev: 3,
    claimIdentity: randomUUID(),
    executorId: 'freellmapi',
    profileId: 'ordinary-local-code-v1',
    branch: 'feat/example',
    invocation: randomUUID(),
  };
  const enrollment = { admission, request, ref: 'tfc:demo/example:7', devId: 7, managerInvocation: 'b'.repeat(32) };
  const frame = {
    ref: enrollment.ref,
    devId: 7,
    request,
    launch: {
      admission,
      boot: randomUUID(),
      invocation: enrollment.managerInvocation,
      cgroup: `/system.slice/ocw-supervised-${admission.id}.service`,
      pid: '42',
    },
  };
  const binding = supervisedEffectBinding(enrollment, frame);
  const terminal = {
    admission,
    boot: binding.boot,
    invocation: binding.invocation,
    cgroup: binding.cgroup,
    phase: 'process-exited-success',
    exit: 0,
  };
  const effect = {
    schema: 1,
    binding,
    checkerId: 'project-checker',
    checks: 'passed',
    delivery: 'verified',
    fence: 'c'.repeat(64),
    kind: 'accepted',
    recordedAt: Date.now(),
    reportId: 19,
  };
  return { enrollment, frame, binding, terminal, effect };
}

test('historical launch preserves manager identity separately from launch-request UUID', () => {
  const { enrollment, frame } = evidence();
  assert.notEqual(enrollment.request.invocation, enrollment.managerInvocation);
  assert.deepEqual(validateSupervisedLaunch(enrollment, frame), frame);
  for (const mutate of [
    (f) => {
      f.request.attempt++;
    },
    (f) => {
      f.ref = 'tfc:other/example:7';
    },
    (f) => {
      f.launch.invocation = 'd'.repeat(32);
    },
    (f) => {
      f.launch.cgroup = '/system.slice/foreign.service';
    },
    (f) => {
      f.launch.pid = '0';
    },
    (f) => {
      f.launch.admission.generation++;
    },
    (f) => {
      f.token = 'must-not-be-emitted';
    },
  ]) {
    const changed = structuredClone(frame);
    mutate(changed);
    assert.throws(() => validateSupervisedLaunch(enrollment, changed));
  }
});

test('terminal evidence remains process-only and exact target is mandatory', () => {
  const { enrollment, frame, binding, terminal } = evidence();
  assert.deepEqual(validateSupervisedTerminal(enrollment, frame, terminal, binding), terminal);
  for (const changed of [
    { ...terminal, phase: 'verified-synthetic-effect' },
    { ...terminal, exit: 1 },
    { ...terminal, phase: 'definitive-process-failure', exit: 256 },
    { ...terminal, boot: randomUUID() },
  ])
    assert.throws(() => validateSupervisedTerminal(enrollment, frame, changed, binding));
  assert.throws(() =>
    validateSupervisedTerminal(enrollment, frame, terminal, { ...binding, claimIdentity: randomUUID() }),
  );
  assert.deepEqual(
    validateSupervisedTerminal(
      enrollment,
      frame,
      { ...terminal, phase: 'definitive-process-failure', exit: 73 },
      binding,
    ).exit,
    73,
  );
});

test('only independent accepted or confirmed-no-effect records can pass effect validation', () => {
  const { effect, binding } = evidence();
  assert.deepEqual(validateSupervisedEffect(effect, binding, 'project-checker'), effect);
  for (const changed of [
    null,
    { ...effect, checkerId: 'runner' },
    { ...effect, checks: 'not-run' },
    { ...effect, delivery: 'pending' },
    { ...effect, reportId: null },
    { ...effect, recordedAt: Date.now() + 60000 },
    { ...effect, binding: { ...binding, queueId: randomUUID() } },
    { ...effect, stdout: 'success' },
  ])
    assert.throws(() => validateSupervisedEffect(changed, binding, 'project-checker'));
  const noEffect = {
    ...effect,
    kind: 'releasable',
    checks: 'not-run',
    delivery: 'confirmed-no-effect',
    reportId: null,
  };
  assert.deepEqual(validateSupervisedEffect(noEffect, binding, 'project-checker'), noEffect);
});

test('evidence CLI cannot select an arbitrary file or execute an operation', () => {
  for (const args of [
    ['start', 'a'.repeat(32), 'checker'],
    ['launch', '../../tmp', 'checker'],
    ['effect', 'a'.repeat(32), 'checker', 'extra'],
  ]) {
    const result = spawnSync(process.execPath, ['supervised-evidence.mjs', ...args], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  }
});
