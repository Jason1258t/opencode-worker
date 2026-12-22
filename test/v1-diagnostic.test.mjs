import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createV1DiagnosticApi, DIAGNOSTIC_SCHEMA_VERSION, LOG_PAGE_LIMIT } from '../v1-diagnostic.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { diagnosticArchiveDto, checkDiagnosticArchiveSize } from '../v1-diagnostic.mjs';
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** Создать фиктивного worker с заданными задачами и попытками. */
function makeWorker({ tasks = [], token = 'test-token-123456789012345678901234567890' } = {}) {
  const logsById = new Map();
  return {
    config: {
      v1Diagnostic: { enabled: true, port: 0, token },
      token,
      environmentFile: path.join(os.tmpdir(), 'ocw-v1-test-env-nonexistent'),
      projects: { 'tfc-plans': { repo: path.join(os.tmpdir(), 'ocw-v1-test-repo-nonexistent') } },
      model: 'nvidia/test-model',
      modelSource: 'auto',
      opencode: 'opencode',
    },
    store: {
      get(id) {
        const t = tasks.find((t) => t.id === id);
        if (!t) throw Object.assign(new Error('Задача не найдена'), { statusCode: 404 });
        return t;
      },
      list() {
        return tasks;
      },
      paused() {
        return false;
      },
    },
    stopping: false,
    error: null,
    syncError: null,
    model: { waiting: false, checking: false, checkedAt: Date.now() },
    taskProvider() {
      return 'nvidia';
    },
    workerUpdateState() {
      return { enabled: false };
    },
    logs(id, opts = {}) {
      const entry = logsById.get(id);
      if (!entry)
        return {
          text: '',
          offset: 0,
          next: null,
          size: 0,
          complete: true,
          stream: opts.stream ?? 'output',
          attempt: null,
          lines: 0,
        };
      const text = entry;
      const offset = Math.max(0, Number(opts.offset ?? 0));
      const limit = Math.max(1, Math.min(Number(opts.limit ?? LOG_PAGE_LIMIT), LOG_PAGE_LIMIT));
      const chunk = text.slice(offset, offset + limit);
      return {
        text: chunk,
        offset,
        next: offset + chunk.length,
        size: text.length,
        complete: offset + chunk.length >= text.length,
        stream: opts.stream ?? 'output',
        attempt: opts.attempt ?? 1,
        lines: chunk ? chunk.split('\n').filter(Boolean).length : 0,
      };
    },
    setLogs(id, text) {
      logsById.set(id, text);
    },
    resources() {
      return {
        reason: 'ok',
        mode: 'normal',
        availableMiB: 4096,
        memoryPsi: 1,
        swapFreeMiB: 1024,
        checkedAt: Date.now(),
      };
    },
  };
}

function makeTask(id, devId, project, status, attempts = []) {
  return {
    id,
    devId,
    project,
    status,
    error: null,
    createdAt: Date.now() - 10000,
    startedAt: status === 'running' || status === 'completed' ? Date.now() - 5000 : null,
    finishedAt: status === 'completed' || status === 'failed' ? Date.now() : null,
    loop: null,
    attempts: attempts.map((a, i) => ({
      number: i + 1,
      ...a,
      startedAt: a.startedAt ?? Date.now() - 5000,
      finishedAt: a.outcome !== 'running' ? a.startedAt + 1000 : null,
      activeMs: 1000,
      unit: `ocw-${id.slice(0, 8)}-${i + 1}`,
      branch: `feat/test-${i + 1}`,
      artifacts: [],
    })),
  };
}

async function fetchJson(server, pathname, token = 'test-token-123456789012345678901234567890', init = {}) {
  const port = server.address().port;
  const headers = { Authorization: `Bearer ${token}` };
  if (init.headers) Object.assign(headers, init.headers);
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { ...init, headers });
  let body;
  try {
    body = await res.json();
  } catch {
    body = await res.text();
  }
  return { status: res.status, headers: res.headers, body };
}

test('v1 API schema version and LOG_PAGE_LIMIT constants', () => {
  assert.equal(DIAGNOSTIC_SCHEMA_VERSION, '1');
  assert.equal(LOG_PAGE_LIMIT, 64 * 1024);
});

test('GET /v1/health returns schemaVersion and api uptime', async () => {
  const worker = makeWorker({ tasks: [makeTask('task-1', 42, 'tfc-plans', 'completed')] });
  const startedAt = Date.now() - 5000;
  const server = createV1DiagnosticApi(worker, { startedAt });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status, body } = await fetchJson(server, '/v1/health');
    assert.equal(status, 200);
    assert.equal(body.schemaVersion, DIAGNOSTIC_SCHEMA_VERSION);
    assert.ok(body.sampledAt);
    assert.equal(body.api.startedAt, startedAt);
    assert.ok(body.api.uptimeSec >= 0);
    assert.ok(body.readiness.state);
    assert.ok(body.readiness.reason);
    assert.ok(typeof body.readiness.observedAt === 'number');
    assert.ok(body.queue);
    assert.ok(body.slots);
    assert.ok(body.tracker);
    assert.ok(body.updater);
    assert.ok(body.opencode);
    assert.ok(body.resources);
    assert.ok(!body.api.hostUptimeSec);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/health — 401 without token, 401 with wrong token', async () => {
  const worker = makeWorker({ tasks: [] });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const noToken = await fetch(`http://127.0.0.1:${port}/v1/health`);
    assert.equal(noToken.status, 401);
    const wrong = await fetch(`http://127.0.0.1:${port}/v1/health`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrong.status, 401);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /v1/health — 405 (read-only)', async () => {
  const worker = makeWorker({ tasks: [] });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/v1/health`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(res.status, 405);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/status returns limited snapshot', async () => {
  const worker = makeWorker({ tasks: [makeTask('task-1', 42, 'tfc-plans', 'running')] });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status, body } = await fetchJson(server, '/v1/status');
    assert.equal(status, 200);
    assert.equal(body.version, pkg.version);
    assert.equal(body.waiting, 0);
    assert.equal(body.running, 1);
    assert.ok(body.model);
    assert.ok(body.resources);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/workspace — no absolute paths, no remotes', async () => {
  const worker = makeWorker({ tasks: [] });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status, body } = await fetchJson(server, '/v1/workspace');
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.projects));
    for (const p of body.projects) {
      assert.ok(typeof p.name === 'string');
      assert.ok(typeof p.pathAvailable === 'boolean');
      assert.ok(typeof p.dirty === 'boolean' || p.dirty === 'unknown');
      assert.ok(!p.path);
      assert.ok(!p.remote);
      assert.ok(!p.env);
      assert.ok(!p.stdout);
    }
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/attempts/:id/:attempt/report — success attempt', async () => {
  const now = Date.now();
  const worker = makeWorker({
    tasks: [
      makeTask('task-ok', 42, 'tfc-plans', 'completed', [
        {
          outcome: 'completed',
          reason: null,
          error: null,
          result: { ok: true, commits: ['abc123'], branch: 'feat/x' },
          steps: 5,
          toolCalls: 10,
          sessionId: 'sess-1',
          lastUsefulStep: { stage: 'git', event: 'commit', detail: 'added files' },
          lastTool: { name: 'git', title: 'commit' },
          network: null,
          artifacts: [{ name: 'output.log', bytes: 100, at: now }],
          release: { checks: ['lint'], delivery: 'tracker' },
        },
      ]),
    ],
  });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status, body } = await fetchJson(server, '/v1/attempts/task-ok/1/report');
    assert.equal(status, 200);
    assert.equal(body.schemaVersion, DIAGNOSTIC_SCHEMA_VERSION);
    assert.ok(body.generatedAt);
    assert.equal(body.task.devId, 42);
    assert.equal(body.task.status, 'completed');
    assert.equal(body.attempt.number, 1);
    assert.equal(body.attempt.outcome, 'completed');
    assert.equal(body.attempt.completion, 'late');
    assert.equal(body.attempt.result.ok, true);
    assert.equal(body.attempt.result.commits[0], 'abc123');
    assert.equal(body.attempt.worktree, null);
    assert.equal(body.loop, null);
    assert.ok(Array.isArray(body.worktrees));
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/attempts/:id/:attempt/report — failed and caveat attempts', async () => {
  const worker = makeWorker({
    tasks: [
      makeTask('task-fail', 43, 'tfc-plans', 'failed', [
        { outcome: 'failed', reason: 'timeout', error: 'Таймаут', result: { error: 'boom' } },
      ]),
      makeTask('task-caveat', 44, 'tfc-plans', 'completed', [
        { outcome: 'completed', result: { warning: 'не всё feito', completionKind: 'warning' } },
      ]),
      makeTask('task-unknown', 45, 'tfc-plans', 'running', [{ outcome: null, result: null }]),
    ],
  });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const fail = await fetch(`${base}/v1/attempts/task-fail/1/report`, {
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(fail.status, 200);
    const failBody = await fail.json();
    assert.equal(failBody.attempt.completion, 'failed');

    const caveat = await fetch(`${base}/v1/attempts/task-caveat/1/report`, {
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(caveat.status, 200);
    const caveatBody = await caveat.json();
    assert.equal(caveatBody.attempt.completion, 'caveat');

    const unknown = await fetch(`${base}/v1/attempts/task-unknown/1/report`, {
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(unknown.status, 200);
    const unknownBody = await unknown.json();
    assert.equal(unknownBody.attempt.completion, 'unknown');
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/attempts/:id/:attempt/report — 404 for missing task/attempt', async () => {
  const worker = makeWorker({ tasks: [makeTask('task-1', 42, 'tfc-plans', 'completed', [{ outcome: 'completed' }])] });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const missingTask = await fetch(`${base}/v1/attempts/nope/1/report`, {
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(missingTask.status, 404);
    const missingAttempt = await fetch(`${base}/v1/attempts/task-1/99/report`, {
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(missingAttempt.status, 404);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/attempts/:id/:attempt/logs — redaction of secrets', async () => {
  const secret = 'nvapi-abcdefghijklmnopqrstuvwxyz';
  const worker = makeWorker({
    tasks: [makeTask('task-1', 42, 'tfc-plans', 'completed', [{ outcome: 'completed' }])],
    token: 'test-token-123456789012345678901234567890',
  });
  worker.config.v1Diagnostic.redactSecrets = [secret];
  worker.setLogs('task-1', `всё чисто\n${secret}\nконец\n`);
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status, body } = await fetchJson(server, '/v1/attempts/task-1/1/logs');
    assert.equal(status, 200);
    assert.equal(body.schemaVersion, DIAGNOSTIC_SCHEMA_VERSION);
    assert.equal(body.stream, 'output');
    assert.ok(!body.text.includes(secret));
    assert.ok(body.text.includes('всё чисто'));
    assert.ok(body.text.includes('конец'));
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/attempts/:id/:attempt/logs — cursor, limit, 64 KiB cap', async () => {
  const longText = 'x'.repeat(200000) + '\n';
  const worker = makeWorker({
    tasks: [makeTask('task-1', 42, 'tfc-plans', 'completed', [{ outcome: 'completed' }])],
  });
  worker.setLogs('task-1', longText);
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status, body } = await fetchJson(server, '/v1/attempts/task-1/1/logs?limit=1000000');
    assert.equal(status, 200);
    assert.ok(body.text.length <= LOG_PAGE_LIMIT);
    assert.equal(body.offset, 0);
    assert.ok(typeof body.next === 'number');
    assert.ok(typeof body.size === 'number');
    const { status: s2, body: body2 } = await fetchJson(
      server,
      `/v1/attempts/task-1/1/logs?offset=${body.next}&limit=1000`,
    );
    assert.equal(s2, 200);
    assert.equal(body2.offset, body.next);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/attempts/:id/:attempt/logs — invalid stream rejected', async () => {
  const worker = makeWorker({
    tasks: [makeTask('task-1', 42, 'tfc-plans', 'completed', [{ outcome: 'completed' }])],
  });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status } = await fetchJson(server, '/v1/attempts/task-1/1/logs?stream=raw');
    assert.equal(status, 400);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GET /v1/attempts/:id/:attempt/archive — 404 when no attempt dir', async () => {
  const worker = makeWorker({ tasks: [makeTask('task-1', 42, 'tfc-plans', 'completed')] });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status } = await fetchJson(server, '/v1/attempts/task-1/1/archive');
    assert.equal(status, 404);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('v1 API — unknown path returns 404, legacy routes not exposed', async () => {
  const worker = makeWorker({ tasks: [] });
  const server = createV1DiagnosticApi(worker, { startedAt: Date.now() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const unknown = await fetch(`${base}/v1/unknown`, {
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(unknown.status, 404);
    const legacy = await fetch(`${base}/tasks`, {
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(legacy.status, 404);
    const run = await fetch(`${base}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${worker.config.token}` },
    });
    assert.equal(run.status, 405);
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('архив: только DTO, без чтения синтетических источников, прежние права и auth', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-1047-synthetic-'));
  const marker = 'SYNTHETIC_PRIVATE_MARKER_1047';
  const sources = [
    'output.log',
    'journal.jsonl',
    'tools.jsonl',
    'system.log',
    'progress.json',
    'usage.json',
    'result.json',
    'input.json',
    'prompt.txt',
    'base.txt',
    'ordinary-review.json',
    'ordinary-docs-review.md',
    'secret.env',
  ];
  for (const name of sources)
    fs.writeFileSync(
      path.join(dir, name),
      JSON.stringify({ steps: marker, token: marker, nested: { value: marker } }),
      { mode: 0o400 },
    );
  fs.unlinkSync(path.join(dir, 'progress.json'));
  fs.symlinkSync('secret.env', path.join(dir, 'progress.json'));
  fs.unlinkSync(path.join(dir, 'usage.json'));
  fs.linkSync(path.join(dir, 'secret.env'), path.join(dir, 'usage.json'));
  fs.symlinkSync('secret.env', path.join(dir, 'link'));
  fs.linkSync(path.join(dir, 'secret.env'), path.join(dir, 'hardlink'));
  fs.mkdirSync(path.join(dir, 'suspicious.json'));
  const before = sources.map((name) => {
    const stat = fs.statSync(path.join(dir, name));
    return [stat.mode, stat.size, stat.mtimeMs];
  });
  const task = makeTask('synthetic', 1047, 'fixture', 'completed', [
    { outcome: 'completed', dir, steps: 5, toolCalls: 2, result: { secret: marker }, error: marker },
  ]);
  const worker = makeWorker({ tasks: [task] });
  const queueBefore = JSON.stringify(task);
  const server = createV1DiagnosticApi(worker);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1/attempts/synthetic/1/archive`;
  const headers = { Authorization: `Bearer ${worker.config.token}` };
  const readFile = fs.readFileSync;
  let sourceReads = 0;
  try {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 405);
    fs.readFileSync = function (file, ...args) {
      if (String(file).startsWith(dir + path.sep)) {
        sourceReads++;
        throw new Error('Чтение источников запрещено');
      }
      return readFile.call(this, file, ...args);
    };
    for (let i = 0; i < 2; i++) {
      const response = await fetch(url, { headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const bytes = Buffer.from(await response.arrayBuffer());
      const manifest = JSON.parse(response.headers.get('x-diagnostic-manifest'));
      assert.equal(manifest.totalBytes, bytes.length);
      assert.ok(bytes.length <= 5 * 1024 * 1024);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.digest);
      assert.equal(response.headers.get('x-diagnostic-digest'), manifest.digest);
      assert.equal(manifest.payloadVersion, 1);
      assert.deepEqual(
        manifest.files.map((f) => f.name),
        ['diagnostic.json'],
      );
      const tar = gunzipSync(bytes);
      assert.ok(!tar.includes(Buffer.from(marker)));
      for (const name of sources) assert.ok(!tar.includes(Buffer.from(name)));
      const archive = path.join(os.tmpdir(), `ocw-1047-${process.pid}-${i}.tar.gz`);
      try {
        fs.writeFileSync(archive, bytes, { mode: 0o600, flag: 'wx' });
        assert.equal(execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim(), 'diagnostic.json');
        const content = execFileSync('tar', ['-xOzf', archive, 'diagnostic.json']);
        assert.equal(content.length, manifest.files[0].bytes);
        assert.equal(createHash('sha256').update(content).digest('hex'), manifest.files[0].digest);
        assert.deepEqual(JSON.parse(content), diagnosticArchiveDto(task.attempts[0]));
        const mode = parseInt(tar.subarray(100, 108).toString().replace(/\0/g, '').trim(), 8);
        assert.equal(mode, 0o600);
        assert.ok(tar.subarray(265, 329).every((byte) => byte === 0));
        assert.equal(parseInt(tar.subarray(108, 116).toString(), 8), 0);
        assert.equal(parseInt(tar.subarray(116, 124).toString(), 8), 0);
      } finally {
        fs.rmSync(archive, { force: true });
      }
    }
    assert.equal(sourceReads, 0);
    assert.equal(JSON.stringify(task), queueBefore);
    assert.deepEqual(
      sources.map((name) => {
        const stat = fs.statSync(path.join(dir, name));
        return [stat.mode, stat.size, stat.mtimeMs];
      }),
      before,
    );
  } finally {
    fs.readFileSync = readFile;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('DTO исключает неизвестные строки, структуры и сомнительные числа; лимит 5 MiB сохранён', () => {
  const dto = diagnosticArchiveDto({
    number: -1,
    startedAt: NaN,
    finishedAt: Infinity,
    steps: 'SECRET',
    toolCalls: {},
    activeMs: Number.MAX_SAFE_INTEGER + 1,
    outcome: 'SECRET',
    unknown: 'SECRET',
  });
  assert.deepEqual(dto, {
    schemaVersion: 1,
    outcome: null,
    number: null,
    startedAt: null,
    finishedAt: null,
    activeMs: null,
    steps: null,
    toolCalls: null,
  });
  assert.doesNotThrow(() => checkDiagnosticArchiveSize(5 * 1024 * 1024));
  assert.throws(
    () => checkDiagnosticArchiveSize(5 * 1024 * 1024 + 1),
    (e) => e.statusCode === 413,
  );
});
