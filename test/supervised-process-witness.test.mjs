import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, linkSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  SupervisedProcessWitness,
  loadSupervisedEnrollment,
  sameProcessObservation,
  populatedCgroup,
  validSupervisedTaskRef,
} from '../supervised-process-witness.mjs';

test('TaskRef остаётся непрозрачной идентичностью выбранного TaskService', () => {
  for (const ref of ['tfc:workspace/project:7', 'sqlite:enrolled-task', '7', 'local-task-uuid'])
    assert.equal(validSupervisedTaskRef(ref), true);
  for (const ref of ['', '.', '..', 'capabilities', ' task', 'task\n', 'task\u0000other', 'x'.repeat(257), null])
    assert.equal(validSupervisedTaskRef(ref), false);
});

test('CLI rejects arbitrary paths/operations without systemctl command surface', () => {
  for (const args of [
    ['stop', 'a'.repeat(32)],
    ['launch', '../../tmp'],
    ['readback', 'a'.repeat(32), 'extra'],
  ]) {
    const result = spawnSync(process.execPath, ['supervised-witness-cli.mjs', ...args], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  }
  assert.throws(() => loadSupervisedEnrollment('../x', 'controller'));
  assert.throws(() => loadSupervisedEnrollment('a'.repeat(32), 'runner'));
});

test('historical frames reject symlinks, hardlinks, changed scope and wrong modes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'witness-kernel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const admission = {
    id: 'a'.repeat(32),
    project: 'example',
    devId: 1,
    generation: 1,
    attempt: 1,
    version: 1,
    expiresAt: Date.now() + 1000,
  };
  const launch = {
    admission,
    boot: '00000000-0000-4000-8000-000000000001',
    invocation: 'b'.repeat(32),
    cgroup: '/system.slice/ocw-supervised-' + admission.id + '.service',
    pid: '42',
  };
  const enrollment = {
    admission,
    managerInvocation: launch.invocation,
    ref: 'tfc:test/example:1',
    request: { invocation: launch.invocation },
  };
  // Только проверка ядра: у рабочего конструктора нет внедрения зависимостей или подмены пути.
  const witness = Object.assign(Object.create(SupervisedProcessWitness.prototype), {
    dir,
    uid: process.getuid(),
    gid: process.getgid(),
    enrollment,
    unit: 'ocw-supervised-' + admission.id + '.service',
  });
  const file = join(dir, 'launch.json');
  const frame = { ref: enrollment.ref, devId: 1, request: enrollment.request, launch };
  const save = () => writeFileSync(file, JSON.stringify(frame), { mode: 0o640 });
  save();
  assert.deepEqual(witness.launch(admission), launch);
  const recovered = Object.assign(Object.create(SupervisedProcessWitness.prototype), witness);
  assert.deepEqual(recovered.launch(admission), launch);
  chmodSync(file, 0o644);
  assert.throws(() => witness.launch(admission));
  chmodSync(file, 0o640);
  linkSync(file, join(dir, 'other'));
  assert.throws(() => witness.launch(admission));
  rmSync(join(dir, 'other'));
  rmSync(file);
  symlinkSync(join(dir, 'target'), file);
  assert.throws(() => witness.launch(admission));
  rmSync(file);
  save();
  assert.throws(() => witness.launch({ ...admission, attempt: 2 }));
});

test('kernel comparison holds stale PID, invocation, UID, boot and populated cgroup', () => {
  const bind = { boot: 'boot', invocation: 'manager', pid: '42', cgroup: '/system.slice/exact.service' };
  const state = {
    InvocationID: 'manager',
    ExecMainPID: '42',
    ControlGroup: bind.cgroup,
    User: '1002',
    DynamicUser: 'no',
  };
  assert.equal(sameProcessObservation(bind, state, 'boot', 1002), true);
  for (const change of [
    { InvocationID: 'replaced' },
    { ExecMainPID: '43' },
    { ControlGroup: '/other' },
    { User: '1003' },
    { DynamicUser: 'yes' },
  ])
    assert.equal(sameProcessObservation(bind, { ...state, ...change }, 'boot', 1002), false);
  assert.equal(sameProcessObservation(bind, state, 'new-boot', 1002), false);
  assert.equal(populatedCgroup('populated 1\nfrozen 0', false), false);
  assert.equal(populatedCgroup('populated 0\nfrozen 0', false), true);
});
