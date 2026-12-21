// Run only against a paired isolated checkout, never a deployment:
// OCW_PACK_DEV_MODULE=/absolute/server/pack-server/lib/dev.mjs node --test this-file
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  createTerminalReconciliation,
  openTerminalReconciliationOutbox,
  terminalIntent,
} from '../terminal-reconciliation.mjs';

const modulePath = process.env.OCW_PACK_DEV_MODULE;
if (!modulePath || !path.isAbsolute(modulePath)) throw new Error('Provide an absolute disposable Pack dev.mjs');
const { openDev } = await import(pathToFileURL(modulePath));
const identities = {
  controller: { via: 'key', role: 'worker', name: 'ocworker', id: 'controller-uid-fixture' },
  runner: { via: 'key', role: 'worker', name: 'ocworker', id: 'runner-uid-fixture' },
  operator: { via: 'key', role: 'admin', name: 'operator', id: 'operator-fixture' },
};

async function fixture(t, { enabled = true, orderedControl = false } = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tfc-1048-paired-'));
  const packPath = path.join(temp, 'pack');
  const dbPath = path.join(temp, 'completion.db');
  const authority = new Map();
  const options = enabled
    ? {
        authorizeReconciliationController: (who) => who.id === identities.controller.id,
        ...(orderedControl && { authorizeReconciliationControl: (who) => who.id === identities.controller.id }),
        verifyReconciliationAuthority: ({ principal, start, completionId, fence, reportId }) => {
          const expected = authority.get(completionId);
          if (
            principal !== identities.controller.id ||
            expected?.devId !== start.devId ||
            expected?.claimIdentity !== start.claimIdentity ||
            expected?.queueId !== start.queueId ||
            expected?.generation !== start.generation ||
            expected?.attempt !== start.attempt ||
            expected?.baseRev !== start.committedRev ||
            expected?.fence !== fence ||
            expected?.reportId !== reportId
          )
            return null;
          return expected.proof;
        },
      }
    : {};
  let pack = openDev(packPath, options);
  let outbox = openTerminalReconciliationOutbox(dbPath);
  const counters = { starts: 0, terminalWrites: 0 };
  const faults = {
    startReply: false,
    terminalReply: false,
    receiptOffline: false,
    versionedStartGone: false,
    revokeReply: false,
    terminalBarrier: null,
  };
  function pauseTerminal() {
    let entered, release;
    const arrived = new Promise((resolve) => {
      entered = resolve;
    });
    const pause = new Promise((resolve) => {
      release = resolve;
    });
    faults.terminalBarrier = { entered, pause };
    return { arrived, release };
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const who = identities[req.headers.authorization?.replace(/^Bearer /, '')];
    const parts = url.pathname.split('/').slice(2);
    function finish(status, data) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    }
    try {
      if (!who) return finish(401, {});
      let content = '';
      for await (const chunk of req) content += chunk;
      if (req.method === 'POST' && ['reconcile-start-ordered', 'reconcile-start', 'start'].includes(parts[2]))
        counters.starts++;
      if (faults.versionedStartGone && parts[2]?.startsWith('reconcile-start')) return finish(404, {});
      if (req.method === 'POST' && parts[2]?.startsWith('reconcile-attempt')) {
        counters.terminalWrites++;
        const barrier = faults.terminalBarrier;
        if (barrier) {
          faults.terminalBarrier = null;
          barrier.entered();
          await barrier.pause;
        }
      }
      if (faults.receiptOffline && parts[2] === 'reconcile-receipt') return finish(503, {});
      const [status, payload] = await pack.route(
        req.method,
        parts,
        url.searchParams,
        content && JSON.parse(content),
        who,
      );
      if (status === 200 && parts[2]?.startsWith('reconcile-start') && faults.startReply) {
        faults.startReply = false;
        res.destroy();
        return;
      }
      if (status === 200 && parts[2]?.startsWith('reconcile-attempt') && faults.terminalReply) {
        faults.terminalReply = false;
        res.destroy();
        return;
      }
      if (status === 200 && parts[2] === 'reconciliation-revoke' && faults.revokeReply) {
        faults.revokeReply = false;
        res.destroy();
        return;
      }
      finish(status, payload);
    } catch (e) {
      finish(e.status ?? 500, { error: e.message });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    outbox.close();
    pack.close();
    await rm(temp, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/dev/`;
  const send = async (method, endpoint, body, who = 'controller') => {
    const r = await fetch(base + endpoint, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
      headers: { Authorization: `Bearer ${who}`, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: r.status, body: await r.json() };
  };
  const client = createTerminalReconciliation({ enabled: true, orderedControl, send });
  const idle = () => send('PUT', 'worker', { waiting: [], currentByExecutor: { main: null, freellmapi: null } });
  async function queue(previous = null) {
    const t = previous
      ? await send('POST', `tasks/${previous.devId}/requeue`, {}, 'operator')
      : await send(
          'POST',
          'tasks',
          {
            title: 'fixture only',
            project: 'isolated-testing',
            status: 'queued',
            checklist: ['Verify checkout evidence'],
          },
          'operator',
        );
    assert.equal(t.status, previous ? 200 : 201);
    const { task } = t.body;
    const start = {
      devId: task.id,
      queueId: randomUUID(),
      generation: task.queueGeneration,
      attempt: 1,
      project: task.project,
      claimIdentity: randomUUID(),
      holder: 'ocworker',
      baseRev: task.rev,
      executorId: 'main',
      profileId: 'ordinary-fixture',
    };
    const published = await send('PUT', 'worker', {
      currentByExecutor: {
        main: {
          devId: task.id,
          queueId: start.queueId,
          queueGeneration: start.generation,
          project: start.project,
          trackerRev: start.baseRev,
          executorId: start.executorId,
          executionProfileId: start.profileId,
        },
        freellmapi: null,
      },
      waiting: [],
    });
    assert.equal(published.status, 200);
    return start;
  }
  async function complete(startReceipt) {
    const id = startReceipt.devId;
    assert.equal((await send('POST', `tasks/${id}/checks`, { done: [1] }, 'operator')).status, 200);
    const reported = await send('POST', `tasks/${id}/notes`, { text: 'synthetic accepted report', kind: 'report' });
    assert.equal(reported.status, 201);
    const reportId = reported.body.notes.find((n) => n.kind === 'report').id;
    const fence = await client.readFence(startReceipt);
    const intent = terminalIntent(startReceipt, fence);
    authority.set(intent.completionId, {
      ...intent,
      reportId,
      proof: { kind: 'accepted', safeTerminal: true, noCompetingClaim: true, deliverySatisfied: true, reportId },
    });
    assert.equal((await idle()).status, 200);
    return intent;
  }
  return {
    send,
    client,
    queue,
    complete,
    counters,
    faults,
    pauseTerminal,
    expireAuthority() {
      const fixtureDb = new DatabaseSync(path.join(packPath, 'dev.db'));
      try {
        fixtureDb.prepare('update worker_reconcile_control set expires_at=1').run();
      } finally {
        fixtureDb.close();
      }
    },
    get outbox() {
      return outbox;
    },
    downgrade() {
      pack.close();
      pack = openDev(packPath, { ...options, authorizeReconciliationControl: undefined });
    },
    restart() {
      pack.close();
      outbox.close();
      pack = openDev(packPath, options);
      outbox = openTerminalReconciliationOutbox(dbPath);
    },
  };
}

test('disabled server and legacy principals never start through the new adapter', async (t) => {
  const old = await fixture(t, { enabled: false });
  const start = await old.queue();
  assert.equal(createTerminalReconciliation({ send: old.send }), null);
  assert.equal(await old.client.negotiate(), 'unsupported');
  assert.equal((await old.client.startExact(start, 'feat/exact')).state, 'disabled');
  assert.equal(old.counters.starts, 0);
  const f = await fixture(t);
  for (const actor of ['operator', 'runner']) {
    assert.equal((await f.send('GET', 'worker/reconciliation-capability', null, actor)).status, 403);
    assert.equal((await f.send('POST', 'tasks/1/reconcile-attempt', { by: 'ocworker' }, actor)).status, 403);
  }
  assert.equal(await f.client.negotiate(), 'v1');
});

test('ordinary exact claim and terminal receipt survive two lost replies and process-store restart', async (t) => {
  const f = await fixture(t);
  const start = await f.queue();
  f.faults.startReply = true;
  const { receipt: s, state } = await f.client.startExact(start, 'feat/exact');
  assert.equal(state, 'started');
  assert.equal(f.counters.starts, 1, 'read-back is not a second start');
  const intent = await f.complete(s);
  f.outbox.enqueue(intent);
  f.faults.terminalReply = true;
  f.faults.receiptOffline = true;
  assert.equal((await f.client.deliver(intent)).state, 'unknown');
  assert.deepEqual(f.outbox.pending(), [intent]);
  f.restart();
  f.faults.receiptOffline = false;
  const final = await f.client.deliver(f.outbox.pending()[0]);
  assert.equal(final.state, 'committed');
  assert.equal(final.receipt.status, 'review');
  f.outbox.settle(intent, final.receipt);
  assert.deepEqual(f.outbox.pending(), []);
  assert.equal(f.counters.terminalWrites, 1);
  assert.equal(f.counters.starts, 1);
  const card = (await f.send('GET', `tasks/${start.devId}`)).body;
  assert.equal(card.notes.filter((n) => n.text === 'doing → review').length, 1);
  assert.equal(
    (await f.client.deliver({ ...intent, fence: 'd'.repeat(64) })).state,
    'conflict',
    'read-back must match the exact sealed intent, not just completion UUID',
  );
  assert.throws(() => f.outbox.enqueue({ ...intent, fence: 'd'.repeat(64) }), /Already sealed/);
});

test('same-revision manual checklist edit vetoes a previously sealed HTTP intent', async (t) => {
  const f = await fixture(t);
  const start = await f.queue();
  const { receipt } = await f.client.startExact(start, 'feat/exact');
  const intent = await f.complete(receipt);
  f.outbox.enqueue(intent);
  assert.equal((await f.send('POST', `tasks/${start.devId}/checks`, { undone: [1] }, 'operator')).status, 200);
  const current = (await f.send('GET', `tasks/${start.devId}`)).body;
  assert.equal(current.task.rev, intent.baseRev);
  assert.equal((await f.client.deliver(intent)).state, 'conflict');
  const final = (await f.send('GET', `tasks/${start.devId}`)).body;
  assert.equal(final.task.status, 'doing');
  assert.equal(final.task.checklist[0].done, false);
  assert.deepEqual(f.outbox.pending(), [intent], 'do not silently re-fence or overwrite operator state');
  f.outbox.hold(intent, 'conflict');
  f.restart();
  assert.deepEqual(f.outbox.pending(), [], 'definitive conflict is not retried on restart');
});

test('disappearing route or mismatched live lane cannot start a generic attempt', async (t) => {
  const f = await fixture(t);
  const a = await f.queue();
  f.faults.versionedStartGone = true;
  assert.equal((await f.client.startExact(a, 'feat/exact')).state, 'rejected');
  assert.equal(f.counters.starts, 1, 'never fall back to generic start');
  f.faults.versionedStartGone = false;
  assert.equal((await f.client.startExact({ ...a, executorId: 'freellmapi' }, 'feat/exact')).state, 'conflict');
  assert.equal((await f.send('GET', `tasks/${a.devId}`)).body.task.status, 'queued');
});

test('same holder on a newer generation defeats old proof even with a matching display name', async (t) => {
  const f = await fixture(t);
  const a = await f.queue();
  const first = await f.client.startExact(a, 'feat/exact');
  const stale = await f.complete(first.receipt);
  const b = await f.queue(a);
  assert.equal(b.devId, a.devId);
  assert.notEqual(b.generation, a.generation);
  const current = await f.client.startExact(b, 'feat/new');
  assert.equal(current.state, 'started');
  assert.equal((await f.client.deliver(stale)).state, 'held', 'old exact start receipt no longer exists');
  const card = (await f.send('GET', `tasks/${a.devId}`)).body.task;
  assert.equal(card.status, 'doing');
  assert.equal(card.rev, current.receipt.committedRev);
  assert.equal(card.branch, 'feat/new');
});

test('ordered capability prevents downgrade and requires explicit separate current control scope', async (t) => {
  const f = await fixture(t, { orderedControl: true });
  assert.equal(await f.client.negotiate(), 'v2');
  const v1 = createTerminalReconciliation({ enabled: true, send: f.send });
  assert.equal(await v1.negotiate(), 'unsupported');
  const expected = await f.queue();
  assert.equal((await v1.startExact(expected, 'feat/exact')).state, 'disabled');
  assert.equal(f.counters.starts, 0);
  assert.equal((await f.send('POST', `tasks/${expected.devId}/reconciliation-revoke`, {}, 'runner')).status, 403);
  const old = await fixture(t);
  const v2 = createTerminalReconciliation({ enabled: true, orderedControl: true, send: old.send });
  assert.equal(await v2.negotiate(), 'unsupported');
  assert.equal((await old.send('POST', 'tasks/1/reconciliation-arm', {})).status, 404);
});

test('revocation beats a sealed, armed and in-flight terminal POST even if revoke reply is lost', async (t) => {
  const f = await fixture(t, { orderedControl: true });
  const a = await f.queue();
  const { receipt } = await f.client.startExact(a, 'feat/exact');
  const intent = await f.complete(receipt);
  const barrier = f.pauseTerminal();
  const sending = f.client.deliver(intent);
  await barrier.arrived;
  try {
    f.faults.revokeReply = true;
    assert.equal((await f.client.revoke(receipt)).state, 'revoked');
  } finally {
    barrier.release();
  }
  assert.equal((await sending).state, 'conflict');
  f.restart();
  assert.equal((await f.client.deliver(intent)).state, 'held');
  assert.equal((await f.client.deliver({ ...intent, completionId: randomUUID() })).state, 'held');
  assert.equal(f.counters.terminalWrites, 1, 'no second POST after durable revocation');
  const task = (await f.send('GET', `tasks/${a.devId}`)).body;
  assert.equal(task.task.status, 'doing');
  assert.equal(task.notes.filter((n) => n.text === 'doing → review').length, 0);
});

test('first commit wins ordered arbitration and later stop preserves exact historical readback', async (t) => {
  const f = await fixture(t, { orderedControl: true });
  const a = await f.queue();
  const { receipt } = await f.client.startExact(a, 'feat/exact');
  const intent = await f.complete(receipt);
  f.faults.terminalReply = true;
  const done = await f.client.deliver(intent);
  assert.equal(done.state, 'committed');
  assert.equal((await f.client.revoke(receipt)).state, 'committed');
  assert.deepEqual(await f.client.deliver(intent), done);
  const card = (await f.send('GET', `tasks/${a.devId}`)).body;
  assert.equal(card.notes.filter((n) => n.text === 'doing → review').length, 1);
  assert.equal(f.counters.terminalWrites, 1);
});

test('revocation before arm persists a tombstone; expiry never re-arms a sealed request', async (t) => {
  const f = await fixture(t, { orderedControl: true });
  const a = await f.queue();
  const first = await f.client.startExact(a, 'feat/first');
  assert.equal((await f.client.revoke(first.receipt)).state, 'revoked');
  const stale = await f.complete(first.receipt);
  assert.equal((await f.client.deliver(stale)).state, 'held');
  const b = await f.queue(a);
  const second = await f.client.startExact(b, 'feat/second');
  const intent = await f.complete(second.receipt);
  const barrier = f.pauseTerminal();
  const sending = f.client.deliver(intent);
  await barrier.arrived;
  try {
    f.expireAuthority();
  } finally {
    barrier.release();
  }
  assert.equal((await sending).state, 'conflict');
  assert.equal((await f.client.deliver(intent)).state, 'held');
  assert.equal(f.counters.terminalWrites, 1);
});

test('operator edit and newer claim win over old armed send; old revoke never touches new holder', async (t) => {
  const f = await fixture(t, { orderedControl: true });
  const a = await f.queue();
  const first = await f.client.startExact(a, 'feat/first');
  const original = await f.complete(first.receipt);
  const barrier = f.pauseTerminal();
  const sending = f.client.deliver(original);
  await barrier.arrived;
  try {
    assert.equal((await f.send('POST', `tasks/${a.devId}/checks`, { undone: [1] }, 'operator')).status, 200);
  } finally {
    barrier.release();
  }
  assert.equal((await sending).state, 'conflict');
  const current = (await f.send('GET', `tasks/${a.devId}`)).body;
  assert.equal(current.task.rev, original.baseRev);
  assert.equal(current.task.checklist[0].done, false);
  const b = await f.queue(a);
  const second = await f.client.startExact(b, 'feat/second');
  assert.equal(second.state, 'started');
  assert.equal((await f.client.revoke(first.receipt)).state, 'revoked');
  assert.equal((await f.client.deliver(original)).state, 'held');
  const newer = (await f.send('GET', `tasks/${a.devId}`)).body;
  assert.equal(newer.task.status, 'doing');
  assert.equal(newer.task.branch, 'feat/second');
  assert.equal(newer.task.rev, second.receipt.committedRev);
});

test('downgrade after arm rejects both the in-flight v2 URL and a direct v1 submission', async (t) => {
  const f = await fixture(t, { orderedControl: true });
  const a = await f.queue();
  const first = await f.client.startExact(a, 'feat/exact');
  const intent = await f.complete(first.receipt);
  const barrier = f.pauseTerminal();
  const sending = f.client.deliver(intent);
  await barrier.arrived;
  try {
    f.downgrade();
  } finally {
    barrier.release();
  }
  assert.equal((await sending).state, 'held');
  const { devId, ...body } = intent;
  assert.equal((await f.send('POST', `tasks/${devId}/reconcile-attempt`, body)).status, 409);
  assert.equal((await f.send('GET', `tasks/${devId}`)).body.task.status, 'doing');
  // A fresh v1 claim in the same store still has the legacy behavior.
  const b = await f.queue();
  const fallback = createTerminalReconciliation({ enabled: true, send: f.send });
  assert.equal((await fallback.startExact(b, 'feat/legacy')).state, 'started');
});
