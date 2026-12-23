import {
  createTaskServiceReconciliation,
  createTaskServiceLauncher,
  createOrdinaryTaskServiceReconciliation,
} from '../task-service-reconciliation.mjs';
import { terminalIntent } from '../terminal-reconciliation.mjs';
import { engineeringDestination } from '../src/common/index.mjs';
import { createHash } from 'node:crypto';
import { ordinaryTaskService, fenceOrdinarySource } from '../ordinary-task-service.mjs';
import { Store } from '../store.mjs';
import { claimOrdinaryBrief } from '../ordinary-tracker-admission.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createTaskServiceClient, createTaskServiceQueueReader } from '../task-service-client.mjs';
const apiVersion = 'task-service/v1',
  project = 'demo';
const current = {
  id: 'tfc:pack/pack:1055',
  apiVersion,
  _externalDevId: 1055,
  project,
  state: 'queued',
  workerMayTake: true,
  rev: 7,
  queueGeneration: 3,
};
async function fixture(t, respond) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({
      url: req.url,
      headers: req.headers,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null,
    });
    respond(res, calls.at(-1));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const client = createTaskServiceClient({ url, token: 'secret', project, instanceId: 'main' });
  return { client, calls, url };
}
test('Запуск требует точной квитанции, незнакомое поколение не отправляется', async (t) => {
  const params = {
    attempt: 1,
    queueId: randomUUID(),
    claimIdentity: randomUUID(),
    generation: 3,
    executorId: 'free',
    profileId: 'docs',
    expectedRev: 7,
  };
  const holder = 'ocworker';
  const startReceipt = {
    schema: 1,
    state: 'current',
    devId: 1055,
    project,
    queueId: params.queueId,
    generation: 3,
    attempt: 1,
    claimIdentity: params.claimIdentity,
    committedRev: 8,
    holder,
  };
  const task = { id: 1055, status: 'doing', assignee: holder, project, rev: 8, queueGeneration: 3 };
  const { client, calls } = await fixture(t, (res) => res.end(JSON.stringify({ apiVersion, task, startReceipt })));
  await assert.rejects(client.start(current, { ...params, generation: 4 }));
  await assert.rejects(client.start({ ...current, workerMayTake: false }, params));
  assert.equal(calls.length, 0);
  assert.deepEqual((await client.start(current, params)).task, task);
  assert.equal(calls[0].url, '/tasks/tfc%3Apack%2Fpack%3A1055/start');
  assert.equal(calls[0].headers.authorization, 'Bearer secret');
  assert.deepEqual(calls[0].body, { ...params, project });
  startReceipt.attempt = 2;
  await assert.rejects(client.start(current, params), { delivery: 'unknown' });
  assert.equal(calls.length, 2);
});
test('Обрыв после записи не вызывает повтора, редиректы запрещены', async (t) => {
  const { client, calls } = await fixture(t, (res, { url }) => {
    if (url.endsWith('/journal')) res.destroy();
    else if (url.endsWith('/invalid')) res.end(JSON.stringify({ ...current, id: 'invalid', project: 'other' }));
    else res.writeHead(307, { Location: '/dev/tasks' }).end();
  });
  await assert.rejects(client.note(current, 'Отчёт'), { delivery: 'unknown' });
  await assert.rejects(client.get('invalid'));
  await assert.rejects(client.queued());
  assert.equal(calls.length, 3);
  assert.ok(calls.every(({ url }) => url.startsWith('/tasks')));
});

test('Выдача только публичного текста после точной квитанции v1', async (t) => {
  const queueId = randomUUID(),
    claimIdentity = randomUUID();
  const holder = 'ocworker';
  const { client, calls } = await fixture(t, (res, { body }) =>
    res.end(
      JSON.stringify(
        body
          ? {
              apiVersion,
              task: { id: 1055, status: 'doing', assignee: holder, project, rev: 8, queueGeneration: 3 },
              startReceipt: {
                schema: 1,
                state: 'current',
                devId: 1055,
                project,
                queueId,
                generation: 3,
                attempt: 1,
                claimIdentity,
                committedRev: 8,
                holder,
              },
            }
          : { ...current, title: 'Задание', notes: ['Не передавать'] },
      ),
    ),
  );
  const args = {
    taskService: client,
    taskRef: current.id,
    claimIdentity,
    task: { id: queueId, devId: 1055, queueGeneration: 3, project },
    attempt: { number: 1, ordinaryAdmission: { trackerRev: 7, executorId: 'main', profileId: 'demo' } },
    profile: {},
  };
  await assert.rejects(claimOrdinaryBrief({ ...args, tracker: {} }));
  assert.equal(await claimOrdinaryBrief(args), 'Задание');
  assert.equal(calls.length, 2);
});

test('Демон отвергает второй источник в том же каталоге и ключ Pack', () => {
  const store = new Store(':memory:');
  const source = { url: 'https://example.org', project, refPrefix: 'tfc:pack/pack:' };
  fenceOrdinarySource(store, source);
  fenceOrdinarySource(store, source);
  assert.throws(() => fenceOrdinarySource(store));
  assert.throws(() => fenceOrdinarySource(store, { ...source, project: 'other' }));
  assert.throws(() =>
    ordinaryTaskService({ ordinaryTaskService: source }, { OCW_TASK_TOKEN: 'test', TFC_PACK_TOKEN: 'test' }),
  );
  store.db.close();
});

test('Потерянный ответ — один start, один адресный запрос квитанции, инспекция не разрешает запуск', async (t) => {
  const params = {
    attempt: 1,
    queueId: randomUUID(),
    claimIdentity: randomUUID(),
    generation: 3,
    executorId: 'freellmapi',
    profileId: 'docs',
    expectedRev: 7,
    note: 'Текст',
  };
  const holder = 'ocworker';
  const startReceipt = {
    schema: 1,
    state: 'current',
    devId: 1055,
    project,
    queueId: params.queueId,
    generation: 3,
    attempt: 1,
    claimIdentity: params.claimIdentity,
    committedRev: 8,
    holder,
  };
  const task = { id: 1055, status: 'doing', assignee: holder, project, rev: 8, queueGeneration: 3 };
  let mode = 'lost';
  const { client, calls } = await fixture(t, (res, { url }) => {
    if (mode === 'denied') return res.writeHead(409).end();
    if (url.endsWith('/start')) return res.destroy();
    res.end(JSON.stringify({ apiVersion, task, startReceipt, ...(mode === 'recovery' ? { recoveryOnly: true } : {}) }));
  });
  assert.deepEqual((await client.start(current, params)).startReceipt, startReceipt);
  assert.deepEqual(
    calls.map((x) => x.url.split('/').at(-1)),
    ['start', 'start-receipt'],
  );
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[0].headers.authorization, calls[1].headers.authorization);
  await assert.rejects(client.inspectStart(current.id, 1055, params));
  mode = 'recovery';
  const inspection = await client.inspectStart(current.id, 1055, params);
  assert.deepEqual(inspection, { recoveryOnly: true, startReceipt });
  assert.equal(calls.at(-1).url.split('/').at(-1), 'inspect-start');
  await assert.rejects(client.start(current, params), { delivery: 'unknown' });
  mode = 'denied';
  const count = calls.length;
  await assert.rejects(client.start(current, params), { statusCode: 409 });
  assert.equal(calls.length, count + 1);
});

test('Контроллер использует только отдельный ключ и сверяет потерянный ответ без новой записи', async (t) => {
  const claimIdentity = randomUUID(),
    queueId = randomUUID(),
    devId = 1055,
    ref = current.id;
  const request = {
    queueId,
    generation: 3,
    attempt: 1,
    project,
    claimIdentity,
    expectedRev: 7,
    executorId: 'freellmapi',
    profileId: 'docs',
  };
  const startReceipt = {
    queueId,
    generation: 3,
    attempt: 1,
    project,
    claimIdentity,
    holder: 'ocworker',
    devId,
    schema: 1,
    state: 'current',
    committedRev: 8,
  };
  const task = { id: devId, rev: 8, assignee: 'ocworker', status: 'doing', project, queueGeneration: 3 };
  const fence = 'a'.repeat(64);
  const intent = terminalIntent(startReceipt, fence);
  const intentDigest = createHash('sha256')
    .update(JSON.stringify([devId, 1, 8, claimIdentity, intent.completionId, fence, 3, queueId]))
    .digest('hex');
  let receipt;
  const { url, calls } = await fixture(t, (res, { url }) => {
    const op = url.split('/').at(-1).split('?')[0];
    if (op === 'reconcile-attempt-ordered') {
      receipt = {
        schema: 1,
        devId,
        completionId: intent.completionId,
        intentDigest,
        committedRev: 9,
        status: 'review',
        recordedAt: Date.now(),
      };
      return res.destroy();
    }
    const data = {
      'inspect-start': { apiVersion, task, startReceipt, recoveryOnly: true },
      'reconciliation-capability': {
        reconciliation: { version: 2, exactStartReceipt: true, terminalReceipt: true, controlFence: 'server-cas-v1' },
      },
      'reconciliation-arm': {
        control: { state: 'armed', completionId: intent.completionId, expiresAt: Date.now() + 10000 },
      },
      'reconciliation-fence': { fence },
      'reconcile-receipt': { receipt },
    }[op];
    res.end(JSON.stringify(data));
  });
  const client = createTaskServiceReconciliation({ url, token: 'controller', devId, ref, request });
  assert.equal(client.startExact, undefined);
  await assert.rejects(client.inspectStart(ref, devId, { ...request, attempt: 2 }));
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.inspectStart(ref, devId, request), { startReceipt, recoveryOnly: true });
  assert.equal(await client.readFence(startReceipt), fence);
  assert.equal((await client.deliver(intent)).state, 'committed');
  assert.equal((await client.deliver(intent)).state, 'committed');
  assert.equal(calls.filter((x) => x.url.endsWith('/reconcile-attempt-ordered')).length, 1);
  assert.ok(
    calls.every(
      (x) =>
        x.headers.authorization === 'Bearer controller' &&
        (x.url === '/tasks/reconciliation-capability' || x.url.startsWith('/tasks/' + encodeURIComponent(ref) + '/')),
    ),
  );
});

for (const executorId of ['main', 'freellmapi']) {
  test(`${executorId}: bounded invocation factory сохраняет точную policy note и порядок receipt→consume`, async (t) => {
    const profileId = 'bounded-docs-review-v1';
    const note = 'owner-task-budget=15000;timeMs=300000;free-only';
    const params = {
      queueId: randomUUID(),
      generation: 3,
      attempt: 1,
      claimIdentity: randomUUID(),
      expectedRev: 7,
      executorId,
      profileId,
      branch: 'fixture/bounded',
      invocation: randomUUID(),
      note,
    };
    const receipt = {
      schema: 1,
      state: 'current',
      holder: 'ocworker',
      devId: 1055,
      project,
      queueId: params.queueId,
      generation: 3,
      attempt: 1,
      claimIdentity: params.claimIdentity,
      committedRev: 8,
    };
    let persisted = false;
    const { url, calls } = await fixture(t, (res, { url, body }) => {
      if (!body) return res.end(JSON.stringify(current));
      assert.equal(body.executorId, executorId);
      assert.equal(body.profileId, profileId);
      assert.equal(body.note, note);
      if (url.endsWith('/reconcile-launch')) assert.equal(persisted, true);
      res.end(
        JSON.stringify({
          apiVersion,
          task: {
            id: 1055,
            rev: 8,
            status: 'doing',
            assignee: 'ocworker',
            project,
            queueGeneration: 3,
            branch: params.branch,
          },
          startReceipt: receipt,
          ...(url.endsWith('/reconcile-launch') && {
            launch: { invocation: params.invocation, claimIdentity: params.claimIdentity },
          }),
        }),
      );
    });
    const options = { url, token: 'synthetic-controller', project, executorId, profileId, admissionNote: note };
    const launch = createTaskServiceLauncher(options);
    assert.deepEqual(await launch(current.id, 1055, { ...params, executorId: 'other' }, () => true), {
      state: 'rejected',
    });
    assert.deepEqual(await launch(current.id, 1055, { ...params, note: 'other-policy' }, () => true), {
      state: 'rejected',
    });
    assert.equal(calls.length, 0);
    assert.deepEqual(
      await launch(current.id, 1055, params, async (value) => {
        assert.equal(Object.isFrozen(value), true);
        assert.deepEqual(value, receipt);
        persisted = true;
        return true;
      }),
      { state: 'started', receipt },
    );
    assert.deepEqual(
      calls.map((x) => x.url.split('/').at(-1)),
      [encodeURIComponent(current.id), 'start', 'reconcile-launch'],
    );
    assert.deepEqual(calls[1].body, calls[2].body);
    const held = createTaskServiceLauncher(options);
    persisted = false;
    assert.deepEqual(await held(current.id, 1055, params, () => false), { state: 'held' });
    assert.equal(calls.filter((x) => x.url.endsWith('/reconcile-launch')).length, 1);
    const reconcile = createOrdinaryTaskServiceReconciliation({ ...options, refPrefix: 'tfc:pack/pack:', launch });
    assert.deepEqual(
      await reconcile.startExclusive(
        { ...params, devId: 1055, project, holder: 'ocworker', baseRev: 7, executorId: 'other' },
        params.branch,
        params.invocation,
        () => true,
      ),
      { state: 'rejected' },
    );
    for (const bad of [
      { executorId: 'other' },
      { profileId: 'ordinary-local-code-v1', executorId: 'main' },
      { admissionNote: undefined },
      { admissionNote: ' ' },
      { admissionNote: 'x'.repeat(1025) },
    ])
      assert.throws(() => createTaskServiceLauncher({ ...options, ...bad }));
  });
}

test('invocation protocol отвергает неизвестные пары до HTTP', async (t) => {
  const { client, calls } = await fixture(t, (res) => res.end('{}'));
  const params = {
    queueId: randomUUID(),
    generation: 3,
    attempt: 1,
    claimIdentity: randomUUID(),
    expectedRev: 7,
    invocation: randomUUID(),
  };
  for (const [executorId, profileId] of [
    ['main', 'ordinary-local-code-v1'],
    ['other', 'bounded-docs-review-v1'],
    ['main', 'unknown'],
    ['freellmapi', 'unknown'],
  ])
    await assert.rejects(client.start(current, { ...params, executorId, profileId }));
  assert.equal(calls.length, 0);
});

test('engineering no-start requires explicit capability, exact bound identity and actual canonical response', async (t) => {
  const request = {
    queueId: randomUUID(),
    generation: 3,
    attempt: 1,
    project,
    expectedRev: 7,
    claimIdentity: randomUUID(),
    executorId: 'main',
    profileId: 'bounded-engineering-v1',
    invocation: randomUUID(),
    note: 'approved',
  };
  const destinationRef = engineeringDestination({ ...request, devId: 1055 });
  request.branch = destinationRef.slice(11);
  request.engineeringScope = {
    sourceCommit: 'a'.repeat(40),
    repository: 'owner/demo',
    destinationRef,
    scopeSha256: 'b'.repeat(64),
  };
  const exact = {
    state: 'never-admitted',
    claimIdentity: request.claimIdentity,
    invocation: request.invocation,
    recordedAt: Date.now(),
  };
  let capability = false,
    outcome = 'lost';
  const { url, calls } = await fixture(t, (res, { url, body }) => {
    if (url.endsWith('/reconciliation-capability'))
      return res.end(
        JSON.stringify({
          reconciliation: { admittedLaunch: 'invocation-v1', ...(capability && { noStartFence: 'never-admitted-v1' }) },
        }),
      );
    assert.equal(url, '/tasks/' + encodeURIComponent(current.id) + '/reconciliation-no-start');
    assert.deepEqual(body, { claimIdentity: request.claimIdentity, invocation: request.invocation });
    if (outcome === 'lost') return res.destroy();
    res.end(JSON.stringify(outcome === 'wrong' ? { ...exact, invocation: randomUUID() } : exact));
  });
  const client = createOrdinaryTaskServiceReconciliation({
    url,
    token: 'controller',
    project,
    refPrefix: 'tfc:pack/pack:',
    executorId: 'main',
    profileId: request.profileId,
    admissionNote: request.note,
    engineeringRequest: request,
  });
  await assert.rejects(client.neverStart(1055, { ...request, claimIdentity: randomUUID() }));
  await assert.rejects(client.neverStart(1056, request));
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.neverStart(1055, request), { state: 'unknown' });
  assert.equal(calls.length, 1);
  capability = true;
  assert.deepEqual(await client.neverStart(1055, request), { state: 'unknown' });
  outcome = 'wrong';
  assert.deepEqual(await client.neverStart(1055, request), { state: 'unknown' });
  outcome = 'verified';
  assert.deepEqual(await client.neverStart(1055, request), exact);
  assert.deepEqual(await client.neverStart(1055, request), exact);
});

test('Dedicated origin reader retries bounded transport/5xx only; auth, malformed body, redirect and writes are single-shot', async (t) => {
  let state = '5xx',
    attempts = 0;
  const { url, calls } = await fixture(t, (res) => {
    attempts++;
    if (state === '5xx' && attempts < 3) {
      res.writeHead(503).end();
      return;
    }
    if (state === 'transport' && attempts === 1) {
      res.destroy();
      return;
    }
    if (state === 'denied') {
      res.writeHead(403).end();
      return;
    }
    if (state === 'redirect') {
      res.writeHead(307, { Location: '/unexpected' }).end();
      return;
    }
    if (state === 'malformed') {
      res.end('bad json');
      return;
    }
    if (state === 'write') {
      res.writeHead(503).end();
      return;
    }
    res.end(JSON.stringify({ apiVersion, tasks: [current], count: 1 }));
  });
  const reader = createTaskServiceQueueReader({ url, token: 'secret', readRetries: 2 });
  assert.equal((await reader.queued()).length, 1);
  assert.equal(attempts, 3);
  state = 'transport';
  attempts = 0;
  assert.equal((await reader.queued()).length, 1);
  assert.equal(attempts, 2);
  for (const s of ['denied', 'redirect', 'malformed']) {
    state = s;
    attempts = 0;
    await assert.rejects(reader.queued());
    assert.equal(attempts, 1);
  }
  state = 'write';
  attempts = 0;
  const client = createTaskServiceClient({ url, token: 'secret', project, instanceId: 'main', readRetries: 2 });
  await assert.rejects(client.note(current, 'test'), { delivery: 'unknown' });
  assert.equal(attempts, 1);
  assert.ok(calls.every((c) => c.url.startsWith('/tasks')));
});

test('engineering launcher retries only independent preflight read and classifies definitive start rejection', async (t) => {
  const request = {
    queueId: randomUUID(),
    generation: 3,
    attempt: 1,
    project,
    expectedRev: 7,
    claimIdentity: randomUUID(),
    executorId: 'main',
    profileId: 'bounded-engineering-v1',
    invocation: randomUUID(),
    note: 'approved',
  };
  const destinationRef = engineeringDestination({ ...request, devId: 1055 });
  request.branch = destinationRef.slice(11);
  request.engineeringScope = {
    sourceCommit: 'a'.repeat(40),
    repository: 'owner/demo',
    destinationRef,
    scopeSha256: 'b'.repeat(64),
  };
  let reads = 0;
  const { url, calls } = await fixture(t, (res, { url }) => {
    if (url.endsWith('/start')) {
      res.writeHead(409);
      return res.end('ignored-private-body');
    }
    if (++reads === 1) {
      res.writeHead(503);
      return res.end('temporary');
    }
    return res.end(JSON.stringify(current));
  });
  const launch = createTaskServiceLauncher({
    url,
    token: 'controller',
    project,
    executorId: request.executorId,
    profileId: request.profileId,
    admissionNote: request.note,
    engineeringRequest: request,
  });
  await assert.rejects(
    () => launch(current.id, 1055, request, () => true),
    (error) => {
      assert.equal(error.launchPhase, 'start-write-or-readback');
      assert.equal(error.statusCode, 409);
      assert.equal(error.transportClass, 'http-or-response');
      assert.equal(error.message, 'TaskService launcher held');
      return true;
    },
  );
  assert.equal(reads, 2);
  assert.equal(calls.filter((x) => x.url.endsWith('/start')).length, 1);
  assert.equal(calls.filter((x) => x.url.endsWith('/start-receipt')).length, 0);
});
