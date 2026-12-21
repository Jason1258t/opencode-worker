import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createTfcPlansTracker } from '../tracker-tfc-plans.mjs';
import { trackerTransport, validateTrackerPrivateRoute } from '../tracker-private-route.mjs';

const origin = 'https://pack.example.test';
const route = { origin, ipv4: '100.64.5.9', port: 28788 };

test('private tracker uses pinned address for JSON and SSE, checks original TLS identity and never redirects', async (t) => {
  const calls = [];
  let status = 200;
  t.mock.method(https, 'request', (opts, callback) => {
    calls.push(opts);
    const req = new EventEmitter();
    req.end = () => {
      const res = Readable.from([Buffer.from(opts.headers.Accept ? 'data: {"ok":true}\n\n' : '{"ok":true}')]);
      res.statusCode = status;
      res.headers = { location: 'https://outside.example/' };
      callback(res);
    };
    return req;
  });
  const tracker = createTfcPlansTracker({ url: origin, token: 'fixture-only', privateRoute: route });
  assert.deepEqual(await tracker.request('POST', 'tasks/1/start', { fixture: true }), { ok: true });
  const seen = [];
  await tracker.stream('events', (...args) => seen.push(args));
  assert.deepEqual(seen, [['message', { ok: true }]]);
  status = 302;
  await assert.rejects(tracker.request('POST', 'tasks/1/start'), /TRACKER_REDIRECT/);
  assert.equal(calls.length, 3);
  assert.ok(
    calls.every(
      (o) =>
        o.hostname === route.ipv4 &&
        o.port === route.port &&
        o.servername === 'pack.example.test' &&
        o.headers.Host === 'pack.example.test' &&
        o.rejectUnauthorized === true &&
        o.agent === false,
    ),
  );
  assert.ok(calls[0].signal instanceof AbortSignal);
});

test('rejects invalid addresses, ports, origins and redirected authorities without dialing', () => {
  for (const ipv4 of ['127.0.0.1', '100.128.0.1', '100.63.0.1', '100.64.example', '::1']) {
    assert.throws(() => validateTrackerPrivateRoute({ ...route, ipv4 }));
  }
  assert.throws(() => validateTrackerPrivateRoute({ ...route, port: 65536 }));
  assert.throws(() => trackerTransport('https://outside.example', route));
  const send = trackerTransport(origin, route);
  assert.throws(() => send('https://outside.example/dev/tasks', {}));
  assert.throws(() => send(origin + '/admin', {}));
});

test('actual TLS checks original SNI, rejects wrong hostname, and respects abort', async (t) => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'tracker-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-sha256',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=pack.example.test',
      '-keyout',
      join(dir, 'key'),
      '-out',
      join(dir, 'crt'),
    ],
    { stdio: 'ignore' },
  );
  const ca = readFileSync(join(dir, 'crt'));
  const server = https.createServer({ key: readFileSync(join(dir, 'key')), cert: ca }, (req, res) => {
    assert.equal(req.socket.servername, 'pack.example.test');
    assert.equal(req.headers.host, 'pack.example.test');
    if (req.url !== '/dev/wait') res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const actual = https.request;
  t.mock.method(https, 'request', (opts, cb) => {
    assert.equal(opts.hostname, route.ipv4);
    return actual({ ...opts, hostname: '127.0.0.1', port: server.address().port, ca }, cb);
  });
  const send = trackerTransport(origin, route);
  assert.deepEqual(
    await (await send(origin + '/dev/test', { headers: {}, signal: AbortSignal.timeout(2000) })).json(),
    { ok: true },
  );
  const wrong = 'https://wrong.example.test';
  await assert.rejects(trackerTransport(wrong, { ...route, origin: wrong })(wrong + '/dev/test', { headers: {} }), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  });
  await assert.rejects(send(origin + '/dev/wait', { headers: {}, signal: AbortSignal.timeout(50) }), {
    code: 'ABORT_ERR',
  });
});

test('only ordinary worker queue polling sends the backwards-compatible marker', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', (target, options) => {
    calls.push({ target, method: options.method, sentBody: options.body !== undefined });
    return new Response(JSON.stringify({ tasks: [{ id: 1 }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const tracker = createTfcPlansTracker({ url: origin, token: 'fixture-only' });
  assert.deepEqual(await tracker.queued(), [{ id: 1 }]);
  assert.deepEqual(await tracker.request('GET', 'tasks?status=queued&order=queue'), { tasks: [{ id: 1 }] });
  await tracker.request('GET', 'tasks/1');
  assert.deepEqual(calls, [
    { target: origin + '/dev/tasks?status=queued&order=queue&ocwQueuePoll=1', method: 'GET', sentBody: false },
    { target: origin + '/dev/tasks?status=queued&order=queue', method: 'GET', sentBody: false },
    { target: origin + '/dev/tasks/1', method: 'GET', sentBody: false },
  ]);
});
