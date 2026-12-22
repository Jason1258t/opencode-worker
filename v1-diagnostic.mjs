import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual, createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { run } from './process.mjs';
import { workerVersion, readRevisionFile } from './worker.mjs';
import { providerOfModel } from './model-picker.mjs';
import { redactStream } from './stream-redaction.mjs';

/** Схема DTO диагностического API v1. */
export const DIAGNOSTIC_SCHEMA_VERSION = '1';

/** Лимит постраничного чтения логов (64 KiB). */
export const LOG_PAGE_LIMIT = 64 * 1024;
/** Лимит архива (5 MiB). */
const ARCHIVE_LIMIT = 5 * 1024 * 1024;

/** Разрешённые диагностические потоки попытки. */
const DIAG_STREAMS = new Set(['output', 'journal', 'tools', 'system']);

/** Минимальный DTO: никаких строк, путей или содержимого файлов попытки. */
export function diagnosticArchiveDto(attempt) {
  const counter = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  return {
    schemaVersion: 1,
    outcome: ['completed', 'failed', 'cancelled', 'running'].includes(attempt.outcome) ? attempt.outcome : null,
    number: counter(attempt.number),
    startedAt: counter(attempt.startedAt),
    finishedAt: counter(attempt.finishedAt),
    activeMs: counter(attempt.activeMs),
    steps: counter(attempt.steps),
    toolCalls: counter(attempt.toolCalls),
  };
}

/** Лимит применяется и до сжатия, и к готовому архиву. */
export function checkDiagnosticArchiveSize(bytes) {
  if (bytes > ARCHIVE_LIMIT) throw Object.assign(new Error('Архив превышает лимит 5 MiB'), { statusCode: 413 });
}

/** Ключи, которые никогда не попадают в отчёт/архив. */
const SENSITIVE_KEYS = new Set([
  'token',
  'password',
  'secret',
  'key',
  'apiKey',
  'apikey',
  'privateKey',
  'credentials',
  'credential',
  'auth',
  'authorization',
  'cookie',
  'session',
]);

/** Ограничение одновременных запросов к диагностике. */
const MAX_CONCURRENT = 16;

/** Данные ресурсов считаются устаревшими, если не обновлялись свыше минуты. */
const RESOURCE_STALE_MS = 60000;

/** Таймаут команд git (только чтение ревизии/рабочих деревьев, без fetch/push/cleanup). */
const GIT_TIMEOUT_MS = 5000;
/** Таймаут измерения места на диске (df). */
const DISK_TIMEOUT_MS = 5000;

function authorised(header, token) {
  const actual = Buffer.from(header ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function reply(res, code, value) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

function shortId(value) {
  return typeof value === 'string' && value ? value.slice(0, 8) : null;
}

/** Команды git только для наблюдения: без fetch/push/cleanup и без записи в репозиторий. */
async function gitText(repo, args) {
  try {
    const result = await run('git', ['-C', repo, ...args], { timeout: GIT_TIMEOUT_MS, allowFailure: true });
    if (result.code !== 0) return null;
    return result.stdout.trim();
  } catch {
    return null;
  }
}

async function diskSnapshot(target) {
  try {
    const result = await run('df', ['--output=avail,size,used', target], {
      timeout: DISK_TIMEOUT_MS,
      allowFailure: true,
    });
    if (result.code !== 0) return null;
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    const values = lines[lines.length - 1]?.split(/\s+/).map(Number) ?? [];
    if (values.length !== 3 || values.some((value) => !Number.isFinite(value) || value < 0)) return null;
    const [available, size, used] = values;
    return {
      availableMiB: Math.round(available / 1024),
      sizeMiB: Math.round(size / 1024),
      usedMiB: Math.round(used / 1024),
    };
  } catch {
    return null;
  }
}

async function projectSnapshot(repo) {
  let pathAvailable = false;
  try {
    fs.accessSync(repo, fs.constants.R_OK);
    pathAvailable = true;
  } catch {
    pathAvailable = false;
  }
  let revision = null;
  let dirty = 'unknown';
  let worktrees = null;
  let disk = null;
  if (pathAvailable) {
    try {
      const rev = await gitText(repo, ['rev-parse', '--short', 'HEAD']);
      revision = rev ?? null;
    } catch {
      revision = null;
    }
    try {
      const status = await gitText(repo, ['status', '--porcelain']);
      dirty = status === null ? 'unknown' : status === '' ? false : true;
    } catch {
      dirty = 'unknown';
    }
    try {
      const list = await gitText(repo, ['worktree', 'list']);
      worktrees = list === null ? null : list.split('\n').filter(Boolean).length;
    } catch {
      worktrees = null;
    }
    try {
      disk = await diskSnapshot(repo);
    } catch {
      disk = null;
    }
  }
  return { revision, dirty, worktrees, pathAvailable, disk };
}

function computeReadiness({ now, worker, paused, resources }) {
  if (worker.stopping) return { state: 'unavailable', reason: 'stopping', observedAt: now };
  if (worker.error) return { state: 'degraded', reason: 'worker-error', observedAt: now };
  if (paused) return { state: 'degraded', reason: 'paused', observedAt: now };
  if (worker.syncError) return { state: 'degraded', reason: 'tracker-error', observedAt: now };
  if (resources && resources.mode === 'critical')
    return { state: 'degraded', reason: 'resources-critical', observedAt: now };
  if (worker.model.checking) return { state: 'stale', reason: 'model-checking', observedAt: now };
  const checked = resources && resources.checkedAt;
  if (!checked || now - checked > RESOURCE_STALE_MS)
    return { state: 'stale', reason: 'resources-stale', observedAt: now };
  if (resources && resources.mode === 'unknown')
    return { state: 'unknown', reason: 'resources-unknown', observedAt: now };
  return { state: 'ok', reason: 'ok', observedAt: now };
}

export function createV1DiagnosticApi(worker, { startedAt = Date.now() } = {}) {
  const config = worker.config;
  const v1 = config.v1Diagnostic || {};
  const token = typeof v1.token === 'string' ? v1.token : '';
  let active = 0;

  const tasksSnapshot = () => {
    const tasks = worker.store.list();
    const running = tasks.filter((task) => task.status === 'running');
    const waiting = tasks.filter((task) => ['pending', 'blocked'].includes(task.status)).length;
    return { tasks, running, waiting };
  };

  const health = async () => {
    const now = Date.now();
    const { running, waiting } = tasksSnapshot();
    const resources = worker.resources() ?? {};
    const paused = worker.store.paused() || Boolean(worker.model.waiting);
    const slots = running.map((task) => {
      const attempt = task.attempts.at(-1);
      return {
        id: shortId(task.id),
        provider: worker.taskProvider(task),
        ...(attempt
          ? {
              attempt: { number: attempt.number, startedAt: attempt.startedAt ?? null, branch: attempt.branch ?? null },
            }
          : {}),
      };
    });
    return {
      schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
      sampledAt: now,
      workerRevision: readRevisionFile(),
      version: workerVersion(),
      api: { uptimeSec: Math.max(0, (now - startedAt) / 1000), startedAt },
      readiness: computeReadiness({ now, worker, paused, resources }),
      paused,
      queue: { waiting, running: running.length },
      slots,
      tracker: { connected: Boolean(worker.tracker), error: worker.syncError ?? null },
      updater: worker.workerUpdateState ? worker.workerUpdateState() : { enabled: false },
      opencode: {
        configured: Boolean(config.opencode && String(config.opencode).trim()),
        source: config.modelSource,
        model: config.model || null,
        waiting: Boolean(worker.model.waiting),
        checking: Boolean(worker.model.checking),
        checkedAt: worker.model.checkedAt || null,
      },
      resources: {
        reason: resources.reason || null,
        mode: resources.mode || 'unknown',
        availableMiB: resources.availableMiB ?? null,
        memoryPsi: resources.memoryPsi ?? null,
        swapFreeMiB: resources.swapFreeMiB ?? null,
        checkedAt: resources.checkedAt || null,
      },
    };
  };

  const status = () => {
    const { running, waiting } = tasksSnapshot();
    const resources = worker.resources() ?? {};
    return {
      version: workerVersion(),
      paused: worker.store.paused() || Boolean(worker.model.waiting),
      waiting,
      running: running.length,
      model: {
        model: config.model || null,
        provider: providerOfModel(config.model),
        source: config.modelSource,
        waiting: Boolean(worker.model.waiting),
        checking: Boolean(worker.model.checking),
        checkedAt: worker.model.checkedAt || null,
      },
      resources: {
        reason: resources.reason || null,
        mode: resources.mode || 'unknown',
        availableMiB: resources.availableMiB ?? null,
        checkedAt: resources.checkedAt || null,
      },
    };
  };

  const workspace = async () => {
    const projects = [];
    for (const [name, project] of Object.entries(config.projects ?? {})) {
      const snapshot = await projectSnapshot(path.isAbsolute(project.repo) ? project.repo : path.resolve(project.repo));
      projects.push({ name, ...snapshot });
    }
    return { projects };
  };

  /** Собрать потенциальные секреты из конфига и окружения для redaction. */
  function collectSecrets() {
    const secrets = new Set();
    const config = worker.config;
    const add = (value) => {
      if (typeof value === 'string' && value.length >= 8) secrets.add(value);
    };
    add(config.token);
    add(config.opencode);
    const extra = config.v1Diagnostic?.redactSecrets;
    if (Array.isArray(extra)) {
      for (const value of extra) {
        if (typeof value === 'string' && value.length >= 8) secrets.add(value);
      }
    }
    try {
      const raw = fs.readFileSync(config.environmentFile ?? '', 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^([A-Z_][A-Z_0-9]*)=(.*)$/);
        if (m) add(m[2].replace(/^["']|["']$/g, ''));
      }
    } catch {
      /* окружения нет — секреты из него не собираем */
    }
    return [...secrets];
  }

  /** Проверить, что значение не содержит Secrets и не является объектом конфига/окружения. */
  function sanitizeValue(value, depth = 0) {
    if (depth > 3) return '<усечено>';
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
      if (value.length > 4000) return value.slice(0, 4000) + '…';
      return value;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map((v) => sanitizeValue(v, depth + 1));
    if (typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        const key = String(k).toLowerCase();
        if (SENSITIVE_KEYS.has(key)) {
          out[k] = '<скрыто>';
        } else {
          out[k] = sanitizeValue(v, depth + 1);
        }
      }
      return out;
    }
    return String(value);
  }

  /** Очистить result попытки: без сырого отчёта, конфигов, абсолютных путей, ключей и персональных полей. */
  function sanitizeResult(result) {
    if (!result || typeof result !== 'object') return result;
    const out = {};
    for (const [k, v] of Object.entries(result)) {
      const key = String(k).toLowerCase();
      if (SENSITIVE_KEYS.has(key)) {
        out[k] = '<скрыто>';
        continue;
      }
      if (['path', 'dir', 'worktree', 'repo', 'file', 'stdout', 'stderr', 'command', 'env', 'config'].includes(key)) {
        if (typeof v === 'string') out[k] = '<скрыто>';
        else out[k] = sanitizeValue(v);
        continue;
      }
      out[k] = sanitizeValue(v);
    }
    return out;
  }

  /** Определить тип завершения отчёта. */
  function completionKind(attempt, result) {
    if (attempt.outcome === 'failed' || attempt.error) return 'failed';
    if (attempt.outcome === null || attempt.outcome === 'running') return 'unknown';
    if (result?.warning || ['handoff', 'blocked', 'warning'].includes(result?.completionKind)) return 'caveat';
    return 'late';
  }

  /** Получить запись попытки по номеру (1-индекс). */
  function getAttempt(task, number) {
    const index = number === null || number === undefined ? task.attempts.length - 1 : Number(number) - 1;
    const attempt = task.attempts[index];
    if (!attempt) return null;
    return attempt;
  }

  /** Сформировать типографированный отчёт по попытке. */
  function buildReport(task, attemptNumber) {
    const attempt = getAttempt(task, attemptNumber);
    if (!attempt) return null;
    const result = attempt.result ?? null;
    return {
      schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
      generatedAt: Date.now(),
      task: {
        id: shortId(task.id),
        devId: task.devId,
        project: task.project,
        status: task.status,
        error: task.error ?? null,
        createdAt: task.createdAt ?? null,
        startedAt: task.startedAt ?? null,
        finishedAt: task.finishedAt ?? null,
      },
      attempt: {
        number: attempt.number,
        unit: attempt.unit ?? null,
        branch: attempt.branch ?? null,
        worktree: null, // абсолютные пути не публикуем
        startedAt: attempt.startedAt ?? null,
        finishedAt: attempt.finishedAt ?? null,
        durationMs: attempt.startedAt && attempt.finishedAt ? attempt.finishedAt - attempt.startedAt : null,
        activeMs: Math.round(attempt.activeMs ?? 0),
        outcome: attempt.outcome ?? null,
        reason: attempt.reason ?? null,
        error: attempt.error ?? null,
        result: sanitizeResult(result),
        completion: completionKind(attempt, result),
        steps: attempt.steps ?? null,
        toolCalls: attempt.toolCalls ?? null,
        sessionId: attempt.sessionId ?? null,
        lastUsefulStep: attempt.lastUsefulStep ?? null,
        lastTool: attempt.lastTool ?? null,
        network: attempt.network ?? null,
        artifacts: (attempt.artifacts ?? []).map((a) => ({ name: a.name, bytes: a.bytes, at: a.at })),
        release: attempt.release ?? null,
        recovery: attempt.recovery ?? null,
        cleanup: attempt.cleanup ?? null,
      },
      loop: task.loop ?? null,
      worktrees: (task.worktrees ?? []).map((w) => ({
        project: w.project,
        branch: w.branch ?? null,
        head: w.head ?? null,
      })),
    };
  }

  /** Сформировать ответ логов с redaction и пагинацией. */
  async function buildLogs(worker, id, { attempt = null, offset = 0, limit = LOG_PAGE_LIMIT, stream = 'output' } = {}) {
    if (!DIAG_STREAMS.has(stream)) throw Object.assign(new Error('Недопустимый поток'), { statusCode: 400 });
    const pageLimit = Math.max(1, Math.min(Number(limit) || LOG_PAGE_LIMIT, LOG_PAGE_LIMIT));
    const raw = worker.logs(id, {
      attempt: attempt === null || attempt === undefined ? null : Number(attempt),
      offset: Number(offset) || 0,
      limit: pageLimit,
      stream,
    });
    const secrets = collectSecrets();
    let text = redactStream(raw.text, (t) => t, secrets, raw.complete);
    // Защита: полные секреты, оставшиеся в середине прочитанного текста, скрываем явно.
    for (const secret of secrets) {
      if (secret) text = text.split(secret).join('<скрыто>');
    }
    const truncated = !raw.complete || text.length !== raw.text.length;
    return {
      schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
      stream,
      attempt: raw.attempt ?? null,
      offset: raw.offset,
      next: raw.next,
      size: raw.size,
      complete: raw.complete && !truncated,
      truncated,
      text,
      lines: raw.lines ?? 0,
    };
  }

  /** Единственный tar entry создаётся в памяти, без путей и метаданных владельца хоста. */
  function buildArchive(attempt) {
    const content = Buffer.from(JSON.stringify(diagnosticArchiveDto(attempt)) + '\n');
    checkDiagnosticArchiveSize(content.length);
    const name = 'diagnostic.json';
    const header = Buffer.alloc(512);
    const octal = (value, offset, length) =>
      header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
    header.write(name);
    octal(0o600, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(content.length, 124, 12);
    octal(0, 136, 12);
    header.fill(0x20, 148, 156);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
    const tar = Buffer.concat([header, content, padding, Buffer.alloc(1024)]);
    checkDiagnosticArchiveSize(tar.length);
    const body = gzipSync(tar);
    checkDiagnosticArchiveSize(body.length);
    const digest = createHash('sha256').update(body).digest('hex');
    const manifest = {
      schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
      generatedAt: Date.now(),
      format: 'application/gzip',
      totalBytes: body.length,
      digest,
      payloadVersion: 1,
      files: [{ name, bytes: content.length, at: 0, digest: createHash('sha256').update(content).digest('hex') }],
    };
    return { body, manifest };
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!authorised(req.headers.authorization, token)) return reply(res, 401, { error: 'Нужен Bearer token' });
    if (req.method !== 'GET') return reply(res, 405, { error: 'Только GET' });
    if (active >= MAX_CONCURRENT) return reply(res, 503, { error: 'Слишком много одновременных запросов' });
    active += 1;
    try {
      const url = new URL(req.url, 'http://localhost');
      switch (url.pathname) {
        case '/v1/health':
          return reply(res, 200, await health());
        case '/v1/status':
          return reply(res, 200, status());
        case '/v1/workspace':
          return reply(res, 200, await workspace());
        default: {
          const m = /^\/v1\/attempts\/([^/]+)\/(\d+)\/(report|logs|archive)$/.exec(url.pathname);
          if (!m) return reply(res, 404, { error: 'Маршрут не найден' });
          const [, queueId, attemptNumber, kind] = m;
          let task;
          try {
            task = worker.store.get(queueId);
          } catch {
            return reply(res, 404, { error: 'Задача не найдена' });
          }
          const attempt = Number(attemptNumber);
          if (!Number.isFinite(attempt) || attempt < 1 || attempt > (task.attempts?.length ?? 0)) {
            return reply(res, 404, { error: 'Попытка не найдена' });
          }
          try {
            if (kind === 'report') {
              const report = buildReport(task, attempt);
              return reply(res, 200, report ?? { error: 'Попытка не найдена' });
            }
            if (kind === 'logs') {
              const offset = Number(url.searchParams.get('offset') ?? 0);
              const limit = Number(url.searchParams.get('limit') ?? LOG_PAGE_LIMIT);
              const stream = url.searchParams.get('stream') ?? 'output';
              const logs = await buildLogs(worker, queueId, { attempt, offset, limit, stream });
              return reply(res, 200, logs);
            }
            if (kind === 'archive') {
              const taskAttempt = getAttempt(task, attempt);
              if (!taskAttempt || !taskAttempt.dir) {
                return reply(res, 404, { error: 'Каталог попытки не найден' });
              }
              const built = buildArchive(taskAttempt);
              res.writeHead(200, {
                'Content-Type': 'application/gzip',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Diagnostic-Manifest': JSON.stringify(built.manifest),
                'X-Diagnostic-Digest': built.manifest.digest,
              });
              return res.end(built.body);
            }
          } catch (e) {
            const status = e.statusCode ?? 500;
            return reply(res, status, { error: e.message || 'Внутренняя ошибка диагностики' });
          }
          return reply(res, 404, { error: 'Маршрут не найден' });
        }
      }
    } catch {
      return reply(res, 500, { error: 'Внутренняя ошибка диагностики' });
    } finally {
      active -= 1;
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.timeout = 120000;
  return server;
}
