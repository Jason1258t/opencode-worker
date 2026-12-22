import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { readFileSync as file } from 'node:fs';
import { Store } from '../store.mjs';
import { createControl, controlServer } from '../worker-control.mjs';
import { DirectChannel } from '../direct-channel.mjs';

// Изолированная локальная проверка с реальными модулями OCW API и временными сертификатами.
test('OCW API — mTLS, командная квитанция и WSS с подтверждениями', { timeout: 15000 }, async (t) => {
  const { OCW_API_DIR: dir, NODE_EXTRA_CA_CERTS: ca, TEST_CERT: cert, TEST_KEY: key } = process.env;
  const { createGrpcClient } = await import(dir + '/lib/grpc-client.mjs');
  const { createWsServer } = await import(dir + '/lib/ws-server.mjs');
  const store = new Store(':memory:'),
    worker = { config: { strictDirectPanel: true }, store, model: {}, publishSnapshot: async () => {} };
  t.after(() => store.db.close());
  const tls = { cert: file(cert), ca: file(ca), key: file(key) };
  const control = createControl(worker, 'main');
  const server = controlServer(control, tls);
  await new Promise((r) => server.listen(0, 'localhost', r));
  t.after(() => server.stop());
  const endpoint = { host: 'localhost', port: server.address().port, caCert: ca, timeoutMs: 2000 };
  await assert.rejects(createGrpcClient(endpoint).getState());
  const client = createGrpcClient({ ...endpoint, clientCert: cert, clientKey: key });
  const state = await client.getState();
  assert.equal(state.workerEpoch, control.workerEpoch);
  assert.ok((await client.getCapabilities()).methods.includes('WorkerEpochV1'));
  const request = {
    payload: JSON.stringify({ expectedWorkerEpoch: state.workerEpoch }),
    commandId: 'a',
    workerId: 'main',
    expectedStateVersion: 1,
    actor: 'admin',
    expiresAt: Date.now() + 10000,
  };
  for (const payload of ['', '{}']) {
    assert.equal((await client.pauseExecutor({ ...request, payload })).error, 'missing_epoch');
    assert.equal((await client.resumeExecutor({ ...request, payload })).error, 'missing_epoch');
  }
  const stale = await client.pauseExecutor({
    ...request,
    payload: JSON.stringify({ expectedWorkerEpoch: state.workerEpoch - 1 }),
  });
  assert.equal(stale.error, 'stale_epoch');
  assert.equal(control.version(), 1);
  const response = await client.pauseExecutor(request);
  assert.equal(JSON.parse(response.result).workerEpoch, state.workerEpoch);
  assert.equal(response.state, 'APPLIED');
  assert.equal(JSON.parse(response.result).manualPaused, true);
  assert.equal((await client.getCommandResult(request)).stateVersion, 2);
  const { openEvents } = await import(dir + '/lib/event-store.mjs');
  const receipts = openEvents(store.db);
  let transport;
  const web = createServer(tls),
    events = [];
  const ws = createWsServer({
    server: web,
    config: { workerKey: 'test', maxMessageSize: 8 * 1024 * 1024 },
    emitEvent: (event) => {
      const seq = receipts.apply(event, () => {
        events.push(event);
      });
      if (seq === 3) transport.destroy();
      return seq;
    },
    onConnect: (socket, send) => {
      transport = socket;
      send('hello', { watch: [1], cursor: receipts.cursor() });
    },
  });
  await new Promise((r) => web.listen(0, 'localhost', r));
  t.after(() => {
    ws.close();
    web.close();
  });
  const channel = new DirectChannel({ url: 'wss://localhost:' + web.address().port + '/ocw/events', token: 'test' });
  const started = Promise.withResolvers(),
    subscribed = [];
  channel.worker = { publishSnapshot: async () => started.resolve() };
  channel.control = control;
  const abort = new AbortController();
  t.after(() => abort.abort());
  const done = channel.stream('', (...args) => subscribed.push(args), abort.signal);
  await Promise.race([started.promise, done]);
  await channel.publish({ stateVersion: 2, manualPaused: true });
  await channel.request('POST', 'worker/session', { devId: 1, log: 'a'.repeat(300000) });
  assert.deepEqual(subscribed, [['hello', { watch: [1], cursor: null }]]);
  assert.deepEqual(
    events.map((x) => x.type),
    ['snapshot', 'event'],
  );
  const lost = channel.request('POST', 'worker/session', { devId: 1, events: [] });
  await done;
  assert.equal(receipts.cursor().seq, 3);
  const restored = channel.stream('', () => {}, abort.signal);
  await lost;
  await channel.publish({ stateVersion: 2, manualPaused: true });
  assert.deepEqual(
    events.map((x) => x.seq),
    [1, 2, 3, 4],
  );
  assert.equal(new Set(events.map((x) => x.streamId)).size, 1);
  abort.abort();
  await restored;
});
