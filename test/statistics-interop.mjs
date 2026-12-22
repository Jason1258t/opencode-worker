import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from '../worker.mjs';
import { DirectChannel } from '../direct-channel.mjs';
import { statisticsProtocol } from '../statistics-channel.mjs';
import { createControl } from '../worker-control.mjs';

test(
  'Два WSS: удержание ACK статистики не останавливает управление и восстановление',
  { timeout: 20000 },
  async (t) => {
    const { encodeFrame, createFrameDecoder } = await import(process.env.OCW_API_DIR + '/lib/ws-frame.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'ocw-statistics-'));
    const worker = new Worker(
      { stateDir: dir, projects: {}, agentName: 'fixture', maxAttempts: 1, pollMs: 25, snapshotHeartbeatMs: 0 },
      {},
    );
    worker.providerReady = async () => false;
    worker.environment = () => ({});
    const { store } = worker;
    store.db.exec(
      "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<12000) INSERT INTO model_stats(model,outcome,recorded_at) SELECT 'synthetic-'||i,'completed',1 FROM n",
    );
    const server = createServer({ key: readFileSync(process.env.TEST_KEY), cert: readFileSync(process.env.TEST_CERT) });
    const sockets = new Set(),
      control = [],
      stats = [];
    const first = Promise.withResolvers(),
      restored = Promise.withResolvers();
    const abort = new AbortController();
    t.after(() => {
      abort.abort();
      for (const s of sockets) s.destroy();
      server.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    server.on('upgrade', (req, socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      const secondary = req.url === '/ocw/statistics';
      assert.equal(req.headers['sec-websocket-protocol'].replaceAll(' ', ''), 'ocw,fixture');
      const accept = createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Accept: ' + accept,
          'Sec-WebSocket-Protocol: ocw',
          '',
          '',
        ].join('\r\n'),
      );
      const send = (msg) => socket.write(encodeFrame(JSON.stringify(msg)));
      const decoder = createFrameDecoder();
      socket.on('data', (data) => {
        for (const frame of decoder.feed(data)) {
          if (!frame.isText) continue;
          const msg = JSON.parse(frame.payload);
          if (secondary) {
            assert.equal(msg.type, 'statistics');
            assert.ok(frame.payload.length > 1024 * 1024);
            stats.push(msg);
            if (stats.length === 1) {
              first.resolve(socket);
              continue;
            }
            restored.resolve();
          } else control.push(msg);
          send({ type: 'ack', seq: msg.seq });
        }
      });
      send({ type: 'hello', payload: { statisticsProtocol } });
    });
    await new Promise((resolve) => server.listen(0, 'localhost', resolve));
    const c = new DirectChannel({ url: 'wss://localhost:' + server.address().port + '/ocw/events', token: 'fixture' });
    c.worker = worker;
    worker.directChannel = c;
    const full = await worker.snapshot();
    assert.equal(full.stats.length, 12000);
    store.modelStats = worker.passiveStatsSnapshot = () => {
      throw Error('Агрегация попала в основной поток');
    };
    c.control = createControl(c.worker, 'main');
    const stream = c.stream('', () => {}, abort.signal);
    const blocked = await first.promise;
    assert.equal(stats[0].payload.stats.length, 12000);
    assert.equal(stats[0].workerEpoch, c.control.workerEpoch);
    const start = performance.now();
    for (let i = 0; i < 32; i++) await c.request('POST', 'worker/session', { devId: 1, events: [i] });
    worker.snapshotFingerprint = null;
    assert.equal(await c.worker.publishSnapshot(), true);
    const elapsed = performance.now() - start;
    t.diagnostic('32 события и снимок при удержании ACK статистики: ' + elapsed.toFixed(1) + ' мс');
    assert.ok(elapsed < 2000);
    assert.equal(control.length, 34);
    assert.equal(control[0].payload.statisticsProtocol, statisticsProtocol);
    for (const field of ['stats', 'passiveStats', 'qualityCases'])
      assert.equal(Object.hasOwn(control[0].payload, field), false);
    assert.equal(stats.length, 1);
    assert.equal(c.bytes, 0);
    store.recordModelStats({ model: 'new', outcome: 'completed' });
    blocked.destroy();
    await restored.promise;
    assert.equal(stats[1].payload.stats.length, 12001);
    assert.equal(stats[1].seq, 1);
    assert.notEqual(stats[0].streamId, stats[1].streamId);
    assert.equal(c.seq, 34);
    abort.abort();
    await stream;
  },
);
