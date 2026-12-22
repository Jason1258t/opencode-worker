/* Диагностический API v1 — сквозная приёмка (operator acceptance, tir A).
 * Обычный скрипт (ES module) с assert + console, без node:test.
 * Запуск: node test/v1-diagnostic-e2e.mjs
 * Выход: 0 — все проверки пройдены, 1 — любое падение.
 * Треッカー не подключён — только локальная очередь, как в serve.mjs
 * ("Без worker.env — только локальная очередь").
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import { createV1DiagnosticApi } from '../v1-diagnostic.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const LOG_PAGE_LIMIT = 64 * 1024;

// Фиктивные credentials (только для теста, никаких продовых ключей).
const TOKEN = 'e2e-acceptance-token-12345678901234567890ab'; // 38 символов, >= 32
const SECRET = 'nvapi-e2e-secret-1234567890abcdef'; // >= 8 символов, попадёт в redactSecrets

let pass = 0;
let fail = 0;
const failures = [];

function check(name, fn) {
  const result = fn();
  return new Promise((resolve) => {
    const settled = (err) => {
      if (err) {
        fail += 1;
        failures.push(`${name}: ${err.message}`);
        console.log(`FAIL: ${name} — ${err.message}`);
      } else {
        pass += 1;
        console.log(`PASS: ${name}`);
      }
      resolve();
    };
    if (result && typeof result.then === 'function') {
      result.then(
        () => settled(null),
        (err) => settled(err),
      );
    } else {
      settled(null);
    }
  });
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assertEqual(a, b, msg) {
  if (a !== b) throw new Error(`${msg}: ожидалось ${JSON.stringify(b)}, получено ${JSON.stringify(a)}`);
}

/* HTTP helpers */

async function fetchRaw(port, pathname, init = {}) {
  const headers = { ...init.headers };
  if (!headers.Authorization) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { ...init, headers });
  const body = await res.arrayBuffer();
  return { status: res.status, headers: res.headers, body: Buffer.from(body) };
}

async function fetchJson(port, pathname, init = {}) {
  const r = await fetchRaw(port, pathname, init);
  let parsed;
  try {
    parsed = JSON.parse(r.body.toString('utf8'));
  } catch {
    parsed = r.body.toString('utf8');
  }
  return { status: r.status, headers: r.headers, body: parsed, raw: r.body };
}

/* Фейковый worker (образец из test/v1-diagnostic.test.mjs) */

function makeWorker({ tasks = [], token = TOKEN, repo = path.join(os.tmpdir(), 'ocw-e2e-repo-nonexistent') } = {}) {
  const logsById = new Map();
  return {
    config: {
      v1Diagnostic: { enabled: true, port: 0, token, redactSecrets: [SECRET] },
      token,
      environmentFile: path.join(os.tmpdir(), 'ocw-e2e-env-nonexistent'),
      projects: { 'tfc-plans': { repo } },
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
  const now = Date.now();
  return {
    id,
    devId,
    project,
    status,
    error: null,
    createdAt: now - 10000,
    startedAt: status === 'running' || status === 'completed' ? now - 5000 : null,
    finishedAt: status === 'completed' || status === 'failed' ? now : null,
    loop: null,
    worktrees: [],
    attempts: attempts.map((a, i) => ({
      number: i + 1,
      ...a,
      startedAt: a.startedAt ?? now - 5000,
      finishedAt: a.outcome !== 'running' && a.outcome !== null ? a.startedAt + 1000 : null,
      activeMs: 1000,
      unit: `ocw-${id.slice(0, 8)}-${i + 1}`,
      branch: `feat/test-${i + 1}`,
      artifacts: a.artifacts ?? [],
    })),
  };
}

/* Секретно-путь-аудит: проверяет, что в тексте нет секресов и абсолютных путей. */
function auditNoSecretsOrPaths(label, text) {
  const problems = [];
  if (text.includes(TOKEN)) problems.push('токен v1Diagnostic');
  if (text.includes(SECRET)) problems.push('секрет redactSecrets');
  if (text.includes(os.tmpdir())) problems.push('путь os.tmpdir()');
  // Сырой абсолютный путь (Unix) — ищем похожие на /... или C:\...
  const absPath = /(?:^|[^A-Za-z0-9_/])\/(?:etc|var|usr|home|root|tmp|proc|sys|dev|opt|mnt|media|srv|run|boot)\//;
  if (absPath.test(text)) problems.push('абсолютный путь');
  if (problems.length) throw new Error(`${label}: найдены ${problems.join(', ')}`);
}

async function main() {
  const now = Date.now();
  let archiveDir;
  let gitRepo;
  let server;
  let port;

  // Каталог для архива попытки: allowlist-файлы + запрещённые.
  archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-e2e-archive-'));
  fs.writeFileSync(path.join(archiveDir, 'output.log'), 'строка лога из архива\n', { mode: 0o600 });
  fs.writeFileSync(path.join(archiveDir, 'progress.json'), '{"steps":5,"stage":"done"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(archiveDir, 'secret.env'), 'TOKEN=supersecret-do-not-leak\n', { mode: 0o600 });
  fs.symlinkSync('/etc/passwd', path.join(archiveDir, 'link-to-passwd'));

  // Временный git-репозиторий, чтобы workspace вернул worktrees (число).
  gitRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-e2e-git-'));
  const git = (...args) => execFileSync('git', args, { cwd: gitRepo, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'e2e@test.local');
  git('config', 'user.name', 'e2e');
  fs.writeFileSync(path.join(gitRepo, 'README.md'), '# test\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  const worker = makeWorker({
    repo: gitRepo,
    tasks: [
      // 1) completed с предупреждением -> completion 'caveat'
      makeTask('task-caveat', 42, 'tfc-plans', 'completed', [
        {
          outcome: 'completed',
          reason: null,
          error: null,
          result: { ok: true, warning: 'не всё feito', completionKind: 'warning' },
          steps: 5,
          toolCalls: 10,
          artifacts: [{ name: 'output.log', bytes: 120, at: now }],
        },
      ]),
      // 2) running (попытка в работе) -> completion 'unknown'
      makeTask('task-running', 43, 'tfc-plans', 'running', [
        {
          outcome: null,
          reason: null,
          error: null,
          result: null,
          steps: 2,
          toolCalls: 4,
          artifacts: [],
        },
      ]),
      // 3) completed без предупреждений -> completion 'late', с dir для архива
      makeTask('task-late', 44, 'tfc-plans', 'completed', [
        {
          outcome: 'completed',
          reason: null,
          error: null,
          result: { ok: true, commits: ['abc123'] },
          steps: 7,
          toolCalls: 12,
          artifacts: [{ name: 'output.log', bytes: 200, at: now }],
          dir: archiveDir,
        },
      ]),
      // 4) completed без taskAttempt.dir -> archive 404
      makeTask('task-nodir', 45, 'tfc-plans', 'completed', [
        {
          outcome: 'completed',
          reason: null,
          error: null,
          result: { ok: true },
          steps: 3,
          toolCalls: 6,
          artifacts: [{ name: 'output.log', bytes: 80, at: now }],
        },
      ]),
    ],
  });
  // Логи с секретом и не‑секретным текстом для попытки 1 задачи task-late.
  worker.setLogs('task-late', `начало сессии\n${SECRET}\nконец сессии\n`);

  const startedAt = Date.now() - 5000;
  server = createV1DiagnosticApi(worker, { startedAt });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  try {
    /* ---------- a) GET /v1/health ---------- */
    await check('a /v1/health', async () => {
      const { status, body } = await fetchJson(port, '/v1/health');
      assertEqual(status, 200, 'health status');
      assertEqual(body.schemaVersion, '1', 'health schemaVersion');
      assert(typeof body.sampledAt === 'number' && body.sampledAt > 0, 'health sampledAt');
      assertEqual(body.api.startedAt, startedAt, 'health api.startedAt');
      assert(typeof body.api.uptimeSec === 'number' && body.api.uptimeSec >= 0, 'health api.uptimeSec');
      assert(typeof body.readiness.state === 'string' && body.readiness.state, 'health readiness.state');
      assert(typeof body.readiness.reason === 'string' && body.readiness.reason, 'health readiness.reason');
      assert(typeof body.readiness.observedAt === 'number', 'health readiness.observedAt');
      assert(typeof body.queue.waiting === 'number', 'health queue.waiting');
      assert(typeof body.queue.running === 'number', 'health queue.running');
      assert(Array.isArray(body.slots), 'health slots');
      assertEqual(body.tracker.connected, false, 'health tracker.connected false');
      assertEqual(body.updater.enabled, false, 'health updater.enabled false');
      assert(typeof body.resources.mode === 'string', 'health resources.mode');
      assert(typeof body.resources.availableMiB === 'number', 'health resources.availableMiB');
      assert(typeof body.resources.checkedAt === 'number', 'health resources.checkedAt');
      assert(!Object.prototype.hasOwnProperty.call(body.api, 'hostUptimeSec'), 'health no hostUptimeSec');
      auditNoSecretsOrPaths('health', JSON.stringify(body));
    });

    /* ---------- b) GET /v1/status ---------- */
    await check('b /v1/status', async () => {
      const { status, body } = await fetchJson(port, '/v1/status');
      assertEqual(status, 200, 'status status');
      assertEqual(body.version, pkg.version, 'status version');
      assert(typeof body.waiting === 'number', 'status waiting');
      assert(typeof body.running === 'number', 'status running');
      assert(body.model && typeof body.model === 'object', 'status model');
      assert(body.resources && typeof body.resources === 'object', 'status resources');
      // Нет лишних полей от основного API: только ожидаемые ключи.
      const allowed = new Set(['version', 'paused', 'waiting', 'running', 'model', 'resources']);
      for (const k of Object.keys(body)) assert(allowed.has(k), `status лишнее поле ${k}`);
      auditNoSecretsOrPaths('status', JSON.stringify(body));
    });

    /* ---------- c) GET /v1/workspace ---------- */
    await check('c /v1/workspace', async () => {
      const { status, body } = await fetchJson(port, '/v1/workspace');
      assertEqual(status, 200, 'workspace status');
      assert(Array.isArray(body.projects), 'workspace projects array');
      for (const p of body.projects) {
        assert(typeof p.name === 'string', 'workspace project name');
        assert(typeof p.pathAvailable === 'boolean', 'workspace project pathAvailable boolean');
        assert(typeof p.dirty === 'boolean' || p.dirty === 'unknown', 'workspace project dirty');
        assert(typeof p.worktrees === 'number', 'workspace project worktrees number');
        assert(p.disk === null || typeof p.disk === 'object', 'workspace project disk');
        assert(!Object.prototype.hasOwnProperty.call(p, 'path'), 'workspace no path');
        assert(!Object.prototype.hasOwnProperty.call(p, 'remote'), 'workspace no remote');
        assert(!Object.prototype.hasOwnProperty.call(p, 'env'), 'workspace no env');
        assert(!Object.prototype.hasOwnProperty.call(p, 'stdout'), 'workspace no stdout');
      }
      auditNoSecretsOrPaths('workspace', JSON.stringify(body));
    });

    /* ---------- d) GET /v1/attempts/:id/1/report ---------- */
    await check('d report task-caveat completion caveat', async () => {
      const { status, body } = await fetchJson(port, '/v1/attempts/task-caveat/1/report');
      assertEqual(status, 200, 'report caveat status');
      assertEqual(body.schemaVersion, '1', 'report caveat schemaVersion');
      assertEqual(body.task.devId, 42, 'report caveat devId');
      assertEqual(body.task.project, 'tfc-plans', 'report caveat project');
      assertEqual(body.task.status, 'completed', 'report caveat status');
      assertEqual(body.attempt.number, 1, 'report caveat attempt.number');
      assertEqual(body.attempt.outcome, 'completed', 'report caveat outcome');
      assertEqual(body.attempt.completion, 'caveat', 'report caveat completion');
      assert(body.attempt.worktree === null, 'report caveat worktree null');
      assert(Array.isArray(body.worktrees), 'report caveat worktrees array');
      assert(body.loop === null, 'report caveat loop null');
      // Result очищен: нет raw отчёта, нет абсолютных путей, нет ключей.
      const resText = JSON.stringify(body.attempt.result);
      assert(!resText.includes(SECRET), 'report caveat no secret in result');
      assert(!resText.includes(os.tmpdir()), 'report caveat no tmpdir in result');
    });
    await check('d report task-late completion late', async () => {
      const { status, body } = await fetchJson(port, '/v1/attempts/task-late/1/report');
      assertEqual(status, 200, 'report late status');
      assertEqual(body.attempt.completion, 'late', 'report late completion');
    });
    await check('d report task-running completion unknown', async () => {
      const { status, body } = await fetchJson(port, '/v1/attempts/task-running/1/report');
      assertEqual(status, 200, 'report running status');
      assertEqual(body.attempt.completion, 'unknown', 'report running completion');
    });

    /* ---------- e) GET /v1/attempts/:id/1/logs ---------- */
    await check('e logs task-late redaction + cursor', async () => {
      const { status, body } = await fetchJson(port, '/v1/attempts/task-late/1/logs');
      assertEqual(status, 200, 'logs status');
      assertEqual(body.schemaVersion, '1', 'logs schemaVersion');
      assertEqual(body.stream, 'output', 'logs stream');
      assert(!body.text.includes(SECRET), 'logs secret redacted');
      assert(body.text.includes('начало сессии'), 'logs non-secret present');
      assert(body.text.includes('конец сессии'), 'logs non-secret present');
      assert(typeof body.cursor === 'number' || typeof body.offset === 'number', 'logs cursor/offset');
      assert(typeof body.next === 'number', 'logs next');
      assert(typeof body.size === 'number', 'logs size');
      assert(typeof body.lines === 'number', 'logs lines');
      auditNoSecretsOrPaths('logs', body.text);
    });
    await check('e logs limit 64 KiB cap', async () => {
      const longText = 'x'.repeat(200000) + '\n';
      worker.setLogs('task-late', longText);
      const { status, body } = await fetchJson(port, '/v1/attempts/task-late/1/logs?limit=1000000');
      assertEqual(status, 200, 'logs limit status');
      assert(body.text.length <= LOG_PAGE_LIMIT, `logs text <= ${LOG_PAGE_LIMIT}`);
      assertEqual(body.offset, 0, 'logs limit offset 0');
      assert(typeof body.next === 'number', 'logs limit next number');
      assert(typeof body.size === 'number', 'logs limit size number');
      // Пагинация по next.
      const { status: s2, body: body2 } = await fetchJson(
        port,
        `/v1/attempts/task-late/1/logs?offset=${body.next}&limit=1000`,
      );
      assertEqual(s2, 200, 'logs next status');
      assertEqual(body2.offset, body.next, 'logs next offset');
    });
    await check('e logs stream=raw -> 400', async () => {
      const { status } = await fetchJson(port, '/v1/attempts/task-late/1/logs?stream=raw');
      assertEqual(status, 400, 'logs raw 400');
    });

    /* ---------- f) GET /v1/attempts/:id/1/archive ---------- */
    await check('f archive task-late 200 gzip + manifest + allowlist', async () => {
      const r = await fetchRaw(port, '/v1/attempts/task-late/1/archive');
      assertEqual(r.status, 200, 'archive status');
      assertEqual(r.headers.get('content-type'), 'application/gzip', 'archive content-type');
      assert(r.headers.get('x-diagnostic-digest'), 'archive x-diagnostic-digest present');
      const manifestRaw = r.headers.get('x-diagnostic-manifest');
      assert(manifestRaw, 'archive x-diagnostic-manifest present');
      const manifest = JSON.parse(manifestRaw);
      assertEqual(manifest.schemaVersion, '1', 'archive manifest schemaVersion');
      assert(typeof manifest.generatedAt === 'number', 'archive manifest generatedAt');
      assertEqual(manifest.format, 'application/gzip', 'archive manifest format');
      assert(typeof manifest.totalBytes === 'number', 'archive manifest totalBytes');
      assert(typeof manifest.digest === 'string', 'archive manifest digest');
      assert(Array.isArray(manifest.files), 'archive manifest files array');
      const fileNames = manifest.files.map((f) => f.name);
      assert(!fileNames.includes('output.log'), 'archive excludes raw output.log');
      assertEqual(fileNames.join(','), 'diagnostic.json', 'archive contains DTO only');
      assert(!fileNames.includes('secret.env'), 'archive excludes secret.env');
      assert(!fileNames.includes('link-to-passwd'), 'archive excludes symlink');
      // Временный архив удаляется: сервер должен отвечать на следующий запрос.
      const r2 = await fetchRaw(port, '/v1/attempts/task-late/1/archive');
      assertEqual(r2.status, 200, 'archive repeat after cleanup');
      // Архив не содержит секресов и имён запрещённых файлов (распаковываем gzip).
      const gunzipped = zlib.gunzipSync(r.body);
      const gunzippedText = gunzipped.toString('utf8');
      assert(!gunzippedText.includes(SECRET), 'archive gunzipped no secret');
      assert(!gunzippedText.includes('supersecret-do-not-leak'), 'archive gunzipped no secret.env content');
      assert(!gunzippedText.includes('secret.env'), 'archive gunzipped no secret.env name');
      assert(!gunzippedText.includes('link-to-passwd'), 'archive gunzipped no symlink name');
    });
    await check('f archive task-nodir -> 404', async () => {
      const { status } = await fetchRaw(port, '/v1/attempts/task-nodir/1/archive');
      assertEqual(status, 404, 'archive nodir 404');
    });

    /* ---------- g) Protection ---------- */
    await check('g no token -> 401', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/health`);
      assertEqual(res.status, 401, 'no token 401');
    });
    await check('g wrong token -> 401', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/health`, {
        headers: { Authorization: 'Bearer wrong-token-0123456789abcdef0123456789ab' },
      });
      assertEqual(res.status, 401, 'wrong token 401');
    });
    await check('g POST /v1/health -> 405', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/health`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assertEqual(res.status, 405, 'POST 405');
    });
    await check('g GET /v1/unknown -> 404', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/unknown`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assertEqual(res.status, 404, 'unknown 404');
    });
    await check('g GET /run -> 404', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/run`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assertEqual(res.status, 404, 'GET /run 404');
    });
    await check('g GET /tasks -> 404', async () => {
      const res = await fetch(`http://127.0.0.1:${port}/tasks`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      assertEqual(res.status, 404, 'GET /tasks 404');
    });

    /* ---------- h) No secrets / raw absolute paths in any response ---------- */
    await check('h no secrets in health/status/workspace/reports/logs', async () => {
      const endpoints = [
        '/v1/health',
        '/v1/status',
        '/v1/workspace',
        '/v1/attempts/task-caveat/1/report',
        '/v1/attempts/task-late/1/report',
        '/v1/attempts/task-running/1/report',
        '/v1/attempts/task-late/1/logs',
      ];
      for (const ep of endpoints) {
        const { status, body, raw } = await fetchJson(port, ep);
        assertEqual(status, 200, `${ep} status`);
        auditNoSecretsOrPaths(`h ${ep}`, JSON.stringify(body));
        auditNoSecretsOrPaths(`h ${ep} raw`, raw.toString('utf8'));
      }
    });

    // Итог
    console.log(`\nИтог: пройдено ${pass}, упало ${fail}.`);
    if (fail === 0) {
      console.log('Все проверки пройдены');
      process.exit(0);
    } else {
      console.log('Список падений:');
      for (const f of failures) console.log(`  - ${f}`);
      process.exit(1);
    }
  } finally {
    server.close();
    await new Promise((resolve) => server.close(resolve));
    // Удаляем временный архивный каталог и git-репозиторий.
    try {
      fs.rmSync(archiveDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(gitRepo, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

main().catch((e) => {
  console.error(`Необработанная ошибка: ${e.message}`);
  process.exit(1);
});
