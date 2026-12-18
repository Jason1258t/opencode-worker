import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { planReadyDispatch } from '../assessment.mjs';
import { Store, SLOT_NVIDIA, SLOT_FREELLM } from '../store.mjs';
import { Worker } from '../worker.mjs';
import { NVIDIA_ARTIFACT_KEY } from '../artifact-only-runner.mjs';

const main = { name: SLOT_NVIDIA, slot: 0 };
const free = { name: SLOT_FREELLM, slot: 1 };
const heads = (queue) => (provider, exclude) =>
  queue.find((row) => row.task.id !== exclude && row.canUse.includes(provider.name));
const ids = (plan) => plan.map(({ provider, selected }) => [provider.name, selected.task.id]);
const both = { task: { id: 'shared' }, canUse: [main.name, free.name] };
const onlyMain = { task: { id: 'main-only' }, canUse: [main.name] };
const onlyFree = { task: { id: 'free-only' }, canUse: [free.name] };
assert.deepEqual(ids(await planReadyDispatch([free], heads([onlyMain, both]))), [[free.name, 'shared']]);
assert.deepEqual(ids(await planReadyDispatch([main], heads([onlyFree, both]))), [[main.name, 'shared']]);
assert.deepEqual(ids(await planReadyDispatch([main, free], heads([both, onlyMain]))), [
  [free.name, 'shared'],
  [main.name, 'main-only'],
]);
assert.deepEqual(ids(await planReadyDispatch([main, free], heads([both, onlyFree]))), [
  [main.name, 'shared'],
  [free.name, 'free-only'],
]);
assert.deepEqual(ids(await planReadyDispatch([main, free], heads([both]))), [[main.name, 'shared']]);
assert.deepEqual(ids(await planReadyDispatch([], heads([both]))), []);

const now = Date.now();
const db = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw-984-'));
const store = new Store(path.join(db, 'queue.db'));
try {
  function row(id, changes = {}, project = 'fixture') {
    const task = store.add(project, 'Dev-задача #' + id, now + id, 1);
    store.setQueueAt(id, now + id);
    store.update(task.id, changes);
    return store.get(task.id);
  }
  row(1, { blockedReason: 'Зависимость' });
  row(2, { waitNetwork: true });
  row(3, { trackerQueueHold: { reason: 'needs-confirmation' } });
  row(4, { cancelRequested: true });
  row(5, {}, 'undeclared-project');
  row(6, { notBefore: now + 600000 });
  const eligible = row(7);
  const scope = row(8);
  const worker = Object.assign(Object.create(Worker.prototype), {
    config: {
      projects: { fixture: {} },
      freellmapiEnabled: true,
      freellmapiPilotContractVersion: 2,
      freellmapiModelTier: 'C',
      freellmapiPilotDevIds: [scope.devId],
      freellmapiModelAllowlist: ['auto:ocworker-free'],
      freellmapiPilotFiles: {
        [scope.devId]: {
          project: 'fixture',
          files: ['docs/planning.md'],
          expectedFile: 'review.md',
          prompt: 'Review these docs only.',
        },
      },
    },
    store,
  });
  const makeOptions = (p, networkReady) => ({
    provider: p.name,
    providers: [
      { ...main, enabled: true, ready: true, key: true, catalog: [] },
      {
        ...free,
        enabled: true,
        ready: true,
        key: true,
        catalog: ['auto:ocworker-free'],
        exactModels: ['auto:ocworker-free'],
        tier: 'C',
        pilotDevIds: [scope.devId],
      },
    ],
    dispatchOnly: true,
    networkReady,
  });
  assert.equal((await worker.nextReady(makeOptions(main, false))).task.id, eligible.id);
  assert.equal((await worker.nextReady(makeOptions(main, true))).task.devId, 2);
  assert.equal((await worker.nextReady(makeOptions(free, true))).task.id, scope.id);
  assert.equal(store.get(eligible.id).status, 'pending');
  assert.equal(store.get(eligible.id).attempts.length, 0);
  assert.equal(store.get(scope.id).attempts.length, 0);

  let finishMain;
  let mainCalls = 0;
  const mainProbe = () => {
    mainCalls++;
    return new Promise((resolve) => {
      finishMain = resolve;
    });
  };
  assert.equal(worker.dispatchProbe('main', 1000, mainProbe), null);
  assert.equal(worker.dispatchProbe('main', 1000, mainProbe), null);
  assert.equal(
    worker.dispatchProbe('free', 1000, async () => ({ model: 'ready' })),
    null,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mainCalls, 1);
  assert.deepEqual(
    worker.dispatchProbe('free', 1000, () => {
      throw Error('unnecessary probe');
    }),
    { model: 'ready' },
  );
  finishMain(null);
  await new Promise((resolve) => setImmediate(resolve));
  worker.dispatchProbes.get('free').at -= 2000;
  assert.equal(
    worker.dispatchProbe('free', 1000, async () => {
      throw Error('provider down');
    }),
    null,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    worker.dispatchProbe('free', 1000, () => {
      throw Error('cached negative');
    }),
    null,
  );
  // Реальный tick и SQLite, внешние провайдеры/дочерние процессы заменены фикстурами.
  const calls = [];
  let readyNvidia;
  worker.dispatchProbes = new Map();
  Object.assign(worker.config, {
    settleMs: 0,
    criticalAvailableMiB: 100,
    minAvailableMiB: 200,
    resumeAvailableMiB: 300,
    memoryPsiMax: 10,
    freellmapiCheckMs: 30000,
  });
  Object.assign(worker, {
    mutating: Promise.resolve(),
    checkOpencodeVersion: async () => {},
    flushTracker: async () => {},
    ensureAvailability: async () => {},
    reconcile: async () => {},
    sensor: () => ({ availableMiB: 5000, memoryPsi: 0 }),
    sample: { mode: 'normal' },
    normalSince: now - 1000,
    providerReady: () =>
      new Promise((resolve) => {
        readyNvidia = resolve;
      }),
    ensureModel: async () => ({ ok: true, model: 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b' }),
    freellmapiReady: async () => true,
    freellm: { model: 'freellmapi/auto:ocworker-free', candidates: ['auto:ocworker-free'] },
    networkUp: async () => false,
    environment: () => ({ FREELLMAPI_API_KEY: 'synthetic-only-key-000' }),
    analytics: { drainOutbox: async () => ({}) },
    launch: async (task, provider) => {
      assert(!calls.some((entry) => entry[1] === task.devId), 'task dispatched twice');
      calls.push([provider, task.devId]);
      store.update(task.id, {
        status: 'running',
        slot: provider === SLOT_FREELLM ? 1 : 0,
        attempts: [{ number: 1, unit: 'fixture-' + task.devId }],
      });
    },
  });
  await worker.tick();
  await new Promise((resolve) => setImmediate(resolve));
  await worker.tick();
  assert.deepEqual(calls, [[free.name, scope.devId]]);
  assert.equal(store.get(eligible.id).status, 'pending');
  readyNvidia(true);
  await new Promise((resolve) => setImmediate(resolve));
  await worker.tick();
  assert.deepEqual(calls, [
    [free.name, scope.devId],
    [main.name, eligible.devId],
  ]);
  store.update(scope.id, { status: 'completed' });
  const upcoming = row(9);
  worker.config.freellmapiPilotDevIds.push(upcoming.devId);
  worker.config.freellmapiPilotFiles[upcoming.devId] = worker.config.freellmapiPilotFiles[scope.devId];
  store.pauseExecutor('freellmapi', true);
  await worker.tick();
  assert.equal(store.get(upcoming.id).status, 'pending');
  store.pauseExecutor('freellmapi', false);
  await worker.tick();
  assert.deepEqual(calls, [
    [free.name, scope.devId],
    [main.name, eligible.devId],
    [free.name, upcoming.devId],
  ]);

  // Same actual tick + SQLite; authenticated responses and runner startup are fakes.
  for (const id of [eligible.id, upcoming.id]) store.update(id, { status: 'completed' });
  const shared = row(10);
  worker.config.freellmapiPilotDevIds.push(shared.devId);
  worker.config.freellmapiPilotFiles[shared.devId] = worker.config.freellmapiPilotFiles[scope.devId];
  const grant = {
    devId: shared.devId,
    queueId: shared.id,
    project: shared.project,
    queueGeneration: 1,
    trackerRev: 6,
    model: 'nvidia/fixture/synthetic',
    sourceCommit: 'e'.repeat(40),
  };
  worker.config.nvidiaArtifactOnly = { ...grant, queueGeneration: 2 };
  worker.config.agentName = 'OCWorker';
  worker.config.modelChatUrl = 'http://127.0.0.1/never/nvidia';
  worker.config.freellmapiUrl = 'http://127.0.0.1/never/freellm';
  worker.environment = () => ({
    FREELLMAPI_API_KEY: 'synthetic-only-key-000',
    [NVIDIA_ARTIFACT_KEY]: 'different-inference-key',
  });
  worker.artifactEnvironment = worker.environment;
  const fingerprint = createHash('sha256').update(worker.environment()[NVIDIA_ARTIFACT_KEY]).digest('hex');
  const dedicatedProbeId = `artifact-nvidia:${grant.model}:${fingerprint}`;
  worker.dispatchProbes.set(dedicatedProbeId, { value: grant.model, at: Date.now() });
  worker.dispatchProbes.set(main.name, { value: { model: grant.model }, at: Date.now() });
  worker.dispatchProbes.set(free.name, { value: { model: worker.freellm.model }, at: Date.now() });
  const attempts = [];
  let rev = 7;
  let trackerRow = shared;
  worker.tracker = {
    request: async () => ({
      task: {
        id: trackerRow.devId,
        project: trackerRow.project,
        status: 'queued',
        workerMayTake: true,
        queueGeneration: 1,
        rev,
      },
    }),
  };
  worker.model = {};
  worker.instanceFor = (provider) => ({
    start: async (task, options) => {
      attempts.push({ provider, id: task.id, ...options });
      store.update(task.id, {
        status: 'running',
        slot: provider === SLOT_FREELLM ? 1 : 0,
        attempts: [{ number: 1, pilot: true, unit: 'fixture-artifact' }],
      });
      return { ok: true };
    },
  });
  worker.launch = Worker.prototype.launch.bind(worker);
  await worker.tick();
  assert.equal(attempts.length, 0, 'stale generation held');
  assert.equal(store.get(shared.id).artifactEnrollmentRequired, true);
  worker.config.nvidiaArtifactOnly = grant;
  await worker.tick();
  assert.equal(attempts.length, 0, 'stale authoritative revision held');
  worker.trackOutcome(store.get(shared.id), false, { dropped: true });
  assert.equal(store.get(shared.id).trackerOutcome, undefined, 'cannot release a card after a stale admission');
  delete worker.config.nvidiaArtifactOnly;
  assert.equal(worker.queueAssignmentAllowsProvider(store.get(shared.id), free.name), false);
  assert.equal(worker.queueAssignmentAllowsProvider(store.get(shared.id), main.name), false);
  worker.config.nvidiaArtifactOnly = grant;
  rev = grant.trackerRev;
  worker.freellm.failed = true;
  worker.dispatchProbes.set(main.name, { value: null, at: Date.now() });
  await worker.tick();
  assert.equal(attempts.length, 1, 'NVIDIA artifact probe can launch while general NVIDIA and FreeLLMAPI are down');
  assert.equal(attempts[0].provider, main.name);
  assert.equal(attempts[0].id, shared.id);
  assert.equal(attempts[0].exactModel, grant.model);
  assert.equal(attempts[0].artifactGrant.trackerRev, grant.trackerRev);
  assert.match(attempts[0].artifactGrant.digest, /^[0-9a-f]{64}$/);
  store.pauseExecutor('freellmapi', false);
  await worker.tick();
  assert.equal(attempts.length, 1, 'no second provider launch after reservation');
  worker.freellm.failed = false;
  worker.dispatchProbes.set(dedicatedProbeId, { value: null, at: Date.now() });
  const pilotOtherSlot = row(11);
  trackerRow = pilotOtherSlot;
  worker.config.freellmapiPilotDevIds.push(pilotOtherSlot.devId);
  worker.config.freellmapiPilotFiles[pilotOtherSlot.devId] = worker.config.freellmapiPilotFiles[scope.devId];
  worker.config.nvidiaArtifactOnly = { ...grant, devId: pilotOtherSlot.devId, queueId: pilotOtherSlot.id };
  store.update(pilotOtherSlot.id, {
    queueAssignment: { executorId: 'freellmapi', queueGeneration: 1, revision: 1, requiresPilot: true },
  });
  assert.equal(worker.queueAssignmentAllowsProvider(store.get(pilotOtherSlot.id), main.name), false);
  await worker.tick();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].provider, free.name);
  assert.equal(attempts[1].id, pilotOtherSlot.id);
  assert.equal(attempts[1].exactModel, worker.freellm.model);
  assert.equal(attempts[1].artifactGrant.trackerRev, grant.trackerRev);
} finally {
  store.close();
  await fs.rm(db, { recursive: true, force: true });
}
console.log('OK: dynamic slot readiness, restricted lanes, blocked queue head and no advance assignment');
