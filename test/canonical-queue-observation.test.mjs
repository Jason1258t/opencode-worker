import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalQueueObservation, canonicalQueueVisibility } from '../src/common/canonical-queue-observation.mjs';
import { Worker } from '../worker.mjs';
const a = { id: 'old-a', devId: 1080, queueGeneration: 1, project: 'tfc-addons', status: 'pending', attempts: [] };
const b = { id: 'old-b', devId: 1133, queueGeneration: 1, project: 'tfc-plans', status: 'pending', attempts: [] };
const active = { ...a, id: 'active', status: 'running' };
const row = {
  id: 1080,
  queueGeneration: 1,
  project: 'tfc-addons',
  status: 'queued',
  workerMayTake: true,
  rev: 4,
  queuedAt: 123,
};
test('fresh empty hides archival-only local pending from display, without modifying store or approving admission', () => {
  const rows = structuredClone([a, b, active]),
    original = structuredClone(rows);
  const obs = canonicalQueueObservation([], false, 1000);
  const view = canonicalQueueVisibility(rows, obs, { now: 2000 });
  assert.deepEqual(view.waiting, []);
  assert.deepEqual(view.summary, {
    schema: 1,
    state: 'empty',
    updatedAt: 1000,
    canonicalCount: 0,
    archivalLocalPending: 2,
  });
  assert.deepEqual(rows, original);
  assert.equal(canonicalQueueVisibility(rows, obs, { now: 40000 }).summary.state, 'unknown');
  assert.equal(canonicalQueueVisibility(rows, null, { now: 2000 }).waiting.length, 2);
});
test('held nonempty shows only exact current generation/project and explicit current canonical count', () => {
  const obs = canonicalQueueObservation([row], false, 1000);
  assert.equal(obs.state, 'held');
  assert.deepEqual(
    canonicalQueueVisibility([a, b, { ...a, queueGeneration: 2 }, { ...a, project: 'other' }], obs, { now: 2000 })
      .waiting,
    [a],
  );
  assert.equal(canonicalQueueObservation([row], true, 1000).state, 'ready');
  for (const bad of [
    [row, row],
    [{ ...row, rev: 0 }],
    [{ ...row, status: 'todo' }],
    [{ ...row, workerMayTake: false }],
    [{ ...row, queueGeneration: 0 }],
  ])
    assert.throws(() => canonicalQueueObservation(bad, false, 1000));
});
test('fresh empty or held sync never sets admission freshness and bad transport invalidates actual observation', async () => {
  const store = {
    list: () => [a, b],
    adoptPostAuditOrigins: () => {
      throw Error('must not adopt');
    },
  };
  const worker = {
    config: { ordinaryTaskService: { engineering: true } },
    store,
    engineeringMigration: { observe: () => false, invalidate: () => {} },
    engineeringQueueCheckedAt: 123,
    serial: (fn) => fn(),
    tracker: { queued: async () => [] },
    syncError: 'prior',
  };
  worker.adoptTrackerQueue = Worker.prototype.adoptTrackerQueue.bind(worker);
  await Worker.prototype.syncTracker.call(worker);
  assert.equal(worker.engineeringQueueCheckedAt, null);
  assert.equal(worker.syncError, null);
  assert.equal(worker.engineeringQueueObservation.state, 'empty');
  worker.tracker.queued = async () => [row];
  await Worker.prototype.syncTracker.call(worker);
  assert.equal(worker.engineeringQueueCheckedAt, null);
  assert.equal(worker.syncError, null);
  assert.equal(worker.engineeringQueueObservation.state, 'held');
  worker.tracker.queued = async () => [{ ...row, workerMayTake: false }];
  await Worker.prototype.syncTracker.call(worker);
  assert.equal(worker.engineeringQueueObservation, null);
  assert.match(worker.syncError, /каноническая очередь/);
  assert.equal(worker.engineeringQueueCheckedAt, null);
  worker.tracker.queued = async () => [row];
  worker.engineeringMigration.observe = () => true;
  worker.engineeringMigration.adoptable = () => [];
  await Worker.prototype.syncTracker.call(worker);
  assert.equal(worker.engineeringQueueObservation.state, 'ready');
  assert.equal(worker.engineeringQueueCheckedAt, worker.engineeringQueueObservation.updatedAt);
  worker.tracker.queued = async () => {
    throw Error('network');
  };
  await Worker.prototype.syncTracker.call(worker);
  assert.equal(worker.engineeringQueueObservation, null);
  assert.match(worker.syncError, /network/);
  assert.equal(worker.engineeringQueueCheckedAt, null);
});
