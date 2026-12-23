import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { ordinaryTaskService } from '../ordinary-task-service.mjs';

test('Direct queue reader interoperates with the pinned TFC TaskService adapter, one ordered read', async (t) => {
  const root = process.env.OCW_API_DIR;
  const { openDev } = await import(root + '/../pack-server/lib/dev.mjs');
  const { openTaskStoreTfc } = await import(root + '/lib/task-store-tfc.mjs');
  const { createTaskApi } = await import(root + '/lib/task-api.mjs');
  const dir = mkdtempSync('/tmp/ocw-multi-interop-');
  const dev = openDev(dir);
  t.after(() => {
    dev.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const actor = { via: 'key', role: 'admin', id: 'local-fixture', name: 'local-fixture' };
  const names = Array.from({ length: 19 }, (_, i) => 'repo-' + (i + 1));
  for (const project of names) {
    await dev.route('POST', ['tasks'], new URLSearchParams(), { title: 'fixture', project, status: 'queued' }, actor);
  }
  const packCalls = [],
    directCalls = [];
  async function listen(calls, handler) {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      calls.push({ method: req.method, url: req.url });
      try {
        const [status, value] = await handler(req.method, url.pathname.slice(1).split('/'), url.searchParams);
        res.writeHead(status).end(JSON.stringify(value));
      } catch (e) {
        res.writeHead(e.status || 500).end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
  }
  const packBase = await listen(packCalls, (method, parts, params) =>
    dev.route(method, parts.slice(1), params, null, actor),
  );
  const taskStore = openTaskStoreTfc({ packBase, packToken: 'local-fixture' });
  const api = createTaskApi({ taskStore, _config: { tasksAdapter: 'tfc' } });
  const directUrl = await listen(directCalls, (method, parts, params) =>
    api.handle(method, parts, Object.fromEntries(params), null, { ...actor, role: 'worker' }),
  );
  const tracker = ordinaryTaskService(
    { ordinaryTaskService: { observeOnly: true, projects: names, refPrefix: 'tfc:pack/pack:', url: directUrl } },
    { OCW_TASK_TOKEN: 'local-fixture' },
  );
  const rows = await tracker.queued();
  assert.equal(rows.length, 19);
  assert.deepEqual(
    rows.map((r) => r.id),
    Array.from({ length: 19 }, (_, i) => i + 1),
  );
  assert.deepEqual(
    rows.map((r) => r.project),
    names,
  );
  assert.ok(rows.every((r) => r.queueGeneration === 1 && r.workerMayTake === true && r.blockedReason));
  assert.equal(packCalls.length, 1);
  assert.equal(directCalls.length, 1);
  assert.equal(new URL(directCalls[0].url, directUrl).searchParams.has('project'), false);
  assert.equal((await tracker.request('GET', 'tasks/19')).task.project, 'repo-19');
  assert.ok([...packCalls, ...directCalls].every((c) => c.method === 'GET'));
});
