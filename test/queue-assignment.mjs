import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApi } from '../api.mjs';
import { Store, SLOT_FREELLM, SLOT_NVIDIA } from '../store.mjs';
import { Worker } from '../worker.mjs';
import { queueAssignmentState } from '../queue-assignment.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw-queue-assignment-'));
const db = path.join(root, 'queue.db');
let store = new Store(db);
const ordinary = store.add('fixture', 'Dev-задача #10', 100, 4);
const docs = store.add('fixture', 'Dev-задача #11', 200, 8);
const history = store.add('fixture', 'Dev-задача #12', 300, 6);
const absentGeneration = store.add('fixture', 'Dev-задача #13', 400);
const rows = new Map(
  [ordinary, docs, history].map((t) => [
    t.devId,
    { id: t.devId, queueGeneration: t.queueGeneration, status: 'queued', workerMayTake: true, project: t.project },
  ]),
);
let trackerFails = false;
let trackerRequests = 0;
const worker = Object.assign(Object.create(Worker.prototype), {
  config: {
    token: 'fixture-only',
    projects: { fixture: {} },
    freellmapiEnabled: true,
    freellmapiPilotContractVersion: 2,
    freellmapiModelAllowlist: ['auto:ocworker-free'],
    freellmapiPilotDevIds: [docs.devId],
    freellmapiPilotFiles: {
      [docs.devId]: {
        project: 'fixture',
        files: ['docs/planning.md'],
        expectedFile: 'review.md',
        prompt: 'Review these docs only.',
      },
    },
  },
  store,
  mutating: Promise.resolve(),
  tracker: {
    siteUrl: 'https://fixture.invalid/dev',
    note: async () => {},
    async request(method, endpoint) {
      assert.equal(method, 'GET');
      trackerRequests++;
      if (trackerFails) throw new Error('private credential must never reach receipt');
      return { task: rows.get(Number(endpoint.split('/')[1])) };
    },
  },
});
const server = createApi(worker).listen(0, '127.0.0.1');
await once(server, 'listening');
const rootUrl = `http://127.0.0.1:${server.address().port}`;
const request = (task, executorId, expectedRevision = 0, queueGeneration = task.queueGeneration) => ({
  devId: task.devId,
  queueGeneration,
  expectedRevision,
  executorId,
  requestId: randomUUID(),
});
async function assign(queueId, body, { auth = true, suffix = '' } = {}) {
  const response = await fetch(`${rootUrl}/queue/${queueId}/executor${suffix}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: 'Bearer fixture-only' }) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

try {
  const mainRequest = request(ordinary, 'main');
  assert.equal((await assign(ordinary.id, mainRequest, { auth: false })).status, 401);
  assert.equal((await assign(ordinary.id, mainRequest, { suffix: '?extra=1' })).status, 400);
  assert.equal((await assign(ordinary.id, { ...mainRequest, provider: 'untrusted' })).status, 400);
  assert.equal((await assign(ordinary.id, { ...mainRequest, requestId: 'x' })).status, 400);
  assert.equal((await assign(randomUUID(), mainRequest)).status, 404);
  assert.equal((await assign(ordinary.id, request(ordinary, 'main', 0, 5))).status, 409);
  assert.equal((await assign(absentGeneration.id, request(absentGeneration, 'main', 0, 1))).status, 409);
  assert.equal((await assign(ordinary.id, request(ordinary, 'freellmapi'))).status, 409);
  assert.equal((await assign(docs.id, request(docs, 'main'))).status, 409);
  store.update(history.id, { attempts: [{ number: 1 }] });
  assert.equal((await assign(history.id, request(history, 'main'))).status, 409);

  const first = await assign(ordinary.id, mainRequest);
  assert.deepEqual(first, {
    status: 200,
    body: {
      ok: true,
      queueId: ordinary.id,
      devId: ordinary.devId,
      queueGeneration: 4,
      executorId: 'main',
      queueAssignmentRev: 1,
      requestId: mainRequest.requestId,
    },
  });
  assert.equal((await assign(ordinary.id, { ...mainRequest, executorId: 'shared' })).status, 409);
  assert.equal((await assign(ordinary.id, request(ordinary, 'shared'))).status, 409);
  assert.equal((await assign(ordinary.id, request(ordinary, 'main', 1))).body.queueAssignmentRev, 1);
  const twoMoves = await Promise.all([
    assign(ordinary.id, request(ordinary, 'shared', 1)),
    assign(ordinary.id, request(ordinary, 'shared', 1)),
  ]);
  assert.deepEqual(twoMoves.map((r) => r.status).sort(), [200, 409]);

  store.update(docs.id, { status: 'blocked', blockedReason: 'dependency' });
  assert.equal((await assign(docs.id, request(docs, 'freellmapi'))).status, 200);
  assert.deepEqual(
    store.list().map((t) => t.id),
    [ordinary.id, docs.id, history.id, absentGeneration.id],
  );
  assert.deepEqual(
    store.list().map((t) => t.attempts.length),
    [0, 0, 1, 0],
  );

  store.close();
  store = new Store(db);
  worker.store = store;
  assert.equal(queueAssignmentState(store.get(docs.id)).executorId, 'freellmapi');
  trackerFails = true;
  const before = trackerRequests;
  assert.deepEqual(await assign(ordinary.id, mainRequest), first, 'exact replay survives restart and later assignment');
  assert.equal(trackerRequests, before);
  const trackerFail = await assign(ordinary.id, request(ordinary, 'main', 2));
  assert.equal(trackerFail.status, 503);
  assert.doesNotMatch(trackerFail.body.error, /credential/);
  trackerFails = false;
  rows.get(ordinary.devId).workerMayTake = false;
  assert.equal((await assign(ordinary.id, request(ordinary, 'main', 2))).status, 409);
  rows.get(ordinary.devId).workerMayTake = true;
  rows.get(ordinary.devId).queueGeneration++;
  assert.equal((await assign(ordinary.id, request(ordinary, 'main', 2))).status, 409);

  let launches = 0;
  worker.reserveTaskQuota = () => {
    launches++;
    throw new Error('must not launch');
  };
  await worker.launch(ordinary, SLOT_NVIDIA); // independent tracker generation changed after the CAS
  await worker.launch(docs, SLOT_NVIDIA); // no ordinary/main shell for scoped docs
  worker.config.freellmapiEnabled = false;
  worker.config.freellmapiPilotDevIds = [];
  await worker.launch(docs, SLOT_FREELLM); // pinned Free never falls back when removed/disabled
  assert.equal(worker.queueAssignmentAllowsProvider(store.get(docs.id), SLOT_NVIDIA), false);
  assert.equal(worker.queueAssignmentAllowsProvider(store.get(docs.id), SLOT_FREELLM), false);
  assert.equal(launches, 0);
  assert.equal((await worker.nextReady()).id, ordinary.id);

  // The actual sync entry point observes a release+requeue between list polls.
  rows.get(ordinary.devId).queueGeneration--;
  const newer = { ...rows.get(docs.devId), title: 'Review', queueGeneration: 9, queuedAt: 550 };
  rows.set(docs.devId, newer);
  worker.config.freellmapiEnabled = true;
  worker.config.freellmapiPilotDevIds = [docs.devId];
  await worker.adoptTrackerQueue([
    ...rows.values(),
    {
      id: absentGeneration.devId,
      project: 'fixture',
      workerMayTake: true,
      queuedAt: 400,
    },
  ]);
  assert.equal(store.get(docs.id).status, 'cancelled');
  assert.equal(store.get(docs.id).trackerOutcome, undefined);
  const queuedAgain = store.list().find((task) => task.devId === docs.devId && task.queueGeneration === 9);
  assert.notEqual(queuedAgain.id, docs.id);
  assert.equal(queueAssignmentState(queuedAgain).revision, 0);
  assert.equal((await assign(queuedAgain.id, request(queuedAgain, 'freellmapi'))).status, 200);
  worker.freellm = { model: 'freellmapi/auto:ocworker-free' };
  worker.model = {};
  worker.reserveTaskQuota = async () => null;
  worker.instanceFor = (provider) => ({
    start: async (task, options) => {
      assert.equal(provider, SLOT_FREELLM);
      assert.equal(task.id, queuedAgain.id);
      assert.equal(options.exactModel, 'freellmapi/auto:ocworker-free');
      launches++;
      return { ok: true };
    },
  });
  await worker.launch(queuedAgain, SLOT_FREELLM);
  assert.equal(launches, 1);

  // A local claim/attempt happens first: the serial endpoint must not resurrect the task.
  await worker.serial(() => store.update(ordinary.id, { status: 'running', attempts: [{ number: 1 }] }));
  assert.equal((await assign(ordinary.id, request(ordinary, 'main', 2))).status, 409);
  // A genuinely new tracker generation starts shared, without inheriting the old durable intent.
  store.update(ordinary.id, { status: 'cancelled' });
  const reincarnated = store.add('fixture', 'Dev-задача #10', 500, 5);
  assert.deepEqual(queueAssignmentState(reincarnated), { executorId: 'shared', revision: 0, requiresPilot: false });
  assert.equal((await assign(reincarnated.id, mainRequest)).status, 409);
} finally {
  await new Promise((resolve) => server.close(resolve));
  store.close();
  await fs.rm(root, { recursive: true, force: true });
}
console.log(
  'queue assignment: signed relay auth, durable idempotency + CAS, tracker generation and executor guards OK',
);
