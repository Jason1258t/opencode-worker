// Disposable real systemd runner + exact ordered Pack, executed only in isolated native CI.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openReconciliationController } from '../reconciliation-controller.mjs';
import { fixture } from './reconciliation-pack-http-fixture.mjs';

const root = process.env.OCW_NATIVE_ROOT;
const order = process.env.OCW_NATIVE_ORDER;
assert.match(root, /^\/var\/lib\/ocw-isolated-native\.[A-Za-z0-9]+$/);
assert.ok(['cancel-first', 'commit-first'].includes(order));

async function frame(name) {
  for (let i = 0; i < 250; i++) {
    try {
      return JSON.parse(await readFile(join(root, 'operator', name), 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      await delay(100);
    }
  }
  assert.fail('Timed out waiting for fixture operator frame: ' + name);
}

test(
  'actual isolated Worker.tick acceptance reaches the exact ordered Pack receipt',
  { timeout: 65_000 },
  async (t) => {
    const f = await fixture(t, { orderedControl: true, native: true });
    const unrelated = await f.queue();
    const baseline = (await f.send('GET', `tasks/${unrelated.devId}`)).body;
    const start = await f.queue();
    assert.equal(start.devId, 71002);
    assert.equal(start.generation, 2);
    const started = await f.client.startExact(start, 'feat/exact-native-fixture');
    assert.equal(started.state, 'started');
    assert.equal((await f.send('POST', `tasks/${start.devId}/reconciliation-arm`, {}, 'runner')).status, 403);
    await writeFile(join(root, 'control/ordered-ready'), 'ready', { mode: 0o600, flag: 'wx' });
    const admission = await frame('admission.json');
    const launch = await frame('ordered-launch.json');
    assert.deepEqual(launch.admission, admission);
    const scope = {
      admissionId: admission.id,
      project: start.project,
      devId: start.devId,
      generation: start.generation,
      attempt: start.attempt,
      executorId: start.executorId,
      profileId: start.profileId,
      queueId: start.queueId,
      checkerId: 'native-effect-fixture',
    };
    let witness, effect;
    const make = (tracker = f.client) =>
      openReconciliationController({
        enabled: true,
        orderedControl: true,
        filename: join(root, 'control/ordered.db'),
        scope,
        outbox: f.outbox,
        tracker,
        readWitness: () => witness,
        readEffectReceipt: () => effect,
        maxAttempts: 1,
        retryDelayMs: 1,
      });
    let controller = make();
    t.after(() => controller.close());
    controller.recordAdmission({
      launch,
      startReceipt: started.receipt,
      queuedRev: start.baseRev,
      executorId: start.executorId,
      profileId: start.profileId,
    });
    assert.equal((await controller.tick()).state, 'admitted');
    assert.equal(f.counters.terminalWrites, 0);
    witness = await frame('observation.json');
    assert.deepEqual(witness.admission, admission);
    assert.equal(witness.phase, 'verified-synthetic-effect');
    assert.equal(witness.exit, 0);
    assert.equal(witness.cgroup, launch.cgroup);
    assert.equal((await controller.tick()).state, 'admitted');
    assert.equal(f.counters.terminalWrites, 0);
    const readback = await frame('ordered-effect.json');
    assert.equal(readback.phase, 'verified-canary');
    const receipt = readback.receipt;
    assert.deepEqual(receipt.admission, launch.admission);
    assert.equal(receipt.boot, launch.boot);
    assert.equal(receipt.invocation, launch.invocation);
    assert.match(receipt.receipt, /^[0-9a-f-]{36}$/);
    const { intent, reportId } = await f.completeWithEffect(started.receipt, { effectVerified: true });
    effect = {
      binding: {
        admissionId: admission.id,
        executorId: start.executorId,
        profileId: start.profileId,
        boot: launch.boot,
        invocation: launch.invocation,
        cgroup: launch.cgroup,
        claimIdentity: start.claimIdentity,
        queueId: start.queueId,
        generation: start.generation,
        attempt: start.attempt,
        devId: start.devId,
        project: start.project,
        baseRev: started.receipt.committedRev,
      },
      schema: 1,
      checkerId: scope.checkerId,
      recordedAt: Date.now(),
      kind: 'accepted',
      checks: 'passed',
      delivery: 'verified',
      fence: intent.fence,
      reportId,
    };
    // The real controller draws its own immutable ID; map server authority to that sealed exact intent.
    const sourceTracker = f.client;
    let actualIntent;
    const controllerTracker = {
      ...sourceTracker,
      async deliver(selected) {
        assert.deepEqual({ ...selected, completionId: intent.completionId }, intent);
        actualIntent = selected;
        f.bindCompletion(intent.completionId, selected.completionId);
        return sourceTracker.deliver(selected);
      },
    };
    controller.close();
    controller = make(controllerTracker);
    if (order === 'cancel-first') {
      const barrier = f.pauseTerminal();
      const inFlight = controller.tick();
      await Promise.race([barrier.arrived, inFlight.then(() => assert.fail('Ordered send did not reach Pack'))]);
      try {
        f.faults.revokeReply = true;
        assert.equal((await controller.stop()).reason, 'ordered-revoked');
      } finally {
        barrier.release();
      }
      assert.equal((await inFlight).state, 'held');
      assert.equal(await sourceTracker.readReceipt(actualIntent), null);
    } else {
      f.faults.terminalReply = true;
      f.faults.receiptOffline = true;
      assert.equal((await controller.tick()).state, 'sealed');
      assert.equal(f.outbox.pending().length, 1);
      controller.close();
      f.restart();
      f.faults.receiptOffline = false;
      controller = make();
      const persisted = await sourceTracker.readReceipt(actualIntent);
      assert.equal(persisted.status, 'review');
      assert.equal((await controller.stop()).reason, 'terminal-won-order');
      assert.deepEqual(await sourceTracker.readReceipt(actualIntent), persisted);
      assert.deepEqual(f.outbox.pending(), []);
    }
    const task = (await f.send('GET', `tasks/${start.devId}`)).body;
    assert.equal(task.task.status, order === 'cancel-first' ? 'doing' : 'review');
    assert.equal(task.notes.filter((n) => n.text === 'doing → review').length, order === 'cancel-first' ? 0 : 1);
    assert.equal(f.counters.starts, 1);
    assert.equal(f.counters.terminalWrites, 1);
    assert.deepEqual((await f.send('GET', `tasks/${unrelated.devId}`)).body, baseline);
    console.log(
      JSON.stringify({ nativeOrderedPack: true, order, exactAuthority: true, unrelatedQueueUntouched: true }),
    );
  },
);
