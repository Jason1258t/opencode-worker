import { ordinaryTaskService, fenceOrdinarySource } from '../ordinary-task-service.mjs';
import { Store } from '../store.mjs';
import { claimOrdinaryBrief } from '../ordinary-tracker-admission.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createTaskServiceClient } from '../task-service-client.mjs';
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
  const client = createTaskServiceClient({
    url: 'http://127.0.0.1:' + server.address().port,
    token: 'secret',
    project,
    instanceId: 'main',
  });
  return { client, calls };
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
  const holder = 'OCWorker';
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
  const holder = 'OCWorker';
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
