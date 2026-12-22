import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { ordinaryTaskService } from '../ordinary-task-service.mjs';
import { claimOrdinaryBrief } from '../ordinary-tracker-admission.mjs';

test('Два HTTP-сервиса — адресный запуск по квитанции без снимка в Pack', async (t) => {
  const root = process.env.OCW_API_DIR;
  const { openDev } = await import(root + '/../pack-server/lib/dev.mjs');
  const { startAdmission } = await import(root + '/lib/start-admission.mjs');
  const { openTaskStoreTfc } = await import(root + '/lib/task-store-tfc.mjs');
  const { createTaskApi } = await import(root + '/lib/task-api.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'admission-'));
  const dev = openDev(dir, { admissionPrincipal: 'trusted' });
  t.after(() => {
    dev.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const who = { via: 'key', role: 'worker', id: 'trusted', name: 'Service' };
  const [, { task }] = await dev.route(
    'POST',
    ['tasks'],
    new URLSearchParams(),
    { status: 'queued', project: 'example', title: 'Проверка' },
    { ...who, role: 'admin' },
  );
  const { id, project, queueGeneration: generation, rev: expectedRev } = task;
  const queueId = randomUUID(),
    claimIdentity = randomUUID();
  const row = {
    queueId,
    project,
    devId: id,
    trackerRev: expectedRev,
    executorId: 'freellmapi',
    executionProfileId: 'ordinary-free',
    attempts: 1,
    queueGeneration: generation,
  };
  const snapshot = {
    stateVersion: 5,
    publishedBy: 'main',
    publishedAt: Date.now(),
    instances: [{ id: 'freellmapi', paused: false }],
    paused: false,
    currentByExecutor: { freellmapi: row },
  };
  async function listen(handler) {
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://localhost'),
          chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const [status, value] = await handler(
          req.method,
          url.pathname.slice(1).split('/'),
          url.searchParams,
          chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null,
        );
        res.writeHead(status).end(JSON.stringify(value));
      } catch (e) {
        console.error(e.message);
        res.writeHead(e.status || 500).end();
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
  }
  const packBase = await listen((method, parts, params, b) => dev.route(method, parts.slice(1), params, b, who));
  const taskStore = openTaskStoreTfc({ packBase, packToken: 'test' });
  const api = createTaskApi({ taskStore, _config: { tasksAdapter: 'tfc' } });
  const worker = { role: 'worker', id: 'daemon', name: 'agent' };
  const url = await listen(async (method, parts, params, request) =>
    parts[2] === 'start'
      ? [
          200,
          await startAdmission({
            principal: 'daemon',
            workerId: 'main',
            who: worker,
            request,
            snapshot,
            taskStore,
            ref: decodeURIComponent(parts[1]),
          }),
        ]
      : api.handle(method, parts, Object.fromEntries(params), request, worker),
  );
  const adapter = ordinaryTaskService(
    { ordinaryTaskService: { url, project, refPrefix: 'tfc:pack/pack:' } },
    { OCW_TASK_TOKEN: 'fixture' },
  );
  const { taskService } = adapter;
  const [card] = await adapter.queued();
  assert.equal(card.id, id);
  assert.equal(card.status, 'queued');
  await adapter.note(id, 'Проверка очереди');
  const latest = (await adapter.request('GET', 'tasks/' + id)).task;
  row.trackerRev = latest.rev;
  const [queued] = await taskService.queued();
  assert.equal(queued._externalDevId, id);
  const args = {
    taskService,
    taskRef: queued.id,
    claimIdentity,
    task: { id: queueId, devId: id, project, queueGeneration: generation },
    attempt: {
      number: 1,
      ordinaryAdmission: { trackerRev: row.trackerRev, executorId: 'freellmapi', profileId: 'ordinary-free' },
    },
    profile: {},
  };
  assert.equal((await claimOrdinaryBrief(args)).trim(), 'Проверка');
  assert.equal((await taskService.get(queued.id)).state, 'in-progress');
});
