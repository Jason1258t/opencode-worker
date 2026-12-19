import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import http from 'node:http';
import { TfcPlansTracker } from '../tracker-tfc-plans.mjs';
import { performVerifiedTrackerStart, reconcileTrackerStart } from '../tracker-start-receipt.mjs';

const expected = {
  devId: 902,
  generation: 6,
  attempt: 6,
  project: 'tfc-scripts',
  holder: 'ocworker',
  queueId: '8fd0bd73-7d65-492f-94b7-e0dd3c8cedbf',
  claimIdentity: 'a1b29b52-af89-4ce8-8172-1c013ceaf616',
};
const task = { id: 902, project: 'tfc-scripts', queueGeneration: 6, status: 'doing', assignee: 'ocworker', rev: 77 };
const startReceipt = { ...expected, schema: 1, state: 'current', committedRev: 77 };
test('only authenticated exact current receipt can continue the same process', () => {
  assert.deepEqual(reconcileTrackerStart({ expected, response: { task, startReceipt } }), {
    action: 'continue-exact-attempt',
    committedRev: 77,
  });
  for (const patch of [{ attempt: 5 }, { generation: 5 }, { claimIdentity: expected.queueId }, { state: 'superseded' }])
    assert.equal(
      reconcileTrackerStart({ expected, response: { task, startReceipt: { ...startReceipt, ...patch } } }).action,
      'hold',
    );
  for (const patch of [{ status: 'queued' }, { rev: 78 }, { assignee: 'Other' }, { project: 'wrong' }])
    assert.equal(
      reconcileTrackerStart({ expected, response: { task: { ...task, ...patch }, startReceipt } }).action,
      'hold',
    );
});
test('legacy queued or doing and lease or prose cannot prove exact /start', () => {
  for (const status of ['queued', 'doing'])
    assert.equal(
      reconcileTrackerStart({
        expected,
        response: {
          task: { ...task, status, claimId: expected.claimIdentity },
          notes: [{ text: 'exact-looking note' }],
        },
      }).reason,
      'no-exact-receipt',
    );
});

test('real HTTP adapter resumes exact receipt after transport loss with exactly one POST and one GET', async (t) => {
  const calls = [];
  let exact = true;
  const server = http.createServer((req, res) => {
    calls.push(req.method);
    assert.equal(req.headers.authorization, 'Bearer synthetic-key');
    if (req.method === 'POST') return req.socket.destroy();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ task, startReceipt: exact ? startReceipt : { ...startReceipt, attempt: 9 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const tracker = new TfcPlansTracker({
    url: 'http://127.0.0.1:' + server.address().port,
    token: 'synthetic-key',
    agentName: 'ocworker',
    enabled: true,
  });
  const invoke = (p) =>
    performVerifiedTrackerStart({
      expected: p,
      start: () => tracker.request('POST', 'tasks/902/start', {}),
      readCurrent: (id) => tracker.request('GET', 'tasks/902/start-receipt?claimIdentity=' + id),
    });
  assert.deepEqual(await invoke(expected), { recovered: true });
  assert.deepEqual(calls.splice(0), ['POST', 'GET']);
  exact = false;
  await assert.rejects(invoke(expected), /Dev tracker недоступен/);
  assert.deepEqual(calls.splice(0), ['POST', 'GET']);
  await assert.rejects(invoke(null), /Dev tracker недоступен/);
  assert.deepEqual(calls, ['POST'], 'default-off never reads receipt or replays POST');
});
