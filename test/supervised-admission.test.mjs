import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { beginSupervisedAttempt, supervisedIntent } from '../supervised-admission.mjs';
for (const executorId of ['main', 'freellmapi'])
  for (const fault of ['reserve', 'start', 'consume', 'stop', 'ok']) {
    test(executorId + ' — резерв, CAS, сбой и рестарт: ' + fault, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'intent-')),
        path = join(dir, 'controller.db');
      const e = {
        devId: 17,
        admission: { id: 'b'.repeat(32) },
        request: {
          project: 'fixture',
          executorId,
          queueId: randomUUID(),
          generation: 2,
          attempt: 1,
          expectedRev: 7,
          claimIdentity: randomUUID(),
          invocation: randomUUID(),
        },
      };
      const r = e.request,
        receipt = {
          schema: 1,
          state: 'current',
          holder: 'ocworker',
          devId: 17,
          project: r.project,
          queueId: r.queueId,
          generation: 2,
          attempt: 1,
          claimIdentity: r.claimIdentity,
          committedRev: 8,
        };
      let db = new DatabaseSync(path);
      t.after(() => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      });
      const hash = '1'.repeat(64);
      let intent = supervisedIntent(db, hash, e);
      const seen = [];
      const attempt = () =>
        beginSupervisedAttempt({
          intent,
          stillReady: () => true,
          reserve: async () => {
            assert.equal(intent.read().phase, 'reserve-intent');
            seen.push('reserve');
            if (fault === 'reserve') throw Error('unknown');
            return { state: 'reserved' };
          },
          launch: async (save) => {
            assert.equal(intent.read().phase, 'start-intent');
            seen.push('start');
            if (fault === 'start') throw Error('unknown');
            if (fault === 'stop') intent.stop();
            assert.equal(save(receipt), true);
            assert.deepEqual(intent.receipt(), receipt);
            assert.equal(intent.read().phase, 'consume-intent');
            seen.push('consume');
            if (fault === 'consume') throw Error('unknown');
            return { state: 'started', receipt };
          },
        });
      if (fault === 'ok') {
        assert.equal((await attempt()).state, 'consumed');
        intent.beforeDispatch();
        assert.throws(() => intent.beforeDispatch());
        intent.registered();
      } else await assert.rejects(attempt());
      db.close();
      db = new DatabaseSync(path);
      intent = supervisedIntent(db, hash, e);
      await assert.rejects(attempt());
      assert.deepEqual(seen, ['reserve', 'start', 'consume'].slice(0, { reserve: 1, start: 2, stop: 2 }[fault] ?? 3));
      assert.throws(() => intent.beforeDispatch());
      if (fault === 'start' || fault === 'stop') {
        intent.stop();
        assert.throws(() =>
          intent.recoverForStop({ recoveryOnly: true, startReceipt: { ...receipt, committedRev: 9 } }),
        );
        intent.recoverForStop({ recoveryOnly: true, startReceipt: receipt });
        assert.deepEqual(intent.receipt(), receipt);
        assert.throws(() => intent.beforeConsume(receipt));
      }
      const other = supervisedIntent(db, '2'.repeat(64), {
        ...e,
        admission: { id: 'c'.repeat(32) },
        request: { ...r, claimIdentity: randomUUID(), invocation: randomUUID() },
      });
      assert.throws(() => other.claim());
    });
  }

import { createTerminalReconciliation } from '../terminal-reconciliation.mjs';
test('Остановка требует отдельной возможности и точного запуска, не использует обычную публикацию', async () => {
  const start = {
    schema: 1,
    state: 'current',
    devId: 17,
    queueId: randomUUID(),
    generation: 2,
    attempt: 1,
    project: 'fixture',
    claimIdentity: randomUUID(),
    holder: 'ocworker',
    committedRev: 8,
  };
  const binding = { start, completionId: randomUUID() },
    invocation = randomUUID();
  const envelope = {
    payload: JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'controller', record: { binding, invocation } }),
    signature: 'a'.repeat(88),
  };
  const reconciliation = {
    version: 3,
    controlFence: 'server-cas-v1',
    launchFence: 'consume-once-v1',
    exactStartReceipt: true,
    terminalReceipt: true,
    revokeOutcome: 'terminal-launch-v1',
    evidence: 'signed-pair-v1',
  };
  let posts = 0;
  const stop = { state: 'evidence-pending', claimIdentity: start.claimIdentity, invocation };
  const client = createTerminalReconciliation({
    enabled: true,
    orderedControl: true,
    exclusiveLaunch: true,
    signedEvidence: true,
    send: async (method, path, body) => {
      if (method === 'GET') return { status: 200, body: { reconciliation } };
      assert.equal(path, 'tasks/17/reconciliation-stop-evidence');
      assert.deepEqual(body, { ...envelope, source: 'controller', claimIdentity: start.claimIdentity });
      posts++;
      return { status: 200, body: { stop } };
    },
  });
  const publish = () => client.publishStopEvidence(binding, 'controller', envelope, invocation);
  await assert.rejects(publish());
  reconciliation.stopEvidence = 'revoked-pair-v1';
  await assert.rejects(client.publishStopEvidence(binding, 'controller', envelope, randomUUID()));
  assert.equal(posts, 0);
  assert.equal((await publish()).state, 'evidence-pending');
  stop.state = 'stopped';
  stop.invocation = randomUUID();
  await assert.rejects(publish());
  assert.equal(posts, 2);
});
