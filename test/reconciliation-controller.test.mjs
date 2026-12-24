import { registerTaskServiceAdmission } from '../task-service-reconciliation.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openReconciliationController } from '../reconciliation-controller.mjs';
import { openTerminalReconciliationOutbox } from '../terminal-reconciliation.mjs';

const boot = '00000000-0000-4000-8000-000000000001';
const cgroup = '/system.slice/ocw-isolated-proof-fixture-lifecycle.service';
const scope = Object.freeze({
  admissionId: '4'.repeat(32),
  queueId: '00000000-0000-4000-8000-000000000002',
  devId: 71002,
  project: 'fixture-site',
  generation: 2,
  attempt: 1,
  profileId: 'isolated-test',
  executorId: 'main',
  checkerId: 'fixture-operator',
});
const fence = 'a'.repeat(64);
const start = Object.freeze({
  schema: 1,
  state: 'current',
  holder: 'ocworker',
  project: scope.project,
  devId: scope.devId,
  queueId: scope.queueId,
  generation: scope.generation,
  attempt: scope.attempt,
  claimIdentity: randomUUID(),
  committedRev: 4,
});
const now0 = 30_000;

function receipt(intent, status = 'review') {
  return {
    schema: 1,
    devId: intent.devId,
    committedRev: intent.baseRev + 1,
    completionId: intent.completionId,
    status,
    recordedAt: now0,
    intentDigest: createHash('sha256')
      .update(
        JSON.stringify([
          intent.devId,
          intent.attempt,
          intent.baseRev,
          intent.claimIdentity,
          intent.completionId,
          intent.fence,
          intent.generation,
          intent.queueId,
        ]),
      )
      .digest('hex'),
  };
}

async function fixture(t, { tracker, options, open = true } = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'ocw-fixed-controller-test-'));
  const filename = path.join(temp, 'controller.db');
  const box = openTerminalReconciliationOutbox(path.join(temp, 'outbox.db'));
  let current = now0;
  let controller;
  let effect = null;
  let proof = null;
  let calls = [];
  let reads = 0;
  const admission = {
    id: scope.admissionId,
    devId: scope.devId,
    generation: scope.generation,
    attempt: scope.attempt,
    project: scope.project,
    version: 1,
    expiresAt: current + 120_000,
  };
  const launch = { admission, boot, invocation: 'b'.repeat(32), cgroup, pid: '12451' };
  const spec = { launch, startReceipt: start, queuedRev: 3, profileId: scope.profileId, executorId: scope.executorId };
  const expectedBinding = {
    admissionId: admission.id,
    executorId: scope.executorId,
    profileId: scope.profileId,
    boot,
    invocation: launch.invocation,
    cgroup,
    claimIdentity: start.claimIdentity,
    queueId: start.queueId,
    generation: start.generation,
    attempt: start.attempt,
    devId: start.devId,
    project: start.project,
    baseRev: start.committedRev,
  };
  const defaultTracker = {
    async deliver(intent) {
      calls.push(intent);
      return { state: 'committed', receipt: receipt(intent) };
    },
    async readReceipt() {
      reads++;
      return null;
    },
  };
  const make = () =>
    openReconciliationController({
      enabled: true,
      filename,
      scope,
      outbox: box,
      readWitness: (target) => {
        assert.deepEqual(target, expectedBinding);
        return proof;
      },
      readEffectReceipt: (target) => {
        assert.deepEqual(target, expectedBinding);
        return effect;
      },
      now: () => current,
      retryDelayMs: 1,
      tracker: { ...defaultTracker, ...tracker },
      ...options,
    });
  if (open) controller = make();
  t.after(async () => {
    controller?.close();
    box.close();
    await rm(temp, { recursive: true, force: true });
  });
  return {
    box,
    filename,
    spec,
    make,
    get controller() {
      return controller;
    },
    restart() {
      controller.close();
      controller = make();
    },
    get calls() {
      return calls;
    },
    get reads() {
      return reads;
    },
    advance(ms) {
      current += ms;
    },
    prove() {
      proof = { admission, invocation: launch.invocation, boot, cgroup, phase: 'verified-synthetic-effect', exit: 0 };
      effect = {
        binding: expectedBinding,
        schema: 1,
        checkerId: scope.checkerId,
        recordedAt: current,
        kind: 'accepted',
        checks: 'passed',
        delivery: 'verified',
        fence,
        reportId: 42,
      };
      return { proof, effect };
    },
    setProof(v) {
      proof = v;
    },
    setEffect(v) {
      effect = v;
    },
  };
}

test('disabled makes no storage or capability calls; exact admission is immutable', async (t) => {
  const f = await fixture(t, { open: false });
  assert.equal(openReconciliationController({ filename: f.filename }), null);
  await assert.rejects(stat(f.filename), { code: 'ENOENT' });
  const a = f.make();
  t.after(() => a.close());
  assert.throws(() => a.recordAdmission({ ...f.spec, queuedRev: 1 }), /start receipt/);
  assert.throws(() => a.recordAdmission({ ...f.spec, profileId: 'runner-change' }), /controller admission/);
  assert.equal(a.recordAdmission(f.spec).state, 'admitted');
  assert.equal(a.recordAdmission(f.spec).state, 'admitted');
  const other = { ...f.spec, launch: { ...f.spec.launch, invocation: 'd'.repeat(32) } };
  assert.throws(() => a.recordAdmission(other), /Cannot replace/);
  assert.equal((await a.tick()).state, 'admitted');
});

test('missing independent effect cannot write; runner result and wrong invocation do not attest', async (t) => {
  const f = await fixture(t);
  f.controller.recordAdmission(f.spec);
  const { proof } = f.prove();
  f.setEffect(null);
  assert.equal((await f.controller.tick()).state, 'admitted');
  assert.equal(f.calls.length, 0);
  f.setProof({ ...proof, result: { ok: true } });
  assert.equal((await f.controller.tick()).reason, 'terminal-witness-mismatch');
  assert.equal(f.calls.length, 0);
});

test('definitive witness cancellation holds even if matching historical proof later appears', async (t) => {
  const f = await fixture(t);
  f.controller.recordAdmission(f.spec);
  f.setProof({ phase: 'held-cancelled-unconfirmed' });
  assert.equal((await f.controller.tick()).reason, 'terminal-witness-unsafe');
  f.prove();
  assert.equal((await f.controller.tick()).state, 'held');
  assert.equal(f.calls.length, 0);
});

test('durable sealed fence resolves a lost receipt via read-only at exhausted budget after restart', async (t) => {
  let committed;
  let delivered;
  let sends = 0;
  let reads = 0;
  const f = await fixture(t, {
    options: { maxAttempts: 1 },
    tracker: {
      async deliver(i) {
        sends++;
        delivered = i;
        committed = receipt(i);
        return { state: 'unknown' };
      },
      async readReceipt(i) {
        reads++;
        assert.deepEqual(i, delivered);
        return committed;
      },
    },
  });
  f.controller.recordAdmission(f.spec);
  f.prove();
  assert.deepEqual(await f.controller.tick(), { state: 'sealed', attempts: 1 });
  f.setEffect(null);
  f.setProof(null);
  f.restart();
  f.advance(1);
  assert.deepEqual(await f.controller.tick(), { state: 'committed', attempts: 1 });
  assert.equal(sends, 1);
  assert.equal(reads, 1);
  assert.deepEqual(f.box.pending(), []);
  assert.equal((await f.controller.tick()).state, 'committed');
  assert.equal(reads, 1);
});

test('a same-revision human CAS conflict is held; never asks for another fence', async (t) => {
  let writes = 0;
  const f = await fixture(t, {
    tracker: {
      async deliver(i) {
        writes++;
        assert.equal(i.fence, fence);
        return { state: 'conflict' };
      },
    },
  });
  f.controller.recordAdmission(f.spec);
  const { effect } = f.prove();
  assert.deepEqual(await f.controller.tick(), { state: 'held', attempts: 1, reason: 'conflict' });
  f.setEffect({ ...effect, fence: 'd'.repeat(64) });
  f.restart();
  assert.equal((await f.controller.tick()).reason, 'conflict');
  assert.equal(writes, 1);
  assert.deepEqual(f.box.pending(), []);
});

test('failure requires separate positive no-effect proof, and a wrong receipt cannot settle as delivered', async (t) => {
  let sent;
  const f = await fixture(t, {
    tracker: {
      async deliver(i) {
        sent = i;
        return { state: 'committed', receipt: receipt(i, 'review') };
      },
    },
  });
  f.controller.recordAdmission(f.spec);
  const { proof, effect } = f.prove();
  f.setProof({ ...proof, phase: 'definitive-process-failure', exit: 9 });
  f.setEffect(null);
  assert.equal((await f.controller.tick()).state, 'admitted');
  f.setEffect({ ...effect, kind: 'releasable', checks: 'not-run', delivery: 'confirmed-no-effect', reportId: null });
  assert.equal((await f.controller.tick()).reason, 'unexpected-receipt-status');
  assert.equal(sent.fence, fence);
  assert.deepEqual(f.box.pending(), []);
});

test('concurrent restarted controller cannot steal a live reservation; exhaustion without receipt holds', async (t) => {
  let enter;
  let release;
  let writes = 0;
  const started = new Promise((resolve) => {
    enter = resolve;
  });
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, {
    options: { maxAttempts: 1 },
    tracker: {
      async deliver() {
        writes++;
        enter();
        await wait;
        return { state: 'unknown' };
      },
    },
  });
  f.controller.recordAdmission(f.spec);
  f.prove();
  const pending = f.controller.tick();
  await started;
  const alternate = f.make();
  try {
    assert.equal((await alternate.tick()).state, 'sealed');
    assert.equal(writes, 1);
    release();
    await pending;
    f.advance(1);
    assert.deepEqual(await alternate.tick(), { state: 'held', attempts: 1, reason: 'attempt-budget-exhausted' });
    assert.equal(f.reads, 1);
    assert.deepEqual(f.box.pending(), []);
  } finally {
    release();
    alternate.close();
  }
});

test('deadline holds without a write when no verified effect appears', async (t) => {
  const f = await fixture(t, { options: { timeoutMs: 3 } });
  f.controller.recordAdmission(f.spec);
  f.advance(3);
  assert.equal((await f.controller.tick()).reason, 'proof-timeout');
  assert.equal(f.calls.length, 0);
});

test('one bounded retry uses the exact intent; separate verified no-effect failure can become todo', async (t) => {
  const calls = [];
  const f = await fixture(t, {
    tracker: {
      async deliver(i) {
        calls.push(i);
        return calls.length === 1 ? { state: 'unknown' } : { state: 'committed', receipt: receipt(i, 'todo') };
      },
    },
  });
  f.controller.recordAdmission(f.spec);
  const { proof, effect } = f.prove();
  f.setProof({ ...proof, phase: 'definitive-process-failure', exit: 9 });
  f.setEffect({ ...effect, kind: 'releasable', checks: 'not-run', delivery: 'confirmed-no-effect', reportId: null });
  assert.equal((await f.controller.tick()).state, 'sealed');
  f.advance(1);
  assert.deepEqual(await f.controller.tick(), { state: 'committed', attempts: 2 });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
});

test('effect for another invocation or unapproved delivery cannot issue a request', async (t) => {
  const f = await fixture(t);
  f.controller.recordAdmission(f.spec);
  const { effect } = f.prove();
  f.setEffect({ ...effect, binding: { ...effect.binding, invocation: 'd'.repeat(32) } });
  assert.equal((await f.controller.tick()).reason, 'effect-receipt-mismatch');
  assert.equal(f.calls.length, 0);
});

test('ordered stop is durable before I/O, blocks sends and remains unconfirmed until Pack revoke', async (t) => {
  let decision = 'unknown';
  let revokes = 0;
  const f = await fixture(t, {
    options: { orderedControl: true },
    tracker: {
      async revoke(x) {
        assert.deepEqual(x, start);
        revokes++;
        return { state: decision };
      },
    },
  });
  f.controller.recordAdmission(f.spec);
  f.prove();
  assert.deepEqual(await f.controller.stop(), { state: 'stopping', attempts: 0, reason: 'operator-request' });
  assert.equal(revokes, 1);
  f.restart();
  assert.deepEqual(await f.controller.tick(), { state: 'stopping', attempts: 0, reason: 'operator-request' });
  assert.equal(revokes, 1);
  assert.equal(f.calls.length, 0);
  decision = 'revoked';
  assert.deepEqual(await f.controller.stop(), { state: 'held', attempts: 0, reason: 'ordered-revoked' });
  assert.equal(revokes, 2);
});

test('in-flight terminal result cannot overwrite a stopping ledger; exact Pack winner resolves it', async (t) => {
  let enter,
    release,
    sent,
    decision = 'unknown';
  const starting = new Promise((resolve) => {
    enter = resolve;
  });
  const halted = new Promise((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, {
    options: { orderedControl: true },
    tracker: {
      async deliver(i) {
        sent = i;
        enter();
        await halted;
        return { state: 'committed', receipt: receipt(i) };
      },
      async revoke() {
        return { state: decision };
      },
      async readReceipt(i) {
        assert.deepEqual(i, sent);
        return receipt(i);
      },
    },
  });
  f.controller.recordAdmission(f.spec);
  f.prove();
  const running = f.controller.tick();
  await starting;
  try {
    assert.equal((await f.controller.stop()).state, 'stopping');
  } finally {
    release();
  }
  assert.equal((await running).state, 'stopping');
  assert.equal(f.box.pending().length, 1);
  decision = 'committed';
  assert.deepEqual(await f.controller.stop(), { state: 'committed', attempts: 1, reason: 'terminal-won-order' });
  assert.deepEqual(f.box.pending(), []);
});

test('independent Pack proof acknowledgement survives restart without spending terminal sends', async (t) => {
  let ready = false;
  const offered = [];
  const f = await fixture(t, {
    options: {
      prepareDelivery(intent) {
        offered.push(intent);
        return ready;
      },
    },
  });
  f.controller.recordAdmission(f.spec);
  f.prove();
  assert.deepEqual(await f.controller.tick(), { state: 'sealed', attempts: 0 });
  assert.equal(f.calls.length, 0);
  f.restart();
  assert.deepEqual(await f.controller.tick(), { state: 'sealed', attempts: 0 });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(offered[0], offered[1]);
  ready = true;
  assert.equal((await f.controller.tick()).state, 'committed');
  assert.deepEqual(f.calls, [offered[0]]);
});

test('Инспекция TaskService привязывает только точный живой запуск и не заменяет доказательство результата', async (t) => {
  const f = await fixture(t);
  const { controller } = f;
  const ref = 'tfc:pack/pack:' + scope.devId;
  const request = {
    queueId: scope.queueId,
    generation: scope.generation,
    attempt: scope.attempt,
    claimIdentity: start.claimIdentity,
    project: scope.project,
    expectedRev: f.spec.queuedRev,
    executorId: scope.executorId,
    profileId: scope.profileId,
  };
  const trusted = { ref, devId: scope.devId, launch: f.spec.launch, request };
  const args = {
    controller,
    readTrustedLaunch: async () => trusted,
    taskService: {
      inspectStart: async (...params) => {
        assert.deepEqual(params, [ref, scope.devId, request]);
        return { recoveryOnly: true, startReceipt: start };
      },
    },
  };
  for (const field of Object.keys(start)) {
    await assert.rejects(
      registerTaskServiceAdmission({
        ...args,
        taskService: { inspectStart: async () => ({ recoveryOnly: true, startReceipt: { ...start, [field]: null } }) },
      }),
    );
  }
  let reads = 0;
  await assert.rejects(
    registerTaskServiceAdmission({ ...args, readTrustedLaunch: async () => (++reads === 1 ? trusted : null) }),
  );
  assert.equal(controller.status().state, 'unbound');
  assert.equal((await registerTaskServiceAdmission(args)).state, 'admitted');
  f.restart();
  assert.equal((await f.controller.tick()).state, 'admitted');
  assert.equal(f.calls.length, 0);
});

test('process success waits for independent effect across restart', async (t) => {
  const f = await fixture(t);
  f.controller.recordAdmission(f.spec);
  const { proof, effect } = f.prove();
  f.setProof({ ...proof, phase: 'process-exited-success' });
  f.setEffect(null);
  assert.equal((await f.controller.tick()).state, 'admitted');
  assert.equal(f.calls.length, 0);
  f.restart();
  assert.equal((await f.controller.tick()).state, 'admitted');
  assert.equal(f.calls.length, 0);
  f.setEffect(effect);
  await f.controller.tick();
  assert.equal(f.calls.length, 1);
});

test('engineering long admission requires independent short physical launch authorization', async (t) => {
  const engineeringScope = { ...scope, profileId: 'bounded-engineering-v1', checkerId: 'code-effect' };
  const f = await fixture(t, { options: { scope: engineeringScope } });
  const expiresAt = now0 + 15 * 60_000;
  const spec = {
    ...f.spec,
    profileId: engineeringScope.profileId,
    launch: { ...f.spec.launch, admission: { ...f.spec.launch.admission, expiresAt } },
  };
  assert.throws(() => f.controller.recordAdmission(spec), /trusted live launch/);
  const authorization = { issuedAt: now0, validUntil: now0 + 120_000, receiptSha256: 'c'.repeat(64) };
  for (const bad of [
    { ...authorization, validUntil: now0 + 120_001 },
    { ...authorization, issuedAt: now0 + 1 },
    { ...authorization, validUntil: now0 },
    { ...authorization, receiptSha256: 'bad' },
  ])
    assert.throws(() => f.controller.recordAdmission({ ...spec, launchAuthorization: bad }), /trusted live launch/);
  assert.equal(f.controller.recordAdmission({ ...spec, launchAuthorization: authorization }).state, 'admitted');
});

test('genuine historical engineering accepted receipt resolves original ordered hold without new delivery; retained outbox hold survives', async (t) => {
  const engineering = { ...scope, profileId: 'bounded-engineering-v1', checkerId: 'code-effect' };
  let terminal,
    effect,
    saved,
    answer = null,
    sends = 0;
  const f = await fixture(t, {
    options: { scope: engineering, orderedControl: true, readWitness: () => terminal, readEffectReceipt: () => effect },
    tracker: {
      async deliver(intent) {
        sends++;
        saved = intent;
        return { state: 'conflict' };
      },
      async revoke() {
        return { state: 'revoked' };
      },
      async readReceipt() {
        return answer;
      },
    },
  });
  f.controller.recordAdmission({ ...f.spec, profileId: engineering.profileId });
  const p = f.prove();
  terminal = { ...p.proof, phase: 'process-exited-success' };
  effect = {
    ...p.effect,
    binding: { ...p.effect.binding, profileId: engineering.profileId },
    checkerId: 'code-effect',
    delivery: 'verified',
  };
  assert.equal((await f.controller.tick()).state, 'held');
  assert.equal(sends, 1);
  assert.equal(f.box.pending().length, 0);
  answer = receipt(saved);
  f.restart();
  assert.equal((await f.controller.stop()).state, 'committed');
  assert.equal(sends, 1);
  assert.deepEqual(f.controller.committedReceipt(), answer);
  f.restart();
  assert.equal((await f.controller.tick()).state, 'committed');
  assert.equal(sends, 1);
});
