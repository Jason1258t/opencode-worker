// Opt-in independent acceptance for dev task #1178. Not a baseline CI test:
// it intentionally fails on the original code until the worker implements it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { SessionChannel } from '../../../session.mjs';

// Exercise the exact production closure with only its surrounding IO replaced.
// This does not start a privileged broker or a real tracker, and neither the
// fixture nor its objective names should be editable by the task admission.
const source = await readFile(new URL('../../../supervised-runtime.mjs', import.meta.url), 'utf8');
const start = source.indexOf('  async function settle(task, stopped = null) {');
const end = source.indexOf('\n  async function withdraw(task)', start);
assert.ok(start > 0 && end > start);
const settleSource = source.slice(start, end);

function fixture({ outcome = 'completed', failUpdate = false, physical = 'released' } = {}) {
  const id = 'scope-fixture',
    queueId = 'queue-fixture';
  let row = { id: queueId, devId: 1178, status: 'running', attempts: [{ number: 1, supervisedId: id, startedAt: 1 }] };
  let sequence = [],
    received = new Map(),
    posts = 0,
    loseAck = false;
  const store = {
    get() {
      return row;
    },
    list() {
      return [row];
    },
    update(key, patch) {
      assert.equal(key, queueId);
      if (failUpdate) throw Error('fixture disk failed');
      row = { ...row, ...patch };
      sequence.push('durable');
    },
  };
  const tracker = {
    async request(method, path, body) {
      assert.equal(method, 'POST');
      assert.equal(path, 'worker/session');
      posts++;
      received.set(`${body.queueId}#${body.number}`, body);
      if (loseAck) {
        loseAck = false;
        throw Error('ACK lost after acceptance');
      }
    },
  };
  const newChannel = () => new SessionChannel({ tracker, store, readLog: () => '', tickMs: 100000 });
  const channel = newChannel();
  const actualFinished = channel.finished.bind(channel);
  channel.finished = (key, number) => {
    assert.equal(row.status, outcome);
    assert.equal(row.attempts.at(-1).outcome, outcome);
    sequence.push('finished');
    actualFinished(key, number);
  };
  const receipt = { status: outcome === 'completed' ? 'review' : 'todo' };
  const settled = runInNewContext(`(${settleSource.trim()})`, {
    worker: { store, sessions: channel },
    id,
    controller: { committedReceipt: () => (outcome === 'cancelled' ? null : receipt) },
    api: { inspect: async () => ({ physical: { state: physical } }) },
    permit: () => false,
    matches: (value) => value.id === queueId,
    deny: () => {
      throw Error('unexpected rejection');
    },
    Date,
  });
  return {
    settle: () => settled({ id: queueId }, outcome === 'cancelled' ? receipt : null),
    channel,
    newChannel,
    get row() {
      return row;
    },
    get sequence() {
      return sequence;
    },
    get received() {
      return received;
    },
    get posts() {
      return posts;
    },
    loseNextAck: () => {
      loseAck = true;
    },
  };
}

for (const outcome of ['completed', 'failed', 'cancelled']) {
  test(`supervised session publishes ${outcome} after durable terminal update`, async () => {
    const f = fixture({ outcome });
    await f.settle();
    assert.deepEqual(f.sequence, ['durable', 'finished']);
    await f.channel.flushFinals();
    assert.equal(f.row.attempts[0].transcript, 'done');
    assert.equal(f.received.size, 1);
    assert.equal(f.received.values().next().value.outcome, outcome);
    await f.channel.flushFinals();
    assert.equal(f.posts, 1);
  });
}

test('supervised session does not publish before release or failed durable update', async () => {
  const held = fixture({ physical: 'drained-held' });
  await held.settle();
  assert.deepEqual(held.sequence, []);
  assert.equal(held.row.status, 'running');
  const broken = fixture({ failUpdate: true });
  await assert.rejects(broken.settle(), /fixture disk failed/);
  assert.deepEqual(broken.sequence, []);
  assert.equal(broken.row.status, 'running');
});

test('lost session ACK and restart converge on one canonical session key', async () => {
  const f = fixture();
  await f.settle();
  f.loseNextAck();
  await assert.rejects(f.channel.flushFinals(), /ACK lost/);
  assert.equal(f.received.size, 1);
  assert.equal(f.row.attempts[0].transcript, undefined);
  // Use the real startup scan but no network or interval activity.
  const restarted = f.newChannel();
  restarted.loop = async () => {};
  restarted.start();
  await restarted.stop();
  await restarted.flushFinals();
  assert.equal(f.row.attempts[0].transcript, 'done');
  assert.equal(f.received.size, 1);
  assert.equal(f.posts, 2);
  await restarted.flushFinals();
  assert.equal(f.posts, 2);
});
