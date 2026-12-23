import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../config.mjs';
import { Worker } from '../worker.mjs';
import { Store } from '../store.mjs';
import { createApi } from '../api.mjs';
import { createControl } from '../worker-control.mjs';
import {
  ordinaryTaskService,
  ordinarySourceMarker,
  validateOrdinaryProjects,
  preflightOrdinaryObservation,
  fenceOrdinarySource,
} from '../ordinary-task-service.mjs';

const apiVersion = 'task-service/v1';
const refPrefix = 'tfc:pack/pack:';
const projects = Array.from({ length: 19 }, (_, i) => `repo-${String(i + 1).padStart(2, '0')}`);
function row(id, project, queuedAt, queueGeneration = 1) {
  return {
    apiVersion,
    id: refPrefix + id,
    _externalDevId: id,
    project,
    queuedAt,
    queueGeneration,
    state: 'queued',
    workerMayTake: true,
    rev: 2,
    title: 'fixture ' + id,
  };
}
async function fixture(t) {
  const root = mkdtempSync('/tmp/ocw-multi-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const environmentFile = join(root, 'worker.env');
  const file = join(root, 'config.json');
  writeFileSync(environmentFile, '');
  const registry = Object.fromEntries(
    projects.map((project) => {
      const repo = join(root, project);
      mkdirSync(repo);
      return [project, { repo }];
    }),
  );
  let rows = projects.map((project, i) => row(100 + i, project, 1000 + i));
  const calls = [];
  let transform = (response) => response;
  const server = createServer((req, res) => {
    calls.push({ method: req.method, url: req.url });
    if (req.method !== 'GET') return res.writeHead(403).end();
    const url = new URL(req.url, 'http://127.0.0.1');
    const data =
      url.pathname === '/tasks'
        ? transform({ apiVersion, count: rows.length, tasks: rows })
        : rows.find((r) => r.id === decodeURIComponent(url.pathname.slice('/tasks/'.length)));
    if (!data) return res.writeHead(404).end();
    res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const source = {
    observeOnly: true,
    projects: [...projects].reverse(),
    url: 'http://127.0.0.1:' + server.address().port,
    refPrefix,
  };
  const raw = {
    stateDir,
    environmentFile,
    projects: registry,
    token: 'x'.repeat(40),
    strictDirectPanel: true,
    ordinaryTaskService: source,
    model: '',
  };
  writeFileSync(file, JSON.stringify(raw));
  const config = loadConfig(file);
  const tracker = ordinaryTaskService(config, { OCW_TASK_TOKEN: 'fixture' });
  return {
    root,
    stateDir,
    environmentFile,
    file,
    config,
    raw,
    tracker,
    calls,
    source,
    change: (next) => (rows = next),
    transform: (next) => (transform = next),
    rows: () => structuredClone(rows),
  };
}
test('19 проектов, один полный канонический GET, ни одного неявного writer', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(validateOrdinaryProjects(f.config), projects);
  const data = await f.tracker.queued();
  assert.equal(data.length, 19);
  assert.deepEqual(
    data.map((r) => r.project),
    projects,
  );
  assert.ok(data.every((r) => r.blockedReason.includes('Режим наблюдения')));
  assert.equal(f.tracker.taskService, null);
  const query = new URL(f.calls[0].url, 'http://localhost').searchParams;
  assert.equal(query.has('project'), false);
  assert.equal(query.get('sort'), 'queued_at');
  assert.equal(query.get('limit'), '1000');
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ['GET'],
  );
  assert.equal((await f.tracker.request('GET', 'tasks/118')).task.project, projects[18]);
  await assert.rejects(f.tracker.request('POST', 'tasks/118'));
  await assert.rejects(f.tracker.note(118, 'Недопустимая запись'));
  assert.ok(f.calls.every((c) => c.method === 'GET'));
  assert.throws(() =>
    ordinaryTaskService(f.config, { OCW_TASK_TOKEN: 'fixture', TFC_PACK_URL: 'https://pack.invalid' }),
  );
  assert.throws(() => validateOrdinaryProjects({ ...f.config, projects: {} }));
  assert.throws(() => validateOrdinaryProjects({ ...f.config, strictDirectPanel: false }));
  assert.throws(() => ordinarySourceMarker({ ...f.source, observeOnly: false }));
  assert.throws(() => ordinarySourceMarker({ ...f.source, projects: [projects[0], projects[0]] }));
  assert.equal(ordinarySourceMarker(f.source), ordinarySourceMarker({ ...f.source, projects }));
});

test('Legacy equal queuedAt keeps insertion order; only observer uses canonical numeric devId', async (t) => {
  const f = await fixture(t);
  const legacy = new Store(join(f.root, 'legacy', 'queue.db'));
  t.after(() => legacy.close());
  legacy.add(projects[0], 'Dev-задача #200', 1000, 1);
  legacy.add(projects[0], 'Dev-задача #100', 1000, 1);
  assert.deepEqual(
    legacy.list().map((r) => r.devId),
    [200, 100],
  );
  preflightOrdinaryObservation(f.config);
  const worker = new Worker(f.config, {}, undefined, f.tracker, { directChannel: {} });
  const { store } = worker;
  t.after(() => store.close());
  fenceOrdinarySource(store, f.source);
  // Insert the high id first, then receive a new observation at the same instant.
  f.change([row(200, projects[0], 1000)]);
  await worker.syncTracker();
  assert.equal(worker.syncError, null);
  f.change([row(100, projects[1], 1000), row(200, projects[0], 1000)]);
  await worker.syncTracker();
  assert.equal(worker.syncError, null);
  assert.deepEqual(
    store.list().map((r) => r.devId),
    [100, 200],
  );
});

test('Observer: очередь, общий порядок, поколения, неизвестный проект и отказ частичного списка', async (t) => {
  const f = await fixture(t);
  preflightOrdinaryObservation(f.config);
  const directChannel = {};
  const worker = new Worker(f.config, {}, undefined, f.tracker, { directChannel });
  const { store } = worker;
  t.after(() => store.close());
  fenceOrdinarySource(store, f.source);
  assert.equal(store.paused(), true);
  worker.publishSnapshot = async () => true;
  directChannel.control = createControl(worker, 'main');
  await worker.syncTracker();
  assert.deepEqual(
    store.list().map((r) => r.project),
    projects,
  );
  assert.ok(store.list().every((r) => r.attempts.length === 0 && r.blockedReason && !worker.waitingFit(r).provider));
  const first = store.list()[0];
  const before = store.list();
  for (const bad of [
    (response) => ({ ...response, count: response.count + 1 }),
    (response) => ({ ...response, tasks: [...response.tasks].reverse() }),
    (response) => ({ ...response, tasks: [response.tasks[0], response.tasks[0]], count: 2 }),
    (response) => ({ ...response, tasks: [{ ...response.tasks[0], id: refPrefix + 999 }], count: 1 }),
    (response) => ({ ...response, tasks: [{ ...response.tasks[0], queueGeneration: 0 }], count: 1 }),
    (response) => ({ ...response, tasks: [{ ...response.tasks[0], workerMayTake: false }], count: 1 }),
    () => ({
      apiVersion,
      count: 1000,
      tasks: Array.from({ length: 1000 }, (_, i) => row(1000 + i, projects[0], 2000 + i)),
    }),
  ]) {
    f.transform(bad);
    await worker.syncTracker();
    assert.ok(worker.syncError);
    assert.deepEqual(store.list(), before);
  }
  f.transform((value) => value);
  f.change([
    row(100, projects[0], 1000, 2),
    row(101, projects[1], 1000),
    row(120, 'constructor', 1002),
    row(121, null, 1003),
  ]);
  await worker.syncTracker();
  assert.equal(worker.syncError, null);
  const active = store.list().filter((r) => r.status === 'pending');
  assert.deepEqual(
    active.map((r) => r.devId),
    [100, 101, 120, 121],
  );
  assert.equal(active[0].queueGeneration, 2);
  assert.notEqual(active[0].id, first.id);
  assert.equal(store.get(first.id).status, 'cancelled');
  assert.equal(active[2].project, 'constructor');
  assert.match(active[2].blockedReason, /недоступен/);
  assert.equal(active[3].project, 'unassigned');
  const stable = store.list();
  f.change([row(100, projects[0], 1000, 1)]);
  await worker.syncTracker();
  assert.ok(worker.syncError);
  assert.deepEqual(store.list(), stable);
  await worker.tick();
  await assert.rejects(worker.launch(active[0]), /Режим наблюдения/);
  const api = createApi(worker);
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => api.close());
  const base = 'http://127.0.0.1:' + api.address().port;
  const headers = { authorization: 'Bearer ' + f.config.token };
  assert.equal((await fetch(base + '/status', { headers })).status, 200);
  for (const path of ['/resume', '/tasks', '/run', '/model/check', '/model/probe', '/admin/update']) {
    assert.equal((await fetch(base + path, { method: 'POST', headers })).status, 403);
  }
  assert.equal((await fetch(base + '/queue/' + active[0].id, { method: 'PUT', headers })).status, 403);
  const now = Date.now(),
    control = directChannel.control;
  const result = control.invoke('ResumeExecutor', [
    null,
    'test',
    'main',
    '',
    '',
    '',
    control.version(),
    now,
    now + 5000,
    'fixture',
    '',
    Buffer.from(JSON.stringify({ expectedWorkerEpoch: control.workerEpoch })),
  ]);
  assert.equal(result[5], 'observe_only');
  assert.throws(() => control.updatePause('acquire', 'a'.repeat(32)));
  assert.equal(store.paused(), true);
  assert.deepEqual(store.list(), stable);
  assert.ok(f.calls.every((c) => c.method === 'GET'));
});

test('Новый stateDir изолирован: старый источник, его задачи, пауза и marker не изменяются', async (t) => {
  const f = await fixture(t);
  const file = join(f.stateDir, 'queue.db');
  const single = { url: f.source.url, project: projects[0], refPrefix };
  const old = new Store(file);
  fenceOrdinarySource(old, single);
  old.pause(true);
  old.add(projects[0], 'Dev-задача #42');
  const record = old.list()[0];
  old.close();
  assert.throws(() => preflightOrdinaryObservation(f.config), /отдельный stateDir/);
  const check = new Store(file);
  assert.equal(check.paused(), true);
  assert.deepEqual(check.get(record.id), record);
  assert.throws(() => fenceOrdinarySource(check, f.source), /смены источника/);
  check.close();
  const nextDir = join(f.root, 'observer');
  const next = new Store(join(nextDir, 'queue.db'));
  fenceOrdinarySource(next, f.source);
  next.close();
  preflightOrdinaryObservation({ ...f.config, stateDir: nextDir });
  assert.throws(() =>
    preflightOrdinaryObservation({
      ...f.config,
      stateDir: nextDir,
      ordinaryTaskService: { ...f.source, projects: projects.slice(1) },
    }),
  );
});

test('serve.mjs rejects Pack fallback and old supervisor before queue.db opens', async (t) => {
  const f = await fixture(t);
  const tokenFile = join(f.root, 'wss.token');
  writeFileSync(tokenFile, 'fixture');
  for (const extra of [{ TFC_PACK_URL: 'https://pack.invalid' }, { OCW_SUPERVISED_POOL_FILE: '/nonexistent' }]) {
    const result = spawnSync(process.execPath, ['serve.mjs', f.file], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 5000,
      env: {
        HOME: f.root,
        OCW_TASK_TOKEN: 'fixture',
        OCW_WSS_URL: 'wss://127.0.0.1/ocw/events',
        OCW_WSS_TOKEN_FILE: tokenFile,
        ...extra,
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /без ключей Pack|несовместим с пулом/);
    assert.equal(existsSync(join(f.stateDir, 'queue.db')), false);
  }
});

test('engineering direct source requires an enrolled supervisor before the DB is opened', async (t) => {
  const f = await fixture(t);
  const tokenFile = join(f.root, 'wss.token');
  writeFileSync(tokenFile, 'fixture');
  const { observeOnly: _, ...source } = f.source;
  writeFileSync(
    f.file,
    JSON.stringify({
      ...f.raw,
      ordinaryTaskService: { ...source, engineering: true },
      nvidiaUnlimitedAdmission: { model: 'nvidia/approved', transport: 'opencode' },
    }),
  );
  const result = spawnSync(process.execPath, ['serve.mjs', f.file], {
    cwd: new URL('../', import.meta.url),
    encoding: 'utf8',
    timeout: 5000,
    env: {
      HOME: f.root,
      OCW_TASK_TOKEN: 'fixture',
      OCW_WSS_URL: 'wss://127.0.0.1/ocw/events',
      OCW_WSS_TOKEN_FILE: tokenFile,
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /инженерного источника нужен точный защищённый supervisor/);
  assert.equal(existsSync(join(f.stateDir, 'queue.db')), false);
});

test('serve.mjs positive: isolated observation startup, direct GET and no dispatch', async (t) => {
  const f = await fixture(t);
  const key = join(f.root, 'tls.key');
  const cert = join(f.root, 'tls.crt');
  const wssTokenFile = join(f.root, 'wss.token');
  writeFileSync(wssTokenFile, 'fixture');
  const openssl = spawnSync(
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
      key,
      '-out',
      cert,
    ],
    { stdio: 'ignore' },
  );
  assert.equal(openssl.status, 0);
  const listeners = Array.from({ length: 3 }, () => createServer());
  await Promise.all(
    listeners.map(async (server) => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }),
  );
  const [tcpPort, controlPort, unavailableWssPort] = listeners.map((server) => server.address().port);
  await Promise.all(listeners.map((server) => new Promise((resolve) => server.close(resolve))));
  writeFileSync(f.environmentFile, 'OCW_TASK_TOKEN=fixture\n');
  writeFileSync(f.file, JSON.stringify({ ...f.raw, port: tcpPort, trackerPollMs: 1000, snapshotPollMs: 1000 }));
  const child = spawn(process.execPath, ['serve.mjs', f.file], {
    cwd: new URL('../', import.meta.url),
    env: {
      HOME: f.root,
      OCW_WSS_URL: 'wss://127.0.0.1:' + unavailableWssPort + '/ocw/events',
      OCW_WSS_TOKEN_FILE: wssTokenFile,
      OCW_CONTROL_PORT: String(controlPort),
      OCW_CONTROL_KEY: key,
      OCW_CONTROL_CERT: cert,
      OCW_CONTROL_CA: cert,
    },
  });
  const exit = once(child, 'close');
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const base = 'http://127.0.0.1:' + tcpPort;
  const headers = { authorization: 'Bearer ' + f.config.token };
  try {
    let report;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const res = await fetch(base + '/tasks', { headers, signal: AbortSignal.timeout(200) });
        if (res.ok) report = await res.json();
        if (report?.length === 19) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(report?.length, 19, output);
    assert.deepEqual(
      report.map((row) => row.project),
      projects,
    );
    assert.ok(report.every((row) => row.attempts.length === 0 && row.blockedReason));
    const status = await (await fetch(base + '/status', { headers })).json();
    assert.equal(status.paused, true);
    assert.equal(status.waiting, 19);
    assert.equal(status.running, null);
    assert.equal((await fetch(base + '/resume', { method: 'POST', headers })).status, 403);
    assert.ok(f.calls.every((call) => call.method === 'GET'));
    assert.equal(f.calls[0].url.startsWith('/tasks?'), true);
  } finally {
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    await exit;
    clearTimeout(timer);
  }
  preflightOrdinaryObservation(f.config);
});
