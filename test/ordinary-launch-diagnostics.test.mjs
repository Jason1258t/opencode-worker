import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from '../worker.mjs';

for (const phase of ['before', 'collect', 'ack']) {
  test('Конфликт одного слота исключает допуск — ' + phase, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'ocw-slot-'));
    const published = [];
    const worker = new Worker(
      {
        stateDir: dir,
        projects: {},
        agentName: 'fixture',
        maxAttempts: 1,
        pollMs: 25,
        freellmapiEnabled: true,
        snapshotHeartbeatMs: 60000,
      },
      {},
    );
    t.after(() => {
      worker.store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    worker.environment = () => ({});
    worker.providerReady = async () => false;
    worker.directChannel = {
      control: { version: () => 1 },
      publish: async (snapshot) => {
        published.push(snapshot);
        if (phase === 'ack' && published.length === 1) run(2);
      },
    };
    function run(id, provider = 'freellmapi') {
      const task = worker.store.add('fixture', 'Dev-задача #' + id, null, 1);
      const executorId = worker.executorId(provider);
      return worker.store.update(task.id, {
        status: 'running',
        attempts: [
          {
            number: 1,
            dir,
            provider,
            executorId,
            startedAt: 1,
            activeMs: 1,
            model: 'fixture',
            ordinaryAdmission: { executorId, profileId: 'ordinary-local-code-v1', trackerRev: 1 },
          },
        ],
      });
    }
    run(1);
    run(3, 'nvidia');
    assert.equal((await worker.snapshot()).currentByExecutor.freellmapi.devId, 1);
    if (phase === 'before') run(2);
    if (phase === 'collect')
      worker.providerReady = async () => {
        worker.providerReady = async () => false;
        run(2);
        return false;
      };
    assert.equal(await worker.publishSnapshot(), false);
    assert.equal(published.length, phase === 'ack' ? 2 : 1);
    const last = published.at(-1);
    assert.equal(last.admissionConflict, 'ambiguous_running');
    assert.equal(last.current, null);
    assert.ok(Object.values(last.currentByExecutor).every((x) => x === null));
    assert.ok(Object.values(last.activeByProvider).every((x) => x === null));
    assert.ok(last.instances.every((x) => x.current === null));
    assert.equal(await worker.publishSnapshot(), false);
    assert.equal(worker.store.runningTasks().length, 3);
    assert.equal(worker.store.paused(), false);
  });
}
