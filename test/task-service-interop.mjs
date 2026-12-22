import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createTaskServiceClient } from '../task-service-client.mjs';
test('TaskService v1 — полный цикл SQLite в изолированном каталоге', async (t) => {
  const root = process.env.OCW_API_DIR;
  const { openTaskStore } = await import(root + '/lib/task-store.mjs');
  const { createTaskApi } = await import(root + '/lib/task-api.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'task-client-'));
  const taskStore = openTaskStore(dir);
  t.after(() => {
    taskStore.close();
    rmSync(dir, { recursive: true });
  });
  const api = createTaskApi({ taskStore });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const [status, value] = await api.handle(
        req.method,
        url.pathname.slice(1).split('/'),
        Object.fromEntries(url.searchParams),
        chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null,
        { role: 'worker', name: 'agent' },
        req.headers,
      );
      res.writeHead(status).end(JSON.stringify(value));
    } catch (error) {
      console.error(error.message);
      res.writeHead(error.status || 500).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = createTaskServiceClient({
    url: 'http://127.0.0.1:' + server.address().port,
    token: 'fixture',
    project: 'demo',
    instanceId: 'agent',
  });
  const initial = await client.create({ title: 'Проверка', idempotencyKey: 'create' });
  await client.note(initial, 'Заметка');
  const task = await client.get(initial.id);
  assert.equal(task.notes.at(-1).text, 'Заметка');
  await client.queue(task);
  const [queued] = await client.queued();
  assert.equal(queued.id, task.id);
  const claim = await client.claim(queued, { claimId: 'one', idempotencyKey: 'claim' });
  const current = await client.heartbeat(claim, { idempotencyKey: 'heartbeat' });
  const released = await client.release(current, { idempotencyKey: 'release' });
  const second = await client.claim(await client.queue(released), { claimId: 'two', idempotencyKey: 'second' });
  const done = await client.finish(second, { report: 'Готово', idempotencyKey: 'finish' });
  assert.equal(done.state, 'finished');
});
