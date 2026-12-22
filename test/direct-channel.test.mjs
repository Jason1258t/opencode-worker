import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { createControl, parseRequest } from '../worker-control.mjs';
import { configuredChannel, DirectChannel } from '../direct-channel.mjs';

test('Подтверждения и версии переживают перезапуск, повтор команды не меняет состояние', () => {
  const store = new Store(':memory:'),
    worker = { store, model: { waiting: true }, publishSnapshot: async () => {} };
  const control = createControl(worker, 'main');
  const ts = Date.now(),
    fields = [null, 'id', 'main', '', '', '', 1, ts, ts + 10000, 'operator'];
  const result = control.invoke('PauseExecutor', fields);
  assert.equal(result[1], 3);
  assert.equal(result[4], 2);
  assert.equal(store.paused(), true);
  const restart = createControl(worker, 'main');
  assert.ok(restart.workerEpoch > control.workerEpoch);
  assert.deepEqual(restart.invoke('PauseExecutor', fields), result);
  assert.equal(restart.invoke('GetCommandResult', fields)[2], result[3]);
  assert.equal(restart.invoke('ResumeExecutor', fields)[5], 'command_conflict');
  fields[1] = 'second';
  assert.equal(restart.invoke('ResumeExecutor', fields)[5], 'stale_version');
  fields[6] = 2;
  const resumed = JSON.parse(restart.invoke('ResumeExecutor', fields)[3]);
  assert.equal(resumed.manualPaused, false);
  assert.equal(resumed.paused, true);
  store.pause(true);
  assert.equal(restart.version(), 4);
  assert.throws(() => restart.invoke('PauseExecutor', [null, 'x', 'other']));
  fields[1] = 'third';
  fields[8] = ts;
  assert.equal(restart.invoke('ResumeExecutor', fields)[5], 'expired');
  store.db.close();
});
test('Прямой маршрут не включается частично, некорректный кадр отвергается', () => {
  assert.equal(configuredChannel({}), null);
  assert.throws(() => configuredChannel({ OCW_CONTROL_PORT: '1' }));
  assert.throws(() => new DirectChannel({ url: 'ws://example.org', token: 'abc' }));
  assert.throws(() => parseRequest(Buffer.from([0, 0, 0, 0, 2, 10, 8])));
});
test('WSS ждёт ack конкретного снимка и отклоняет незавершённое при обрыве', async (t) => {
  let socket;
  t.mock.property(
    globalThis,
    'WebSocket',
    class {
      constructor(url, protocols) {
        socket = this;
        assert.deepEqual(protocols, ['ocw', 'secret']);
        this.protocol = 'ocw';
        this.bufferedAmount = 0;
      }
      send(data) {
        this.last = JSON.parse(data);
      }
      close() {}
    },
  );
  const channel = new DirectChannel({ url: 'wss://example.org', token: 'secret' });
  channel.worker = { publishSnapshot: async () => {} };
  channel.control = { version: () => 2, workerEpoch: 123 };
  const abort = new AbortController(),
    events = [];
  const done = channel.stream('', (...args) => events.push(args), abort.signal);
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({ type: 'hello', payload: { cursor: null } }) });
  const pending = channel.publish({ stateVersion: 2 });
  assert.equal(socket.last.type, 'snapshot');
  assert.equal(socket.last.payload.workerEpoch, 123);
  assert.equal(socket.last.seq, 1);
  socket.onmessage({ data: JSON.stringify({ type: 'ack', seq: 1 }) });
  await pending;
  socket.onmessage({ data: JSON.stringify({ type: 'watch', payload: { devId: 1 } }) });
  assert.deepEqual(events, [
    ['hello', { cursor: null }],
    ['watch', { devId: 1 }],
  ]);
  const request = channel.request('POST', 'worker/session', {});
  assert.equal(socket.last.type, 'event');
  const sent = socket.last;
  socket.onclose();
  await done;
  const next = channel.stream('', () => {}, abort.signal);
  socket.onopen();
  const cursor = { workerId: 'main', workerEpoch: 123, streamId: sent.streamId, seq: 1 };
  socket.onmessage({ data: JSON.stringify({ type: 'hello', payload: { cursor } }) });
  assert.deepEqual(socket.last, sent);
  const another = channel.request('POST', 'worker/session', { events: [] });
  assert.equal(socket.last.seq, 3);
  socket.onmessage({ data: JSON.stringify({ type: 'ack', seq: 3 }) });
  await Promise.all([request, another]);
  const final = channel.request('POST', 'worker/session', {});
  abort.abort();
  await next;
  await assert.rejects(final);
  await done;
  await assert.rejects(channel.publish({ stateVersion: 2 }));
});

test('Эпоха отделяет повтор команды от нового запуска с той же версией', (t) => {
  const store = new Store(':memory:'),
    worker = { store, model: {}, publishSnapshot: async () => {} };
  t.after(() => store.close());
  const first = createControl(worker, 'main'),
    ts = Date.now();
  const command = (epoch, id = 'cmd', version = 1) => [
    null,
    id,
    'main',
    '',
    '',
    '',
    version,
    ts,
    ts + 10000,
    'operator',
    '',
    Buffer.from(JSON.stringify({ expectedWorkerEpoch: epoch })),
  ];
  const prior = command(first.workerEpoch);
  const result = first.invoke('PauseExecutor', prior);
  assert.equal(JSON.parse(result[3]).workerEpoch, first.workerEpoch);
  assert.deepEqual(first.invoke('PauseExecutor', prior), result);
  const second = createControl(worker, 'main');
  assert.equal(second.version(), 2);
  assert.equal(first.invoke('ResumeExecutor', command(first.workerEpoch, 'late', 2))[5], 'stale_epoch');
  assert.equal(second.invoke('PauseExecutor', prior)[5], 'stale_epoch');
  assert.equal(second.invoke('GetCommandResult', prior)[2], result[3]);
  assert.equal(second.invoke('PauseExecutor', command(second.workerEpoch))[5], 'command_conflict');
  for (const epoch of [first.workerEpoch, null, 0, -1, 1.5, String(second.workerEpoch), Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(second.invoke('ResumeExecutor', command(epoch, 'next', 2))[5], 'stale_epoch');
  }
  const bad = command(second.workerEpoch, 'next', 2);
  bad[11] = Buffer.from('{');
  assert.equal(second.invoke('ResumeExecutor', bad)[5], 'invalid_payload');
  assert.equal(second.invoke('WorkerEpochV1', command(second.workerEpoch, 'next', 2))[5], 'invalid_target');
  assert.equal(store.paused(), true);
  assert.equal(second.version(), 2);
  const current = second.invoke('ResumeExecutor', command(second.workerEpoch, 'next', 2));
  assert.equal(JSON.parse(current[3]).workerEpoch, second.workerEpoch);
  assert.equal(store.paused(), false);
});
