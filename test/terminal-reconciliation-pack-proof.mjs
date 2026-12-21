// Point OCW_PACK_DEV_MODULE at an exact disposable Pack checkout.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createTerminalReconciliation } from '../terminal-reconciliation.mjs';
import { fixture } from './reconciliation-pack-http-fixture.mjs';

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
