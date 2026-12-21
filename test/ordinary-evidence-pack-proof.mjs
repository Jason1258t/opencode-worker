import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, createPublicKey, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fixture } from './reconciliation-pack-http-fixture.mjs';
import { Store } from '../store.mjs';
import { Worker } from '../worker.mjs';
import { ordinaryScopeDigest, ordinaryRouteFingerprint, LOCAL_CODE_PROFILE } from '../ordinary-execution.mjs';
import { startOrdinaryReconciliation, localControllerRecord } from '../reconciliation-ordinary.mjs';
import { terminalIntent } from '../terminal-reconciliation.mjs';

const { openOrdinaryEvidence } = await import(
  join(dirname(process.env.OCW_PACK_DEV_MODULE), 'ordinary-evidence-ledger.mjs')
);
for (const tamper of [false, true])
  test(
    tamper
      ? 'Наблюдатель отклоняет подмену артефакта'
      : 'Обычная попытка с раздельными свидетельствами и потерей ответа',
    { timeout: 20000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'ordinary-http-'));
      const store = new Store(join(root, 'queue.db'));
      const observer = fork(new URL('./local-edit-observer.mjs', import.meta.url), [], { env: {}, execArgv: [] });
      t.after(async () => {
        if (observer.exitCode === null) observer.kill();
        store.close();
        await rm(root, { recursive: true, force: true });
      });
      const [hello] = await once(observer, 'message');
      const { invocation } = hello;
      const controller = generateKeyPairSync('ed25519');
      const keys = { controller: controller.publicKey, witness: createPublicKey(hello.key) };
      let db, ledger, packFile;
      const evidence = {
        open(dir) {
          packFile = join(dir, 'dev.db');
          db = new DatabaseSync(packFile);
          ledger = openOrdinaryEvidence(db, keys);
        },
        close() {
          db.close();
        },
        verify(binding) {
          return ledger.verify(binding);
        },
      };
      const f = await fixture(t, {
        evidence,
        orderedControl: true,
        admission: (row) => ({
          id: store.add(row.project, 'Dev-задача #' + row.id + ': isolated', Date.now(), row.queueGeneration).id,
          profileId: LOCAL_CODE_PROFILE,
        }),
      });
      const a = await f.queue();
      const key = 'synthetic-inference-only';
      const profile = {
        profile: LOCAL_CODE_PROFILE,
        route: 'auto:ocworker-free',
        files: ['value.js'],
        dataPolicy: 'public-source-and-card',
        requiredTools: ['read', 'edit'],
        sourceCommit: 'a'.repeat(40),
      };
      const project = { profile: 'preparation', ordinaryFree: profile };
      const config = { agentName: 'OCWorker', model: 'freellmapi/' + profile.route, freellmapiEnabled: true };
      const attempt = {
        number: 1,
        dir: root,
        executorId: a.executorId,
        ordinaryAdmission: {
          queueId: a.queueId,
          devId: a.devId,
          project: a.project,
          generation: a.generation,
          trackerRev: a.baseRev,
          executorId: a.executorId,
          profileId: a.profileId,
          digest: ordinaryScopeDigest(a.project, profile),
          routeFingerprint: ordinaryRouteFingerprint(profile.route, key),
        },
      };
      const task = store.update(a.queueId, { status: 'running', attempts: [attempt] });
      const tracker = { request: async (method, url) => (await f.send(method, url)).body };
      const { receipt, brief } = await startOrdinaryReconciliation({
        config,
        project,
        task,
        attempt,
        slot: a.executorId,
        key,
        client: f.client,
        tracker,
        claimIdentity: a.claimIdentity,
        branch: 'feat/fixture',
      });
      assert.equal(brief.trim(), 'fixture only');
      Object.assign(attempt, { invocation, startReceipt: receipt });
      store.update(task.id, { attempts: [attempt] });
      const artifact = join(root, 'ordinary-review.json');
      observer.send({ receipt, commit: profile.sourceCommit, artifact, packFile });
      const [{ review }] = await once(observer, 'message');
      await writeFile(artifact, tamper ? '{}' : JSON.stringify(review));
      Worker.prototype.finalizeAttempt.call({ store }, task, attempt, {
        outcome: 'completed',
        reason: 'fixture',
        result: { ok: true, ordinaryReview: 'ordinary-review.json' },
      });
      store.update(task.id, { status: 'completed', attempts: [attempt] });
      const route = 'tasks/' + a.devId;
      assert.equal((await f.send('POST', route + '/checks', { done: [1] }, 'operator')).status, 200);
      const text = 'ordinary-review.json sha256 ' + createHash('sha256').update(JSON.stringify(review)).digest('hex');
      const report = await f.send('POST', route + '/notes', { text, kind: 'report' });
      assert.equal(report.status, 201);
      const reportId = report.body.notes.find((n) => n.kind === 'report').id;
      const intent = terminalIntent(receipt, await f.client.readFence(receipt));
      assert.equal(
        (await f.send('PUT', 'worker', { currentByExecutor: { main: null, freellmapi: null }, waiting: [] })).status,
        200,
      );
      const binding = {
        principal: 'controller-uid-fixture',
        start: receipt,
        completionId: intent.completionId,
        fence: intent.fence,
        reportId,
      };
      assert.equal(localControllerRecord(store, binding, invocation), null);
      store.recordAttemptRelease(task.id, 1, {
        ready: false,
        checks: 'not-run',
        delivery: 'pilot-hold',
        checkedAt: Date.now(),
      });
      store.update(task.id, { cancelRequested: true });
      assert.equal(localControllerRecord(store, binding, invocation), null);
      store.update(task.id, { cancelRequested: false });
      const record = localControllerRecord(store, binding, invocation);
      assert.ok(record);
      const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'controller', record });
      const signature = sign(null, Buffer.from(payload), controller.privateKey);
      assert.throws(() => ledger.append('witness', payload, signature));
      ledger.append('controller', payload, signature);
      assert.equal(ledger.verify(binding), null);
      f.outbox.enqueue(intent);
      f.restart();
      observer.send(binding);
      const [proof] = await once(observer, 'message');
      if (tamper) {
        assert.deepEqual(proof, { held: true });
        assert.equal(ledger.verify(binding), null);
        assert.equal((await f.client.deliver(intent)).state, 'conflict');
        assert.equal((await f.send('GET', route)).body.task.status, 'doing');
        return;
      }
      ledger.append('witness', proof.payload, Buffer.from(proof.signature, 'base64'));
      assert.equal(ledger.verify(binding).kind, 'accepted');
      assert.deepEqual(terminalIntent(receipt, intent.fence, intent.completionId), intent);
      f.restart();
      f.faults.terminalReply = true;
      f.faults.receiptOffline = true;
      assert.equal((await f.client.deliver(f.outbox.pending()[0])).state, 'unknown');
      f.restart();
      f.faults.receiptOffline = false;
      const final = await f.client.deliver(f.outbox.pending()[0]);
      assert.equal(final.state, 'committed');
      f.outbox.settle(intent, final.receipt);
      assert.equal(final.receipt.status, 'review');
      assert.equal(f.counters.starts, 1);
      assert.equal(f.counters.terminalWrites, 1);
      assert.equal(store.attemptRelease(task.id, 1).ready, false);
      assert.equal((await f.send('GET', 'tasks/' + task.devId)).body.task.status, 'review');
    },
  );
