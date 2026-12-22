import { DatabaseSync } from 'node:sqlite';
import { installQuotaMonitor } from '../quota-monitor.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import tls from 'node:tls';
import test from 'node:test';
import { controlRequest, fetchCatalog, providerFetch } from '../model.mjs';

const tlsFixture = await mkdtemp(join(tmpdir(), 'ocw-provider-deadline-'));
const keyFile = join(tlsFixture, 'key.pem');
const certFile = join(tlsFixture, 'cert.pem');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-keyout',
    keyFile,
    '-out',
    certFile,
  ],
  { stdio: 'ignore' },
);
const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
test.after(() => rm(tlsFixture, { recursive: true, force: true }));

async function serve(t, server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return { port: server.address().port, sockets };
}

async function until(predicate, message) {
  for (let i = 0; i < 80; i++) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail(message);
}

const proxyEnvironments = new WeakSet();
async function proxyFixture(t, use, { targetPort = 12211 } = {}) {
  const arrivals = [];
  const server = net.createServer((socket) => {
    let line = '';
    const read = (chunk) => {
      line += chunk.toString('latin1');
      if (!line.includes('\r\n\r\n')) return;
      socket.off('data', read);
      arrivals.push(line);
      // Фикстура знает единственный допустимый локальный адрес; произвольных CONNECT-запросов нет.
      assert.match(line, new RegExp(`^CONNECT localhost:${targetPort} HTTP/1\\.1`));
      use(socket, arrivals.length);
    };
    socket.on('data', read);
  });
  const state = await serve(t, server);
  if (!proxyEnvironments.has(t)) {
    const old = {
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      NO_PROXY: process.env.NO_PROXY,
    };
    proxyEnvironments.add(t);
    t.after(() => {
      for (const [k, v] of Object.entries(old))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    });
  }
  const proxy = `http://fixture-user:fixture-secret@127.0.0.1:${state.port}`;
  process.env.HTTPS_PROXY = proxy;
  process.env.HTTP_PROXY = proxy;
  process.env.NO_PROXY = '';
  return { arrivals, sockets: state.sockets, url: `https://localhost:${targetPort}/models` };
}

async function tlsTarget(t, handler) {
  const actual = tls.connect;
  t.mock.method(tls, 'connect', (options, ...args) =>
    options?.socket ? actual({ ...options, ca: cert }, ...args) : actual(options, ...args),
  );
  const target = await serve(t, https.createServer({ cert, key }, handler));
  const tunnel = (client) => {
    const destination = net.connect({ host: '127.0.0.1', port: target.port }, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.pipe(destination);
      destination.pipe(client);
    });
    destination.once('error', () => client.destroy());
    client.once('close', () => destination.destroy());
    destination.once('close', () => client.destroy());
  };
  return { port: target.port, tunnel };
}

function checkStage(code, stage) {
  return (error) => {
    assert.equal(error.code, code);
    assert.equal(error.stage, stage);
    assert.doesNotMatch(error.message, /fixture-user|fixture-secret|Bearer/);
    return true;
  };
}

test('wall clock also expires pending TCP before a proxy socket is assigned', async (t) => {
  let socket;
  t.mock.method(net, 'connect', () => (socket = new net.Socket()));
  const old = { HTTPS_PROXY: process.env.HTTPS_PROXY, NO_PROXY: process.env.NO_PROXY };
  process.env.HTTPS_PROXY = 'http://127.0.0.1:12211';
  process.env.NO_PROXY = '';
  t.after(() => {
    for (const [k, v] of Object.entries(old))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
  await assert.rejects(
    providerFetch('https://localhost:12211/models', { timeoutMs: 100 }),
    checkStage('ETIMEDOUT', 'proxy-tcp'),
  );
  await until(() => socket.destroyed, 'pending TCP socket not destroyed');
});

test('CONNECT header trickle cannot reset the wall deadline', async (t) => {
  const proxy = await proxyFixture(t, (socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\nX-Fixture: ');
    const trickle = setInterval(() => socket.write('x'), 20);
    socket.once('close', () => clearInterval(trickle));
  });
  const started = performance.now();
  await assert.rejects(providerFetch(proxy.url, { timeoutMs: 150 }), checkStage('ETIMEDOUT', 'proxy-connect'));
  assert.ok(performance.now() - started < 550);
  assert.equal(proxy.arrivals.length, 1);
  assert.match(proxy.arrivals[0], /Proxy-Authorization: Basic /);
  await until(() => proxy.sockets.size === 0, 'CONNECT socket still open');
});

test('a late successful CONNECT leaves only the original TLS budget', async (t) => {
  const proxy = await proxyFixture(t, (socket) => {
    const timer = setTimeout(() => socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'), 120);
    socket.once('close', () => clearTimeout(timer));
  });
  const started = performance.now();
  await assert.rejects(providerFetch(proxy.url, { timeoutMs: 220 }), checkStage('ETIMEDOUT', 'proxy-tls'));
  assert.ok(performance.now() - started < 450);
  assert.equal(proxy.arrivals.length, 1);
  await until(() => proxy.sockets.size === 0, 'TLS socket still open');
});

test('successful HTTPS/TLS route keeps provider auth and bounds even a trickling response body', async (t) => {
  let seen = 0;
  let received;
  let observedTrickle = 0;
  const target = await tlsTarget(t, (req, res) => {
    seen++;
    received = req.headers.authorization;
    if (seen === 1) return res.end('ok');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('[');
    const trickle = setInterval(() => {
      observedTrickle++;
      res.write(' ');
    }, 15);
    res.once('close', () => clearInterval(trickle));
  });
  const proxy = await proxyFixture(t, target.tunnel, { targetPort: target.port });
  const first = await providerFetch(proxy.url, { headers: { Authorization: 'Bearer fixture-only' }, timeoutMs: 700 });
  assert.equal(first.status, 200);
  assert.equal(first.body, 'ok');
  assert.equal(received, 'Bearer fixture-only');
  const start = performance.now();
  await assert.rejects(providerFetch(proxy.url, { timeoutMs: 180 }), checkStage('ETIMEDOUT', 'response-body'));
  assert.ok(performance.now() - start < 550);
  assert.ok(observedTrickle >= 2);
  assert.equal(seen, 2);
  assert.equal(proxy.arrivals.length, 1, 'healthy tunnel should be reused');
  await until(() => proxy.sockets.size === 0, 'trickling response socket still open');
});

test('wait for an agent socket is bounded independently of other active requests', async (t) => {
  let count = 0;
  const target = await tlsTarget(t, () => {
    count++;
  });
  const proxy = await proxyFixture(t, target.tunnel, { targetPort: target.port });
  const occupied = Promise.allSettled([
    providerFetch(proxy.url, { timeoutMs: 850 }),
    providerFetch(proxy.url, { timeoutMs: 850 }),
  ]);
  await until(() => count === 2, 'two agent sockets were not occupied');
  await assert.rejects(providerFetch(proxy.url, { timeoutMs: 120 }), checkStage('ETIMEDOUT', 'agent-queue'));
  for (const result of await occupied) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.stage, 'response-headers');
  }
  assert.equal(count, 2);
  assert.equal(proxy.arrivals.length, 2);
});

test('one safe retry shares the same deadline, but no POST or partial provider response is retried', async (t) => {
  const db = new DatabaseSync(':memory:');
  installQuotaMonitor(db);
  t.after(() => {
    installQuotaMonitor(null);
    db.close();
  });
  let count = 0;
  const target = await tlsTarget(t, (req, res) => {
    count++;
    if (req.url === '/models') return res.end('ok');
    res.socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json');
    const end = setTimeout(() => res.socket.destroy(), 30);
    res.once('close', () => clearTimeout(end));
  });
  const proxy = await proxyFixture(t, (socket, n) => (n === 1 ? socket.destroy() : target.tunnel(socket)), {
    targetPort: target.port,
  });
  assert.equal((await providerFetch(proxy.url, { timeoutMs: 2200 })).body, 'ok');
  assert.equal(proxy.arrivals.length, 2);
  const partial = proxy.url.replace(/models$/, 'partial');
  await assert.rejects(providerFetch(partial, { timeoutMs: 1800 }), checkStage('ECONNRESET', 'response-headers'));
  assert.equal(count, 2);
  assert.equal(proxy.arrivals.length, 2, 'no retry after partial header bytes');

  const reset = await proxyFixture(t, (socket) => socket.destroy(), { targetPort: target.port });
  await assert.rejects(
    providerFetch(reset.url, { method: 'POST', body: '{}', timeoutMs: 1800 }),
    checkStage('ECONNRESET', 'proxy-connect'),
  );
  assert.equal(reset.arrivals.length, 1, 'POST must not be retried before response either');
  const calls = db.prepare('select origin,status from quota_http_calls order by rowid').all();
  assert.deepEqual(
    calls.map((x) => [x.origin, x.status]),
    [
      ['metadata', null],
      ['metadata', 200],
      ['metadata', null],
      ['probe', null],
    ],
  );
});

test('retry delay and a second hanging CONNECT share the first monotonic deadline', async (t) => {
  const proxy = await proxyFixture(t, (socket, n) => {
    if (n === 1) socket.destroy();
    else socket.write('HTTP/1.1 200 Connection Established\r\nX-Stall: ');
  });
  const start = performance.now();
  await assert.rejects(providerFetch(proxy.url, { timeoutMs: 1280 }), checkStage('ETIMEDOUT', 'proxy-connect'));
  assert.ok(performance.now() - start < 1870);
  assert.equal(proxy.arrivals.length, 2);
  await until(() => proxy.sockets.size === 0, 'retry left a live socket');
});

test('the direct catalog and control request never follow a provider redirect', async (t) => {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, path: req.url });
    req.resume();
    if (req.url === '/redirected') return res.end('unexpected replay');
    res.writeHead(req.method === 'POST' ? 307 : 308, { Location: '/redirected' }).end();
  });
  const { port } = await serve(t, server);
  const old = process.env.NO_PROXY;
  process.env.NO_PROXY = '127.0.0.1';
  t.after(() => (old === undefined ? delete process.env.NO_PROXY : (process.env.NO_PROXY = old)));
  const local = `http://127.0.0.1:${port}`;
  await assert.rejects(
    fetchCatalog({ url: local + '/catalog', timeoutMs: 800 }),
    (error) => error.network.status === 308,
  );
  const result = await controlRequest({
    url: local + '/control',
    key: 'fixture-only',
    model: 'fixture',
    timeoutMs: 800,
  });
  assert.equal(result.ok, false);
  assert.equal(result.network.status, 307);
  assert.deepEqual(calls, [
    { method: 'GET', path: '/catalog' },
    { method: 'POST', path: '/control' },
  ]);
});

test('a live queued request receives a new tunnel when earlier sockets die', async (t) => {
  let served = 0;
  const target = await tlsTarget(t, (req, res) => {
    served++;
    if (req.url === '/after') res.end('fresh request');
    // Старые запросы удерживают оба слота до собственного срока.
  });
  const proxy = await proxyFixture(t, target.tunnel, { targetPort: target.port });
  const earlier = Promise.allSettled([
    providerFetch(proxy.url, { timeoutMs: 300 }),
    providerFetch(proxy.url, { timeoutMs: 300 }),
  ]);
  await until(() => served === 2, 'first two requests did not occupy their slots');
  const current = await providerFetch(proxy.url.replace(/models$/, 'after'), { timeoutMs: 950 });
  assert.equal(current.body, 'fresh request');
  for (const old of await earlier) {
    assert.equal(old.status, 'rejected');
    assert.equal(old.reason.stage, 'response-headers');
  }
  assert.equal(served, 3);
  assert.equal(proxy.arrivals.length, 3);
});
