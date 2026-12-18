/**
 * Адаптер бенча AgentArena для OCW benchmark infrastructure (#762).
 * Запускает опубликованный CLI AgentArena (@agentarena/cli@0.2.1) против
 * изолированной копии целевого репозитория с фиксированным task pack и
 * возвращает { score, output } по контракту bench/adapters.
 *
 * input: {
 *   repoPath: string,        // абсолютный путь к целевому репозиторию (копия)
 *   agents: string[],        // имена агентов, например ["demo-fast","demo-thorough"]
 *   taskPackPath: string,    // путь к task pack YAML (абсолютный или relatif к bench/cases/agentarena/)
 *   timeoutMs?: number       // таймаут запуска agentarena
 * }
 * ctx: { testId, runId, timeoutMs, cwd, env } — от gateway.
 *
 * Возвращает { score: number (0..100), output: string }.
 * Нет внешних зависимостей — только встроенные модули Node.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const RESULT_SCHEMA = Object.freeze({
  kind: 'object',
  required: ['score', 'output'],
  properties: {
    score: { type: 'number', min: 0, max: 100 },
    output: { type: 'string', minLength: 1 },
  },
});

function validate(value, schema, field) {
  const errors = [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${field}: должен быть объектом`);
    return errors;
  }
  for (const req of schema.required) {
    if (!(req in value)) errors.push(`${field}.${req}: обязательное поле`);
  }
  for (const [prop, rule] of Object.entries(schema.properties)) {
    if (!(prop in value)) continue;
    const actual = value[prop];
    if (rule.type === 'string' && typeof actual !== 'string') errors.push(`${field}.${prop}: должна быть строкой`);
    else if (rule.type === 'number' && typeof actual !== 'number') errors.push(`${field}.${prop}: должен быть числом`);
    if (rule.minLength !== undefined && typeof actual === 'string' && actual.length < rule.minLength)
      errors.push(`${field}.${prop}: длина меньше ${rule.minLength}`);
    if (rule.min !== undefined && typeof actual === 'number' && actual < rule.min)
      errors.push(`${field}.${prop}: меньше ${rule.min}`);
    if (rule.max !== undefined && typeof actual === 'number' && actual > rule.max)
      errors.push(`${field}.${prop}: больше ${rule.max}`);
  }
  return errors;
}

export const meta = {
  id: 'agentarena',
  name: 'AgentArena adaptёр',
  description:
    'Запускает AgentArena CLI (demo/external агенты) против изолированной копии репозитория и возвращает объективный счёт и отчёт.',
};

/** Найти бинарный файл agentarena CLI. */
function resolveAgentarenaBin() {
  const envBin = process.env.AGENTARENA_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;
  // Fallback для окружения home-server: глобальный npm bin в HOME ocworker.
  const fallback = '/var/lib/ocworker/agent/.local/bin/agentarena';
  if (fs.existsSync(fallback)) return fallback;
  return 'agentarena';
}

/** Запустить команду и вернуть { code, stdout, stderr }. */
function runCommand(command, args, { cwd, env, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString()));
    child.stderr.on('data', (c) => (stderr += c.toString()));
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve({ code: -1, stdout, stderr: `${stderr} TIMEOUT ${timeoutMs}ms` });
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -2, stdout, stderr: `spawn error: ${error.message}` });
    });
    child.stdin.end();
  });
}

/** Найти самый свежий summary.json в .agentarena/runs/. */
function findLatestSummary(repoDir) {
  const runsDir = path.join(repoDir, '.agentarena', 'runs');
  if (!fs.existsSync(runsDir)) return null;
  const entries = fs.readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (entries.length === 0) return null;
  entries.sort((a, b) => b.name.localeCompare(a.name));
  const summaryPath = path.join(runsDir, entries[0].name, 'summary.json');
  return fs.existsSync(summaryPath) ? summaryPath : null;
}

/** Извлечь общий score из результатов AgentArena (средний по вариантам). */
function extractScore(summary) {
  if (!summary || typeof summary !== 'object') return 0;
  const results = summary.results || [];
  if (!Array.isArray(results) || results.length === 0) return 0;
  const scores = results
    .map((r) => (typeof r.compositeScore === 'number' ? r.compositeScore : null))
    .filter((s) => s !== null);
  if (scores.length === 0) return 0;
  return Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) / 100;
}

/** Сформировать человекочитаемый вывод из summary.json. */
function formatOutput(summary, runId) {
  if (!summary) return `AgentArena run ${runId}: не найден summary.json`;
  const lines = [];
  lines.push(`AgentArena run: ${runId ?? 'unknown'}`);
  lines.push(`Task: ${summary.task?.title ?? summary.task?.id ?? 'unknown'}`);
  lines.push(`Score mode: ${summary.scoreMode ?? 'practical'}`);
  lines.push(`Total tokens: ${summary.results?.reduce((a, r) => a + (r.tokenUsage || 0), 0) ?? 'unknown'}`);
  const results = summary.results || [];
  if (Array.isArray(results)) {
    for (const r of results) {
      const judges = Array.isArray(r.judgeResults)
        ? `${r.judgeResults.filter((j) => j.success).length}/${r.judgeResults.length}`
        : 'n/a';
      lines.push(
        `- ${r.displayLabel ?? r.agentId ?? '?'}: score=${r.compositeScore ?? 'n/a'} duration=${r.durationMs ?? 'n/a'}ms ` +
          `tokens=${r.tokenUsage ?? 'n/a'} cost≈$${r.estimatedCostUsd ?? 'n/a'} judges=${judges} status=${r.status ?? 'n/a'}`,
      );
    }
  }
  return lines.join('\n');
}

export async function run(input, ctx) {
  const { repoPath, agents, taskPackPath, timeoutMs } = input || {};
  const runTimeout = Number.isFinite(timeoutMs) ? timeoutMs : ctx && ctx.timeoutMs ? ctx.timeoutMs : 120000;

  if (!repoPath || typeof repoPath !== 'string') throw new Error('input.repoPath обязателен');
  if (!Array.isArray(agents) || agents.length === 0) throw new Error('input.agents должен быть непустым массивом');
  if (!taskPackPath || typeof taskPackPath !== 'string') throw new Error('input.taskPackPath обязателен');

  const agentarenaBin = resolveAgentarenaBin();

  // Разрешаем путь к task pack: абсолютный — как есть, относительный — от bench/cases/agentarena/.
  let resolvedTaskPack = taskPackPath;
  if (!path.isAbsolute(taskPackPath)) {
    const fromAdapter = path.join(import.meta.dirname, '..', 'cases', 'agentarena', taskPackPath);
    resolvedTaskPack = fs.existsSync(fromAdapter) ? fromAdapter : path.resolve(taskPackPath);
  }
  if (!fs.existsSync(resolvedTaskPack)) {
    throw new Error(`task pack не найден: ${resolvedTaskPack}`);
  }
  const taskPack = fs.readFileSync(resolvedTaskPack, 'utf8');

  // Изолированная рабочая копия: agentarena модифицирует целевой репозиторий
  // (создаёт .agentarena/, может коммитить изменения), поэтому работаем со
  // копии во временной директории, а не с оригиналом из bench/cases/.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-agentarena-'));
  try {
    // Копируем исходный репозиторий (включая .git, если есть) во временную директорию.
    await runCommand('cp', ['-a', repoPath + '/.', workDir + '/'], { timeoutMs: 30000 });

    // Настраиваем git identity в копии (требуется agentarena для коммитов).
    await runCommand('git', ['config', 'user.email', 'ocworker@localhost'], { cwd: workDir, timeoutMs: 10000 });
    await runCommand('git', ['config', 'user.name', 'OCWorker'], { cwd: workDir, timeoutMs: 10000 });

    // AgentArena определяет изменённые файлы через git diff, поэтому в копии должен быть git.
    if (!fs.existsSync(path.join(workDir, '.git'))) {
      await runCommand('git', ['init', '-q'], { cwd: workDir, timeoutMs: 10000 });
      await runCommand('git', ['add', '-A'], { cwd: workDir, timeoutMs: 30000 });
      await runCommand('git', ['commit', '-q', '-m', 'initial'], { cwd: workDir, timeoutMs: 30000 });
    }

    // Пишем task pack во временный файл.
    const taskPackPathInWork = path.join(workDir, 'taskpack.yaml');
    fs.writeFileSync(taskPackPathInWork, taskPack, 'utf8');

    // Запускаем agentarena run. Ненулевой exit code не обязательно ошибка:
    // demo-агенты могут завершиться со статусом failed, но всё равно оставить summary.json.
    const args = ['run', '--repo', '.', '--task', 'taskpack.yaml', '--agents', agents.join(',')];
    const result = await runCommand(agentarenaBin, args, {
      cwd: workDir,
      env: { ...process.env, PATH: process.env.PATH || '/usr/bin:/bin' },
      timeoutMs: runTimeout,
    });

    // Ищем summary.json самого свежего прогона (независимо от exit code).
    const summaryPath = findLatestSummary(workDir);
    if (!summaryPath) {
      throw new Error(
        `agentarena run завершён с кодом ${result.code}, но summary.json не найден в .agentarena/runs/: ${result.stderr.slice(0, 1000)}`,
      );
    }

    let summary;
    try {
      summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    } catch (error) {
      throw new Error(`не удалось распарсить summary.json: ${error.message}`);
    }

    const score = extractScore(summary);
    const runId = summary?.runId ?? crypto.randomBytes(6).toString('hex');
    const output = formatOutput(summary, runId);

    const adapted = { score, output };
    const errors = validate(adapted, RESULT_SCHEMA, 'adapted');
    if (errors.length) throw new Error(errors.join('; '));
    return adapted;
  } finally {
    // Удаляем временную рабочую копию.
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
  }
}
