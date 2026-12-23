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

import { inspectReview, reviewScope, checkCounter, counterData } from '../supervised-review.mjs';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, unlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Проверяющий сопоставляет снимок, единственный Markdown и копию после остановки', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o700);
  const workspace = join(dir, 'review'),
    file = join(workspace, 'review.md'),
    copy = join(dir, 'ordinary-docs-review.md');
  mkdirSync(workspace);
  const docs = {
    runnerUid: process.getuid(),
    sourceCommit: 'a'.repeat(40),
    files: [{ path: 'in.md', sha256: createHash('sha256').update('data').digest('hex') }],
  };
  writeFileSync(join(workspace, 'in.md'), 'data');
  writeFileSync(file, 'ok');
  writeFileSync(copy, 'ok');
  assert.equal((await inspectReview(dir, docs)).changes[0].lines, 1);
  writeFileSync(copy, 'no');
  await assert.rejects(inspectReview(dir, docs));
  unlinkSync(copy);
  symlinkSync(file, copy);
  await assert.rejects(inspectReview(dir, docs));
  unlinkSync(copy);
  for (const target of [file, copy]) writeFileSync(target, 'line\n'.repeat(61));
  await assert.rejects(inspectReview(dir, docs));
  for (const target of [file, copy]) writeFileSync(target, 'ok');
  writeFileSync(join(workspace, 'in.md'), 'altered');
  await assert.rejects(inspectReview(dir, docs));
});

test('Оператор закрепляет SHA результата, номер отчёта, срок и точную попытку', () => {
  const keys = generateKeyPairSync('ed25519'),
    wrong = generateKeyPairSync('ed25519');
  const request = {
    queueId: randomUUID(),
    claimIdentity: randomUUID(),
    invocation: randomUUID(),
    attempt: 1,
    generation: 1,
    expectedRev: 9,
    project: 'docs',
    branch: 'feat/doc',
  };
  const p = [
    'a',
    'controller',
    'operator',
    5,
    'docs',
    'feat/doc',
    request.queueId,
    1,
    1,
    9,
    request.invocation,
    'a'.repeat(40),
    null,
    'Проверка',
    keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  ];
  const artifact = { sourceCommit: p[11], changes: [{ file: 'review.md' }] };
  const expected = reviewScope(p, request, artifact, 10);
  const scope = { ...expected, issuedAt: 10, validUntil: 10010 };
  const signWith = (k) => ({
    scope,
    operatorSignature: sign(null, counterData(p, scope), k.privateKey).toString('base64'),
  });
  const approval = signWith(keys);
  assert.deepEqual(checkCounter(p, expected, approval, 20), scope);
  assert.throws(() => checkCounter(p, expected, signWith(wrong), 20));
  assert.throws(() => checkCounter(p, expected, approval, 10010));
  assert.throws(() => checkCounter(p, { ...expected, reportId: 11 }, approval, 20));
  assert.throws(() => checkCounter(p, reviewScope(p, request, { ...artifact, changes: [] }, 10), approval, 20));
  assert.throws(() => reviewScope(p, { ...request, invocation: randomUUID() }, artifact, 10));
});
