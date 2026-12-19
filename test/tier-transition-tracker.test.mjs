import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { TfcPlansTracker } from '../tracker-tfc-plans.mjs';
import { createTierTransitionTracker } from '../tier-transition-tracker.mjs';

test('independent Pack-shaped GET must verify exact readback, not a purported POST receipt', async (t) => {
  const planned = {
    queueId: 'exact',
    devId: 900,
    project: 'fixture',
    generation: 3,
    model: 'nvidia/fixture',
    fromTier: 'C',
    toTier: 'B',
    expiresAt: 12345,
  };
  const task = { id: 900, project: 'fixture', status: 'queued', workerMayTake: true, queueGeneration: 3, rev: 5 };
  let notes = [];
  let writes = 0;
  let persist = false;
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer synthetic-token');
    if (req.method === 'POST') {
      assert.equal(req.url, '/dev/tasks/900/notes');
      writes++;
      let body = '';
      for await (const chunk of req) body += chunk;
      const { by, text } = JSON.parse(body);
      const addressed = [{ id: 42, task: 900, kind: 'note', author: by, text }];
      if (persist) notes = addressed;
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ task, notes: addressed }));
    }
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/dev/tasks/900?notes=20');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ task, notes }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const tracker = new TfcPlansTracker({
    url: 'http://127.0.0.1:' + server.address().port,
    token: 'synthetic-token',
    agentName: 'OpenCode',
    enabled: true,
  });
  const adapter = createTierTransitionTracker(tracker, { author: 'OpenCode' });
  assert.equal(await adapter.notify(planned), null);
  persist = true;
  const receipt = await adapter.notify(planned);
  assert.deepEqual(receipt, { id: 42, rev: 5 });
  assert.equal(await adapter.verifyNotice(receipt, planned), true);
  assert.equal(await adapter.notify(planned), null);
  assert.equal(writes, 2, 'existing exact note does not create another write');
  task.rev++;
  assert.equal(await adapter.verifyNotice(receipt, planned), false);
  task.queueGeneration++;
  assert.equal(await adapter.notify(planned), null);
  assert.equal(writes, 2);
});
