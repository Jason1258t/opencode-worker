import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { supervisedIntent, beginSupervisedAttempt } from '../supervised-admission.mjs';
const { pairedMatrix } = await import(
  pathToFileURL(resolve(process.env.OCW_PAIRED_FIXTURE, 'test/paired-profile.test.mjs'))
);

pairedMatrix(async ({ dir, input, cancel, restart, startAdmission }) => {
  const { request: r, ref } = input;
  const e = { admission: { id: randomBytes(16).toString('hex') }, devId: 1, request: r };
  const scope = randomBytes(32).toString('hex');
  const path = join(dir, 'worker.db');
  let db = new DatabaseSync(path),
    intent = supervisedIntent(db, scope, e),
    starts = 0,
    consumes = 0;
  const attempt = () =>
    beginSupervisedAttempt({
      stage: async () => ({ state: 'staged' }),
      intent,
      reserve: async () => ({ state: 'reserved' }),
      publish: async () => () => true,
      stillReady: () => true,
      launch: async (ack) => {
        starts++;
        const { startReceipt } = await startAdmission(input);
        if (!cancel) {
          assert.equal(ack(startReceipt), true);
          consumes++;
          const committed = await startAdmission({ ...input, consume: true });
          assert.deepEqual(committed.startReceipt, startReceipt);
        }
        throw Error('Ответ потерян после записи');
      },
    });
  try {
    await assert.rejects(attempt(), /Ответ потерян/);
    db.close();
    const taskStore = await restart();
    db = new DatabaseSync(path);
    intent = supervisedIntent(db, scope, e);
    assert.equal(intent.read().phase, cancel ? 'start-intent' : 'consume-intent');
    await assert.rejects(attempt(), /удержан/);
    assert.equal(starts, 1);
    assert.equal(consumes, cancel ? 0 : 1);
    const { startReceipt } = await startAdmission({
      ...input,
      taskStore,
      lookupOnly: true,
      snapshot: { ...input.snapshot, publishedAt: Date.now() },
    });
    if (cancel) {
      intent.stop();
      intent.recoverForStop({ recoveryOnly: true, startReceipt });
      const { control } = await taskStore.reconcile(
        { method: 'POST', ref, action: 'reconciliation-revoke', suffix: '' },
        {
          claimIdentity: r.claimIdentity,
          baseRev: startReceipt.committedRev,
          attempt: r.attempt,
          generation: r.generation,
          queueId: r.queueId,
        },
      );
      assert.equal(control.launch.state, 'unused');
      assert.equal((await taskStore.readAuthority(ref, 'unused', r, r.invocation)).kind, 'unused');
      assert.throws(() => intent.beforeConsume(startReceipt));
    } else {
      const canonical = await taskStore.readAuthority(ref, 'consumed', r);
      assert.deepEqual(canonical.verifiedRequest, r);
      assert.throws(() => intent.beforeDispatch());
    }
    assert.deepEqual(intent.receipt(), startReceipt);
  } finally {
    if (db.isOpen) db.close();
  }
});
