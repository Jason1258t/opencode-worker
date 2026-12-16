/**
 * Шлюз выполнения бенчей (подзадача 3).
 * Контракт run/cancel/status/result с таймаутом, валидацией схемы,
 * ограничением ресурсов/сети и изоляцией от рабочего worktree и секретов.
 * Нет зависимостей — только встроенные модули Node.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const RUNNER = path.join(path.dirname(new URL(import.meta.url).pathname), 'gateway-runner.mjs');

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_OUTPUT_MAX = 1024 * 1024;

const SECRET_EXACT = Object.freeze(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GITLAB_TOKEN', 'HF_TOKEN']);
const SECRET_PATTERNS = Object.freeze(['api_key', 'token', 'secret', 'password', 'credential']);

/** Является ли имя переменной окружения секретным. */
function isSecretKey(key) {
  if (SECRET_EXACT.includes(key)) return true;
  const lower = key.toLowerCase();
  return SECRET_PATTERNS.some((pattern) => lower.includes(pattern));
}

/** Очистить окружение дочернего процесса от секретов и лишнего. */
function sanitizeEnv(env = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (isSecretKey(key)) continue;
    clean[key] = String(value);
  }
  if (!clean.PATH) clean.PATH = '/usr/bin:/bin';
  return clean;
}

function generateRunId() {
  return `run_${crypto.randomBytes(12).toString('hex')}_${Date.now()}`;
}

function now() {
  return new Date().toISOString();
}

/** Создать шлюз. runsDir — директория аудита попыток запуска. */
export default function createGateway({ runsDir = path.join(os.tmpdir(), 'ocw-bench-runs') } = {}) {
  const runs = new Map(); // runId → запись прогона
  fs.mkdirSync(runsDir, { recursive: true });

  function attemptDir(runId) {
    const dir = path.join(runsDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeFileSafe(dir, name, data) {
    try {
      fs.writeFileSync(path.join(dir, name), data);
    } catch {
      // аудит не должен ломать ход выполнения
    }
  }

  function setRun(runId, patch) {
    const rec = runs.get(runId);
    if (!rec) return;
    Object.assign(rec, patch);
    runs.set(runId, rec);
    const dir = attemptDir(runId);
    writeFileSafe(
      dir,
      'meta.json',
      JSON.stringify(
        {
          id: rec.id,
          status: rec.status,
          testId: rec.testId,
          adapter: rec.adapter,
          startedAt: rec.startedAt,
          finishedAt: rec.finishedAt,
        },
        null,
        2,
      ),
    );
  }

  /** Встроенная валидация схемы без внешних пакетов. Возвращает массив ошибок. */
  function validateSchema(value, schema, field) {
    const errors = [];
    if (!schema || typeof schema !== 'object') return errors;
    const { type, required, properties } = schema;
    if (type === 'object') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${field}: должен быть объектом`);
        return errors;
      }
      for (const req of required || []) {
        if (!(req in value)) errors.push(`${field}.${req}: обязательное поле`);
      }
      for (const [prop, rule] of Object.entries(properties || {})) {
        if (!(prop in value)) continue;
        const actual = value[prop];
        if (rule.type === 'string' && typeof actual !== 'string') errors.push(`${field}.${prop}: должна быть строкой`);
        else if (rule.type === 'number' && typeof actual !== 'number')
          errors.push(`${field}.${prop}: должен быть числом`);
        if (rule.minLength !== undefined && typeof actual === 'string' && actual.length < rule.minLength)
          errors.push(`${field}.${prop}: длина меньше ${rule.minLength}`);
        if (rule.min !== undefined && typeof actual === 'number' && actual < rule.min)
          errors.push(`${field}.${prop}: меньше ${rule.min}`);
        if (rule.max !== undefined && typeof actual === 'number' && actual > rule.max)
          errors.push(`${field}.${prop}: больше ${rule.max}`);
      }
    }
    return errors;
  }

  return {
    /**
     * Запустить адаптер бенча в изолированном процессе.
     * Возвращает { ok, runId, status, startedAt } или { ok: false, ... } при ошибке валидации.
     */
    run({ testId, adapter, input, config = {} }) {
      if (!testId || typeof testId !== 'string') throw new Error('testId обязателен');
      if (!adapter || typeof adapter !== 'string') throw new Error('adapter обязателен');

      const runId = generateRunId();
      const startedAt = now();
      const timeoutMs = Number.isFinite(config.timeoutMs) ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
      const outputMax = Number.isFinite(config.outputMaxBytes) ? config.outputMaxBytes : DEFAULT_OUTPUT_MAX;
      const schema = config.schema || {};
      const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-bench-run-'));

      const rec = {
        id: runId,
        testId,
        adapter,
        input,
        config,
        status: 'queued',
        startedAt,
        finishedAt: null,
        score: null,
        output: null,
        error: null,
        artifact: null,
        child: null,
        timer: null,
        cwd: tempCwd,
      };
      runs.set(runId, rec);
      setRun(runId, rec);

      // Валидация входной схемы перед запуском.
      if (schema.input) {
        const errs = validateSchema(input, schema.input, 'input');
        if (errs.length) {
          setRun(runId, { status: 'failed', finishedAt: now(), error: errs.join('; ') });
          return { ok: false, runId, status: 'failed', error: errs.join('; ') };
        }
      }

      setRun(runId, { status: 'running' });

      const childEnv = sanitizeEnv(process.env);
      const child = spawn(process.execPath, [RUNNER], {
        cwd: tempCwd, // не рабочий worktree репозитория
        env: childEnv, // без секретных переменных
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      rec.child = child;
      runs.set(runId, rec);

      let stdout = '';
      let stderr = '';
      let settled = false;

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        if (stdout.length > outputMax) child.kill();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      const finish = (status, payload = {}) => {
        if (settled) return;
        settled = true;
        if (rec.timer) {
          clearTimeout(rec.timer);
          rec.timer = null;
        }
        if (rec.child && !rec.child.killed) rec.child.kill();
        const finishedAt = now();
        setRun(runId, { status, finishedAt, ...payload });
        setTimeout(() => {
          try {
            fs.rmSync(tempCwd, { recursive: true, force: true });
          } catch {}
        }, 0);
      };

      rec.timer = setTimeout(() => {
        finish('timeout', { error: `превышен таймаут ${timeoutMs}мс`, output: stdout.slice(0, outputMax) });
      }, timeoutMs);

      child.on('close', (code) => {
        if (settled) return;
        const out = stdout.slice(0, outputMax);
        if (code === 0) {
          try {
            const parsed = JSON.parse(out.trim() || '{}');
            if (!parsed.ok) {
              finish('failed', { error: parsed.error || 'ошибка адаптера', output: out });
              return;
            }
            const result = parsed.result;
            if (schema.output) {
              const errs = validateSchema(result, schema.output, 'result');
              if (errs.length) {
                finish('failed', { error: errs.join('; '), output: out });
                return;
              }
            }
            finish('completed', {
              score: result.score,
              output: result.output,
              artifact: result.artifact ?? null,
              error: result.error ?? null,
            });
          } catch (error) {
            finish('failed', { error: `некорректный вывод адаптера: ${error.message}`, output: out });
          }
        } else {
          finish('failed', { error: `процесс завершён с кодом ${code}: ${stderr.slice(0, 500)}`, output: out });
        }
      });

      child.on('error', (error) => {
        if (settled) return;
        finish('failed', { error: `ошибка запуска процесса: ${error.message}` });
      });

      const payload = JSON.stringify({ adapter, input, ctx: { testId, runId, timeoutMs, cwd: tempCwd } });
      child.stdin.write(payload);
      child.stdin.end();

      return { ok: true, runId, status: 'running', startedAt };
    },

    /** Отменить запущенный прогон. */
    cancel({ runId }) {
      const rec = runs.get(runId);
      if (!rec) return { ok: false, status: null, error: 'прогон не найден' };
      if (['completed', 'failed', 'cancelled', 'timeout'].includes(rec.status)) {
        return { ok: false, status: rec.status, error: 'прогон уже завершён' };
      }
      if (rec.child && !rec.child.killed) rec.child.kill();
      setRun(runId, { status: 'cancelled', finishedAt: now(), error: 'отменено пользователем' });
      return { ok: true, status: 'cancelled' };
    },

    /** Текущий статус прогона. */
    status({ runId }) {
      const rec = runs.get(runId);
      if (!rec) return { ok: false, status: null, error: 'прогон не найден' };
      return { ok: true, status: rec.status, runId };
    },

    /** Результат завершённого прогона. */
    result({ runId }) {
      const rec = runs.get(runId);
      if (!rec) return { ok: false, error: 'прогон не найден' };
      if (rec.status === 'completed') {
        return {
          ok: true,
          status: rec.status,
          score: rec.score,
          output: rec.output,
          artifact: rec.artifact,
          error: rec.error,
          finishedAt: rec.finishedAt,
        };
      }
      if (['failed', 'timeout', 'cancelled'].includes(rec.status)) {
        return { ok: true, status: rec.status, error: rec.error || `прогон ${rec.status}`, finishedAt: rec.finishedAt };
      }
      return { ok: false, status: rec.status, error: 'прогон не завершён' };
    },
  };
}
