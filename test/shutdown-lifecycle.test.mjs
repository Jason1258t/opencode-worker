import { DatabaseSync } from 'node:sqlite';
import { installQuotaMonitor } from '../quota-monitor.mjs';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { TfcPlansTracker } from '../tracker-tfc-plans.mjs';
import { Worker } from '../worker.mjs';

test('shutdown aborts hung tracker POST as unknown once and drains callbacks before SQLite close', async () => {
  let requests = 0,
    received;
  const arrived = new Promise((resolve) => (received = resolve));
  const server = http.createServer((req) => {
    requests++;
    req.resume();
    received();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const tracker = new TfcPlansTracker({
    url: 'http://127.0.0.1:' + server.address().port,
    token: 'fixture',
    enabled: true,
  });
  let closed = false,
    saved = false;
  const mutation = tracker.request('POST', 'tasks/1/notes', { text: 'fixture' }).catch((error) => {
    assert.equal(error.delivery, 'unknown');
    assert.equal(closed, false);
    saved = true;
  });
  await arrived;
  const worker = {
    tracker,
    cancelSpeedProbe() {},
    analytics: { stop() {} },
    sessions: { stop() {} },
    mutating: mutation,
    releaseChain: Promise.resolve(),
    store: {
      close() {
        assert.equal(saved, true);
        closed = true;
      },
    },
  };
  const started = Date.now();
  try {
    await Worker.prototype.shutdown.call(worker, { background: [mutation] });
    assert.ok(Date.now() - started < 2000);
    assert.equal(requests, 1);
    assert.equal(closed, true);
    await assert.rejects(tracker.request('POST', 'tasks/1/notes', {}), (error) => error.delivery === 'unknown');
    assert.equal(requests, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.mjs';

test('real serve SIGTERM drains hung HTTP/SSE tracker and preserves undelivered notice without late database access', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-stop-')));
  fs.mkdirSync(root + '/control');
  fs.mkdirSync(root + '/home');
  fs.mkdirSync(root + '/repo');
  const token = 'x'.repeat(64);
  let posts = 0,
    postResolve,
    streamResolve;
  const streamed = new Promise((resolve) => (streamResolve = resolve));
  const posted = new Promise((resolve) => (postResolve = resolve));
  const upstream = http.createServer((req, res) => {
    req.resume();
    if (req.method === 'POST') {
      posts++;
      postResolve();
    }
    if (req.url === '/dev/worker/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': active\n\n');
      streamResolve();
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const reserve = net.createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise((r) => reserve.close(r));
  fs.writeFileSync(
    root + '/env',
    `TFC_PACK_URL=http://127.0.0.1:${upstream.address().port}\nTFC_PACK_TOKEN=fixture-token\n`,
  );
  fs.writeFileSync(
    root + '/config.json',
    JSON.stringify({
      host: '127.0.0.1',
      port,
      token,
      stateDir: root + '/control',
      agentHome: root + '/home',
      environmentFile: root + '/env',
      projects: { fixture: { repo: root + '/repo' } },
      agentName: 'fixture',
      opencode: '/usr/bin/false',
      speedProbeEnabled: false,
      workerUpdate: { enabled: false },
      openCodeAutoUpdate: { enabled: false, intervalMs: 86400000, targetVersion: null },
    }),
  );
  const initial = new Store(root + '/control/queue.db');
  const task = initial.add('fixture', 'Dev-задача #1', null, 1);
  initial.update(task.id, { notice: 'pending fixture notice', noticeId: randomUUID() });
  initial.pause(true);
  initial.close();
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../serve.mjs', import.meta.url)), root + '/config.json'],
    { env: { PATH: process.env.PATH, HOME: root + '/home' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const bounded = async (promise, ms) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('timeout ' + output)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  let slow;
  try {
    await bounded(Promise.all([posted, streamed]), 10000);
    slow = net.connect(port, '127.0.0.1');
    await once(slow, 'connect');
    slow.on('error', () => {});
    slow.write(
      `POST /tasks HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\nContent-Length: 60000\r\n\r\n{`,
    );
    const exited = once(child, 'exit'),
      at = Date.now();
    child.kill('SIGTERM');
    const [code, signal] = await bounded(exited, 5000);
    assert.equal(code, 0, output);
    assert.equal(signal, null);
    assert.ok(Date.now() - at < 5000);
    assert.ok(!output.includes('database is not open'), output);
    assert.equal(posts, 1);
    const final = new Store(root + '/control/queue.db');
    try {
      assert.equal(final.get(task.id).notice, 'pending fixture notice');
      assert.ok(final.get(task.id).noticeHold?.id);
      assert.equal(final.paused(), true);
      assert.equal(final.list().length, 1);
    } finally {
      final.close();
    }
  } finally {
    slow?.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    upstream.closeAllConnections();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shutdown is idempotent and waits for version and session callbacks before store close', async () => {
  let finishVersion,
    finishSession,
    closes = 0;
  const version = new Promise((resolve) => (finishVersion = resolve));
  const session = new Promise((resolve) => (finishSession = resolve));
  const worker = {
    cancelSpeedProbe() {},
    analytics: { stop() {} },
    sessions: { stop: () => session },
    _opencodeVersionCheck: version,
    store: {
      close() {
        closes++;
      },
    },
  };
  const first = Worker.prototype.shutdown.call(worker);
  const second = Worker.prototype.shutdown.call(worker);
  await Promise.resolve();
  assert.equal(closes, 0);
  finishSession();
  await Promise.resolve();
  assert.equal(closes, 0);
  finishVersion();
  await Promise.all([first, second]);
  assert.equal(closes, 1);
});

test('a version read completing after shutdown cannot enqueue an update', async () => {
  let finish,
    queued = 0;
  const worker = {
    config: { openCodeAutoUpdate: { enabled: true } },
    opencodeUpdate: {},
    installedOpencodeVersion: () => new Promise((resolve) => (finish = resolve)),
    queueOpencodeUpdate() {
      queued++;
    },
    recordOpencodeUpdate() {
      assert.fail('late record');
    },
  };
  const check = Worker.prototype.checkOpencodeVersion.call(worker);
  worker.stopping = true;
  finish({ version: null });
  assert.deepEqual(await check, { skipped: 'stopping' });
  assert.equal(queued, 0);
});

test('a revision read completing after shutdown cannot submit updater POST', async () => {
  let submissions = 0;
  const worker = {
    workerUpdate: {
      enabled: true,
      repo: fileURLToPath(new URL('..', import.meta.url)),
      targetVersion: '99.0.0',
      autoApply: true,
    },
    submitWorkerUpdate() {
      submissions++;
    },
  };
  const check = Worker.prototype.checkWorkerUpdate.call(worker);
  worker.stopping = true;
  await check;
  assert.equal(submissions, 0);
  assert.deepEqual(await Worker.prototype.submitWorkerUpdate.call(worker, 'a'.repeat(40)), { skipped: 'stopping' });
});

test('accepted API queue receipt drains before SQLite close without replay', async () => {
  const { createApi } = await import('../api.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-api-drain-'));
  const store = new Store(path.join(dir, 'queue.db'));
  let finish,
    arrived,
    calls = 0;
  const accepted = new Promise((resolve) => (arrived = resolve));
  const worker = {
    config: { token: 'fixture', projects: { fixture: {} } },
    store,
    attachScheduler() {},
    cancelSpeedProbe() {},
    analytics: { stop() {} },
    tracker: {
      queue() {
        calls++;
        arrived();
        return new Promise((resolve) => (finish = resolve));
      },
    },
  };
  const server = createApi(worker);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const response = fetch(`http://127.0.0.1:${server.address().port}/tasks`, {
    method: 'POST',
    headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'fixture', text: 'Dev-задача #2' }),
  }).catch(() => null);
  try {
    await accepted;
    server.close();
    const stopped = Worker.prototype.shutdown.call(worker, { beforeStoreClose: () => server.drainRequests() });
    finish({ ok: true });
    await stopped;
    await response;
    assert.equal(calls, 1);
    const persisted = new Store(path.join(dir, 'queue.db'));
    try {
      assert.equal(persisted.list().length, 1);
    } finally {
      persisted.close();
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('provider shutdown signals abort hung POST transports without replay or waiting their long deadline', async () => {
  const ledger = new DatabaseSync(':memory:');
  installQuotaMonitor(ledger);
  const transports = await Promise.all(
    ['model', 'freellmapi', 'ollama'].map(async (name) => (await import(`../${name}.mjs`)).providerFetch),
  );
  let requests = 0,
    arrived;
  const server = http.createServer((req) => {
    requests++;
    req.resume();
    arrived();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const previous = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    NO_PROXY: process.env.NO_PROXY,
  };
  process.env.NO_PROXY = '127.0.0.1';
  try {
    for (const [index, transport] of transports.entries()) {
      const accepted = new Promise((resolve) => (arrived = resolve));
      const ctrl = new AbortController();
      const request = transport(`http://127.0.0.1:${server.address().port}/accepted`, {
        method: 'POST',
        body: 'fixture',
        timeoutMs: 120000,
        signal: ctrl.signal,
      });
      await accepted;
      const at = Date.now();
      ctrl.abort();
      await assert.rejects(request);
      assert.ok(Date.now() - at < 1000);
    }
    assert.equal(requests, 3);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('provider abort closes a hung CONNECT tunnel and does not reconnect', async () => {
  const ledger = new DatabaseSync(':memory:');
  installQuotaMonitor(ledger);
  const transports = await Promise.all(
    ['model', 'freellmapi', 'ollama'].map(async (name) => (await import(`../${name}.mjs`)).providerFetch),
  );
  const previous = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    NO_PROXY: process.env.NO_PROXY,
  };
  try {
    for (const [index, transport] of transports.entries()) {
      let connected,
        connections = 0;
      const accepted = new Promise((resolve) => (connected = resolve));
      const sockets = new Set();
      const proxy = net.createServer((socket) => {
        connections++;
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.once('data', () => connected());
      });
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.address().port}`;
      process.env.NO_PROXY = '';
      const ctrl = new AbortController();
      try {
        const request = transport('https://fixture.invalid/accepted', {
          method: 'POST',
          body: 'fixture',
          timeoutMs: 120000,
          signal: ctrl.signal,
        });
        await accepted;
        ctrl.abort();
        await assert.rejects(request);
        const end = Date.now() + 1000;
        while (sockets.size && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
        const rows = ledger
          .prepare(
            'select termination,errorClass,dispatchEvidence,retryIndex from physical_call_observations order by rowid',
          )
          .all();
        assert.equal(rows.length, index + 1);
        assert.deepEqual(
          { ...rows.at(-1) },
          { termination: 'cancelled', errorClass: 'cancelled', dispatchEvidence: null, retryIndex: 0 },
        );
        assert.equal(sockets.size, 0, 'CONNECT socket remains active');
        assert.equal(connections, 1);
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => proxy.close(resolve));
      }
    }
  } finally {
    installQuotaMonitor(null);
    ledger.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('updater cancellation preserves ambiguous POST classification and sends once', async () => {
  const { updaterRequest } = await import('../updater-client.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-updater-stop-'));
  const socketPath = path.join(dir, 'fixture.sock');
  let received,
    requests = 0;
  const accepted = new Promise((resolve) => (received = resolve));
  const server = http.createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
    received();
  });
  server.listen(socketPath);
  await once(server, 'listening');
  const ctrl = new AbortController();
  try {
    const request = updaterRequest('/jobs', {
      socketPath,
      method: 'POST',
      body: { revision: 'a'.repeat(40) },
      signal: ctrl.signal,
    });
    await accepted;
    ctrl.abort();
    await assert.rejects(request, (error) => error.delivery === 'unknown');
    assert.equal(requests, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const kind of ['notice', 'note', 'release']) {
  test('Потерянный ответ после записи и рестарт процесса: ' + kind, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-restart-'));
    const db = path.join(dir, 'queue.db');
    const field = kind === 'notice' ? 'notice' : 'trackerOutcome';
    const pending = kind === 'notice' ? 'Сообщение' : kind;
    const initial = new Store(db);
    const id = initial.add('fixture', 'Dev-задача #42').id;
    if (kind === 'release') {
      const worker = Object.create(Worker.prototype);
      worker.store = initial;
      worker.tracker = {};
      worker.finishNetworkWait(initial.update(id, { status: 'blocked', waitNetwork: true, attempts: [{ number: 1 }] }));
      assert.equal(initial.get(id).status, 'failed');
    } else initial.update(id, { status: 'failed', [field]: pending, [field + 'Id']: randomUUID() });
    initial.close();
    const notes = [],
      writes = [];
    let visible = false,
      status = 'doing';
    const server = http.createServer(async (req, res) => {
      if (req.method === 'GET') {
        res.end(
          JSON.stringify({
            task: { id: 42, status, assignee: 'fixture' },
            notes: visible ? notes : notes.map((n) => ({ ...n, text: n.text + '!' })),
          }),
        );
        return;
      }
      let raw = '';
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      writes.push([req.method, req.url]);
      if (body.status) status = body.status;
      notes.push({ id: notes.length + 1, task: 42, kind: 'note', author: body.by, text: body.text ?? body.note });
      res.destroy();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = async () => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
 import {Worker} from '${new URL('../worker.mjs', import.meta.url)}';
 import {Store} from '${new URL('../store.mjs', import.meta.url)}';
 import {TfcPlansTracker} from '${new URL('../tracker-tfc-plans.mjs', import.meta.url)}';
 const worker=Object.create(Worker.prototype);
 worker.store=new Store(process.argv[1]);
 worker.tracker=new TfcPlansTracker({url:'http://127.0.0.1:${server.address().port}',agentName:'fixture',token:'fixture',enabled:true});
 await worker.flushTracker();
 await worker.adoptTrackerQueue([]);
 worker.store.close();
 `,
          db,
        ],
        { stdio: 'inherit', timeout: 10000 },
      );
      assert.deepEqual(await once(child, 'exit'), [0, null]);
      const store = new Store(db);
      try {
        return store.get(id);
      } finally {
        store.close();
      }
    };
    try {
      assert.equal((await run())[field], pending);
      assert.equal((await run())[field], pending);
      const expected = kind === 'release' ? ['PATCH', '/dev/tasks/42'] : ['POST', '/dev/tasks/42/notes'];
      assert.deepEqual(writes, [expected]);
      visible = true;
      assert.equal((await run())[field], kind === 'notice' ? null : 'done');
      await run();
      assert.deepEqual(writes, [expected]);
      assert.equal(notes.length, 1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('Отказ GET внутри release допускает повтор, новое уведомление не затирается подтверждением', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-hold-'));
  const worker = Object.create(Worker.prototype);
  const store = (worker.store = new Store(path.join(dir, 'queue.db')));
  try {
    const task = store.add('fixture', 'Dev-задача #42');
    store.update(task.id, { trackerOutcome: 'release', trackerOutcomeId: randomUUID() });
    const tracker = (worker.tracker = new TfcPlansTracker({
      url: 'http://127.0.0.1',
      agentName: 'fixture',
      enabled: true,
      token: 'fixture',
    }));
    let reads = 0,
      writes = 0;
    tracker.request = async (method) => {
      if (method === 'GET') {
        if (++reads === 2) throw Error('Нет ответа');
        return { task: { id: 42, status: 'doing', assignee: 'fixture' } };
      }
      writes++;
      if (method === 'POST') worker.notice(task, 'То же сообщение');
      return { ok: true };
    };
    await worker.flushTracker();
    assert.equal(writes, 0);
    worker.notice(task, 'То же сообщение');
    const before = store.get(task.id);
    await worker.flushTracker();
    assert.equal(writes, 2);
    const after = store.get(task.id);
    assert.equal(after.trackerOutcome, 'done');
    assert.equal(after.notice, before.notice);
    assert.notEqual(after.noticeId, before.noticeId);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Старые уведомления и итоги без UUID остаются на сверке после рестарта', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-legacy-pending-'));
  const db = path.join(dir, 'queue.db');
  try {
    const initial = new Store(db);
    const id = initial.add('fixture', 'Dev-задача #42').id;
    initial.update(id, { status: 'failed', notice: 'Старое сообщение', trackerOutcome: 'release' });
    initial.close();
    for (let i = 0; i < 2; i++) {
      const store = new Store(db);
      try {
        const calls = [];
        const record = async () => {
          calls.push(true);
          return { task: { id: 42, status: 'doing' } };
        };
        const worker = Object.assign(Object.create(Worker.prototype), {
          store,
          tracker: { request: record, note: record, release: record },
        });
        await worker.flushTracker();
        assert.deepEqual(calls, []);
        assert.equal(store.get(id).notice, 'Старое сообщение');
        assert.equal(store.get(id).trackerOutcome, 'release');
        assert.match(worker.error, /UUID/);
      } finally {
        store.close();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
