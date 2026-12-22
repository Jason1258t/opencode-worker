import test from 'node:test';
import assert from 'node:assert/strict';
import { statisticsConnection, frameLimit, statisticsProtocol } from '../statistics-channel.mjs';
import { DirectChannel } from '../direct-channel.mjs';

test('Окно статистики: один кадр, нет накопления до ACK, повторное измерение после ACK', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const socket = { protocol: 'ocw', send: (body) => sent.push(JSON.parse(body)), close() {} };
  let closed = 0;
  statisticsConnection(
    socket,
    { workerId: 'main', workerEpoch: 42 },
    () => ({ stats: [] }),
    () => closed++,
  );
  const emit = (msg) => socket.onmessage({ data: JSON.stringify(msg) });
  emit({ type: 'hello', payload: { statisticsProtocol } });
  t.mock.timers.tick(7999);
  assert.equal(sent.length, 1);
  emit({ type: 'ack', seq: 1 });
  t.mock.timers.tick(60000);
  assert.deepEqual(
    sent.map((x) => x.seq),
    [1, 2],
  );
  assert.equal(sent[0].streamId, sent[1].streamId);
  t.mock.timers.tick(8000);
  assert.equal(closed, 1);
  emit({ type: 'ack', seq: 2 });
  t.mock.timers.tick(60000);
  assert.equal(sent.length, 2);
});
test('Чужая версия, переполнение, давление сокета и чужой ACK закрывают только статистику', () => {
  for (const mode of ['version', 'size', 'pressure', 'ack']) {
    let sent = 0,
      closed = 0;
    const socket = {
      protocol: 'ocw',
      bufferedAmount: mode === 'pressure' ? 1 : 0,
      send() {
        sent++;
      },
      close() {},
    };
    statisticsConnection(
      socket,
      { workerId: 'main', workerEpoch: 42 },
      () => (mode === 'size' ? 'я'.repeat(frameLimit / 2) : {}),
      () => closed++,
    );
    socket.onmessage({
      data: JSON.stringify({
        type: 'hello',
        payload: { statisticsProtocol: mode === 'version' ? 'statistics-v2' : statisticsProtocol },
      }),
    });
    if (mode === 'ack') socket.onmessage({ data: JSON.stringify({ type: 'ack', seq: 2 }) });
    assert.equal(sent, mode === 'ack' ? 1 : 0);
    assert.equal(closed, 1);
  }
});
test('Смена версии при восстановлении исключает повтор компактного снимка старому API', async (t) => {
  let socket;
  const original = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  globalThis.WebSocket = class {
    constructor() {
      socket = this;
      this.protocol = 'ocw';
    }
    send(body) {
      this.last = JSON.parse(body);
    }
    close() {}
  };
  const c = new DirectChannel({ url: 'wss://localhost/ocw/events', token: 'fixture' });
  c.worker = { store: { file: 'unused' }, publishSnapshot: async () => {} };
  c.control = { workerEpoch: 1, version: () => 2 };
  const abort = new AbortController();
  const open = (payload) => {
    const stream = c.stream('', () => {}, abort.signal);
    socket.onmessage({ data: JSON.stringify({ type: 'hello', payload }) });
    return stream;
  };
  const first = open({ statisticsProtocol });
  const pending = c.publish({ stateVersion: 2, statisticsProtocol });
  const cursor = { workerId: 'main', workerEpoch: 1, streamId: socket.last.streamId, seq: 0 };
  socket.onclose();
  await assert.rejects(pending);
  await first;
  const second = open({ statisticsProtocol: 'future', cursor });
  assert.equal(c.statisticsProtocol, undefined);
  assert.equal(socket.last, undefined);
  await assert.rejects(c.publish({ stateVersion: 2, statisticsProtocol }));
  const full = c.publish({ stateVersion: 2, stats: [1] });
  assert.deepEqual(socket.last.payload.stats, [1]);
  assert.notEqual(socket.last.streamId, cursor.streamId);
  socket.onmessage({ data: JSON.stringify({ type: 'ack', seq: 1 }) });
  await full;
  abort.abort();
  await second;
});
