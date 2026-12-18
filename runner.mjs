#!/usr/bin/env node
import { NVIDIA_ARTIFACT_KEY, requireArtifactContract, nvidiaArtifactEnvironment } from './artifact-only-runner.mjs';
import fs from 'node:fs';
import { makePilotWorkspace, pilotArtifactName, verifyPilotArtifact } from './pilot-workspace.mjs';
import { projectProfile } from './project-profiles.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import {
  checkWriteAccess,
  prepareMain,
  prepareTools,
  prepareWorkspaces,
  setAsideUntracked,
  withMainCloneLock,
} from './workspaces.mjs';
import { git, run } from './process.mjs';
import { isolateProviderEnvironment, PILOT_MODEL, readOptionalEnvironment } from './config.mjs';
import { retryAfter } from './retry.mjs';
import { startOpenCodeSession, confirmedExecution } from './opencode-session.mjs';
import { compactEvents } from './opencode-events.mjs';
let nativeSession;
let preparingGit = false;
/** Незакоммиченные файлы, перенесённые перед запуском из основной копии в каталог попытки (setAsideUntracked). */
let strayFiles = [],
  strayDir = '';
import { catalogId as freellmCatalogId, pilotOpenCodeEnvironment } from './freellmapi.mjs';
import { verifyRecovery, confirmSession, slotAgentHome, SLOT_FREELLM } from './recovery.mjs';
import { createTfcPlansTracker } from './tracker-tfc-plans.mjs';
import { appendJournal, appendTool } from './journal.mjs';
import { errorStatus, isNetworkFailure, networkFailure, retrySafety } from './net.mjs';
import { claimsStandUnavailable, standFactsText, standPreflight, standToolTouched } from './stand.mjs';

const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const { task, attempt, project, config, provider, model } = input;
const executionProfile = projectProfile(task.project, project);
const preparationProfile = executionProfile === 'preparation';
const standaloneProfile = ['preparation', 'npm-library'].includes(executionProfile);
/** Провайдер слота: NVIDIA по умолчанию, FreeLLMAPI — второй слот со своим окружением. */
const slot = provider ?? config.provider ?? 'nvidia';
const resultFile = path.join(attempt.dir, 'result.json');
const logFile = path.join(attempt.dir, 'output.log');
let secrets = [];
const proxySecrets = [];
let written = 0,
  toolUsed = false,
  agentStarted = false,
  sessionId = null,
  lastText = '',
  errorEvent = null,
  errorInfo = null,
  retryAfterMs = 0,
  /** Агент вызывал стендовый инструмент: только тогда заявление о недоступности может быть итогом. */
  standTouched = false;

/** Адрес из текста ошибки: в журнал попадает только безопасная часть без query и учётных данных. */
function findUrl(text) {
  const match = /https?:\/\/[^\s"'<>)]+/.exec(String(text ?? ''));
  return match ? match[0] : '';
}

/**
 * Описание сбоя модели: операция, безопасный адрес, HTTP-статус, код причины и длительность.
 * Раньше в журнал попадало только «fetch failed» — по такому тексту сбой не отличить от ошибки агента.
 */
function describeFailure(event) {
  const source = event?.error ?? event?.part?.error ?? event?.data?.error ?? event ?? {};
  const message = redact(String(source?.message ?? source?.name ?? 'ошибка модели'));
  const failure = networkFailure({
    operation: 'model',
    url: findUrl(message),
    error: source,
    status: errorStatus(source),
  });
  return { message, failure };
}

// --- progress.json: живой прогресс попытки по событиям OpenCode; воркер включает его в снимок для сайта
const progressFile = path.join(attempt.dir, 'progress.json');
// --- usage.json: итог по сессиям дерева (токены, шаги, роли); демон прикладывает его к финальному транскрипту
const usageFile = path.join(attempt.dir, 'usage.json');
const progress = {
  state: 'starting',
  sessionId: null,
  startedAt: Date.now(),
  updatedAt: Date.now(),
  steps: 0,
  tokens: null,
  contextTokens: null,
  contextLimit: null,
  tokenUsageScope: 'session',
  toolCalls: 0,
  lastTools: [],
  lastText: '',
  /** Модель и провайдер попытки: provider/model из конфига запуска. */
  model: `${provider}:${model ?? config.model}`,
  /** Ошибки модели и её ответов, накопленные за попытку. */
  errors: 0,
  /** Ошибки вызовов инструментов, накопленные за попытку. */
  toolErrors: 0,
  /** Задержки (retry-after / сетевые паузы), накопленные за попытку. */
  delays: 0,
  /** Крупные подзадачи плана: пункты чек-листа dev-задачи; по ним сайт рисует секции прогресса. */
  plan: [],
};
/** План не должен раздувать снимок: пункты короткие, число ограничено. */
const PLAN_MAX = 60;
const PLAN_TEXT_MAX = 300;
const PLAN_REFRESH_MS = 5000;
let planTimer = null;
let planRefresh = null;

/** Пункты чек-листа → секции прогресса: номер, короткий текст и отметка выполнения. */
function planItems(list) {
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, PLAN_MAX)
    .map((item) => ({
      ...(Number.isInteger(item?.num) ? { num: item.num } : {}),
      text: String(item?.text ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, PLAN_TEXT_MAX),
      done: Boolean(item?.done),
    }))
    .filter((item) => item.text);
}

/** План изменился — пишем сразу: он публикуется в снимке и не должен ждать общего троттлинга. */
function setPlan(list) {
  const next = planItems(list);
  if (JSON.stringify(next) === JSON.stringify(progress.plan)) return;
  progress.plan = next;
  saveProgress(true);
}

/** Опрос плана — наблюдение: сбой трекера не мешает работе агента, остаётся последний известный план. */
function stopPlanRefresh() {
  if (planTimer) clearInterval(planTimer);
  planTimer = null;
  planRefresh = null;
}
function startPlanRefresh(refresh) {
  stopPlanRefresh();
  planRefresh = refresh;
  planTimer = setInterval(() => void refresh(), PLAN_REFRESH_MS);
  planTimer.unref?.();
}
let progressAt = 0;
/** Пишем не чаще раза в секунду (событий может быть много) и всегда — при завершении */
function saveProgress(force = false) {
  progress.updatedAt = Date.now();
  if (!force && Date.now() - progressAt < 1000) return;
  progressAt = Date.now();
  const out = {
    ...progress,
    lastText: redact(progress.lastText).slice(-2000),
    lastTools: progress.lastTools
      .slice(-12)
      .map((tool) => ({ ...tool, name: redact(tool.name), ...(tool.title ? { title: redact(tool.title) } : {}) })),
  };
  try {
    fs.writeFileSync(progressFile + '.tmp', JSON.stringify(out), { mode: 0o600 });
    fs.renameSync(progressFile + '.tmp', progressFile);
  } catch {
    /* Прогресс — наблюдение, а не результат: не мешаем работе агента. */
  }
  saveUsage();
}

/**
 * Итог по сессиям дерева для финального транскрипта: пишется вместе с прогрессом и перед результатом,
 * поэтому переживает и аварийное завершение попытки. Даже при падении агента остаётся последний снимок.
 */
function saveUsage(ok) {
  try {
    const rows = nativeSession?.usage?.() ?? [];
    if (!Array.isArray(rows) || !rows.length) return;
    const now = Date.now();
    const root = rows.find((row) => row.role === 'ведущий');
    if (root) {
      root.startedAt ??= progress.startedAt;
      root.finishedAt = now;
      if (ok === false) root.status = 'failed';
    }
    fs.writeFileSync(usageFile + '.tmp', JSON.stringify(rows), { mode: 0o600 });
    fs.renameSync(usageFile + '.tmp', usageFile);
  } catch {
    /* Итог — наблюдение, а не результат: не мешаем работе агента. */
  }
}
function toolEvent(event) {
  const p = event.part ?? event;
  const name = p.tool ?? p.toolName ?? event.tool;
  if (!name) return null;
  const title = toolTitle(p) || (p.state?.title ?? p.title);
  return {
    name: String(name).slice(0, 40),
    ...(title && { title: String(title).slice(0, 120) }),
    at: Date.now(),
  };
}
function finishProgress(state, error = null) {
  progress.state = state;
  if (error) progress.error = String(error).slice(0, 500);
  saveProgress(true);
}
function redact(text) {
  for (const secret of [...proxySecrets].sort((a, b) => b.length - a.length))
    if (secret) {
      if (secret.length >= 4) text = text.replaceAll(secret, '[скрыто]');
      else {
        const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'g'), '[скрыто]');
      }
    }
  for (const secret of secrets)
    if (secret.length >= 8) {
      text = text.replaceAll(secret, '[скрыто]').replaceAll(JSON.stringify(secret).slice(1, -1), '[скрыто]');
    }
  return text.replace(/(?:nvapi-|gh[pousr]_)[A-Za-z0-9_-]+/g, '[скрыто]');
}
function log(text) {
  const value = redact(text);
  if (written + Buffer.byteLength(value) <= config.logMaxBytes) {
    fs.appendFileSync(logFile, value, { mode: 0o600 });
    written += Buffer.byteLength(value);
  }
}
// --- session.jsonl: компактный транскрипт попытки — текст ассистента и вызовы инструментов, уже без секретов.
// Демон воркера досылает хвост смотрящим на сайте и заливает итог на сервер сборки (session.mjs).
const sessionFile = path.join(attempt.dir, 'session.jsonl');
const SESSION_MAX = 4 * 1024 * 1024;
let sessionBytes = 0;
let sessionDropped = 0;
let sessionHeartbeatAt = 0;
const activeStandTools = new Set();
const heartbeatEvents = new Map();
function isUsefulProgress(event) {
  if (['activity', 'session', 'error', 'end'].includes(event.k)) return false;
  const { t, ...content } = event;
  const key = event.id ?? event.k;
  const signature = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  if (heartbeatEvents.get(key) === signature) return false;
  heartbeatEvents.delete(key);
  heartbeatEvents.set(key, signature);
  while (heartbeatEvents.size > 400) heartbeatEvents.delete(heartbeatEvents.keys().next().value);
  return true;
}
function sessionLine(event) {
  try {
    if (isUsefulProgress(event) && Date.now() - sessionHeartbeatAt >= 1000) {
      sessionHeartbeatAt = Date.now();
      fs.writeFileSync(path.join(attempt.dir, 'heartbeat'), String(sessionHeartbeatAt), { mode: 0o600 });
    }
    const line = JSON.stringify(event);
    sessionBytes += Buffer.byteLength(line) + 1;
    fs.appendFileSync(sessionFile, line + '\n', { mode: 0o600 });
    // Файл вырос больше лимита — остаётся вторая половина строк, маркер в начале считает потерянное
    if (sessionBytes <= SESSION_MAX) return;
    const previous = fs
      .readFileSync(sessionFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const events = compactEvents(previous.filter((event) => event.k !== 'cut'));
    const kept = [];
    let bytes = 0;
    for (let i = events.length - 1; i >= 0; i--) {
      const value = JSON.stringify(events[i]);
      const size = Buffer.byteLength(value) + 1;
      if (bytes + size > SESSION_MAX / 2) break;
      kept.unshift(value);
      bytes += size;
    }
    sessionDropped += events.length - kept.length;
    const marker = JSON.stringify({ k: 'cut', t: Date.now(), dropped: sessionDropped });
    sessionBytes = bytes + Buffer.byteLength(marker) + 1;
    fs.writeFileSync(sessionFile + '.tmp', [marker, ...kept].join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(sessionFile + '.tmp', sessionFile);
  } catch {
    /* Транскрипт — наблюдение, а не результат: не мешаем работе агента. */
  }
}
/** Заголовок вызова: OpenCode даёт только имя инструмента — понятнее поле ввода (команда, путь, адрес) */
function toolTitle(part) {
  const input = part.state?.input ?? {};
  const field = ['command', 'description', 'path', 'filePath', 'file_path', 'url', 'pattern', 'query'].find(
    (k) => typeof input[k] === 'string',
  );
  const title = field
    ? input[field]
    : part.state?.title && part.state.title !== part.tool
      ? part.state.title
      : JSON.stringify(input);
  return redact(String(title ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}
function modelStats() {
  return {
    model: progress.model,
    tokens: progress.tokens ? { ...progress.tokens } : null,
    toolCalls: progress.toolCalls,
    errors: progress.errors,
    toolErrors: progress.toolErrors,
    delays: progress.delays,
    durationMs: Date.now() - progress.startedAt,
  };
}
function save(result) {
  const out = {
    ...result,
    modelStats: modelStats(),
    sessionId,
    provenance: { queueId: task.id, attemptNumber: attempt.number, rootSessionId: sessionId },
    toolUsed,
    agentStarted,
    finishedAt: Date.now(),
    result: redact(lastText).slice(-60000),
  };
  fs.writeFileSync(resultFile + '.tmp', JSON.stringify(out, null, 2), { mode: 0o600 });
  fs.renameSync(resultFile + '.tmp', resultFile);
  saveUsage(result.ok);
}
/** Разбор вывода auth export: в слоте без своего хранилища вывод бывает пустым — это не сбой. */
function parseCredentials(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
/**
 * Самопроверка стенда до старта агента: факты пишутся в журнал и в файл попытки, а не сочиняются моделью.
 * Ошибка проверки не останавливает попытку: это факт окружения, а не повод не работать.
 */
async function standSelfCheck(attempt, workflowRepo, env) {
  try {
    const preflight = await standPreflight({ workflowRepo, env });
    if (preflight.skipped) {
      appendJournal(attempt.dir, {
        stage: 'stand',
        event: 'self-check',
        status: 'info',
        detail: `пропущено: ${preflight.reason}`,
      });
      return preflight;
    }
    fs.writeFileSync(path.join(attempt.dir, 'stand-preflight.txt'), `${preflight.text}\n`);
    appendJournal(attempt.dir, {
      stage: 'stand',
      event: 'self-check',
      status: preflight.ok ? 'ok' : 'error',
      detail: redact(preflight.text).slice(-1500),
    });
    return preflight;
  } catch (e) {
    appendJournal(attempt.dir, {
      stage: 'stand',
      event: 'self-check',
      status: 'error',
      detail: `самопроверка не выполнена: ${e.message}`,
    });
    return { skipped: true, reason: e.message };
  }
}

/** Перечень путей одной строкой: длинный список не раздувает журнал и запись в задаче. */
function names(files, limit = 20) {
  return files.length > limit ? `${files.slice(0, limit).join(', ')} и ещё ${files.length - limit}` : files.join(', ');
}

/** Таймаут службы гигиены: git-операции по основной копии длятся секунды, дольше — сбой службы. */
const REPAIR_TIMEOUT_MS = 120000;
/** Вердикты службы, после которых копия изменилась: именно о них пишут журнал и задача. */
const REPAIR_VERDICTS = { restored: 'восстановлено', moved: 'перенесено', updated: 'обновлено' };

/**
 * Служба гигиены проекта перед проверкой чистоты основной копии: остатки (старый снимок изменённых файлов,
 * брошенные правки, чужие worktree) она восстанавливает или переносит в архив, и запуск продолжается.
 * Контракт службы: код 0 — чисто или вылечено, 2 — чужие правки (нужна пауза), прочий код — службы нет
 * или она сломана. Стандартный вывод — один отчёт JSON. Вернуть null — службы в клоне проекта нет:
 * тогда действует прежняя проверка чистоты.
 */
async function repairMainClone(project, env) {
  const script = path.join(project.repo, 'scripts', 'workspaces.mjs');
  if (!fs.existsSync(script)) return null;
  const result = await run(process.execPath, [script, '--repair-main', '--apply', '--json'], {
    cwd: project.repo,
    env,
    timeout: REPAIR_TIMEOUT_MS,
    allowFailure: true,
  }).catch((e) => ({ code: null, stdout: '', stderr: e.message, timedOut: false }));
  return {
    code: result.code,
    timedOut: Boolean(result.timedOut),
    stderr: String(result.stderr ?? '').trim(),
    report: parseRepairReport(result.stdout),
  };
}

/** Отчёт службы — один JSON в stdout; предупреждения вокруг него не должны делать отчёт нечитаемым. */
function parseRepairReport(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

/** Что служба сделала по отчёту: перечень изменённого и архив — одной строкой для журнала и dev-задачи. */
function repairOutcome(report) {
  const items = Array.isArray(report?.items) ? report.items : [];
  const changed = items.filter((item) => item?.path && REPAIR_VERDICTS[item.verdict]);
  const text = changed.length
    ? `${changed.length}: ${names(changed.map((item) => `${item.path} (${REPAIR_VERDICTS[item.verdict]})`))}`
    : 'остатков нет';
  return { changed, text: report?.archive ? `${text}; архив ${report.archive}` : text };
}

async function main() {
  const fileEnv = readOptionalEnvironment(config.environmentFile);
  // A malformed/incomplete envelope must not fall through to the unrestricted runner.
  const artifactAdmission = Object.hasOwn(attempt, 'executionMode')
    ? requireArtifactContract({ config, task, attempt, slot, fileEnv })
    : null;
  const executionModel = artifactAdmission?.model ?? model ?? config.model;
  const useAdvisor = !attempt.pilot && Boolean(config.modelTier);
  // Домашний каталог слота: у FreeLLMAPI — свой (HOME/XDG, .ssh, сессии OpenCode), у NVIDIA — общий.
  const agentHome = slotAgentHome(config, slot);
  if (!attempt.pilot) {
    // Каталог слота приватный: в нём ключ, сессии OpenCode и .ssh.
    fs.mkdirSync(agentHome, { recursive: true, mode: 0o700 });
    // В private user namespace системный root не отображается: OpenSSH отклоняет его конфиги по владельцу.
    const sshDir = path.join(agentHome, '.ssh');
    const sshConfig = path.join(sshDir, 'config');
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(sshConfig)) fs.writeFileSync(sshConfig, '', { mode: 0o600 });
    const quotedConfig = "'" + sshConfig.replaceAll("'", "'\\''") + "'";
    process.env.GIT_SSH_COMMAND = `ssh -F ${quotedConfig} -o BatchMode=yes -o StrictHostKeyChecking=yes`;
  }
  const env = {
    ...process.env,
    ...fileEnv,
    FREELLMAPI_API_KEY: fileEnv.FREELLMAPI_API_KEY,
    TFC_AGENT_NICK: config.agentName,
    OCW_AGENT_NAME: config.agentName,
    HOME: agentHome,
    XDG_CONFIG_HOME: path.join(agentHome, '.config'),
    XDG_DATA_HOME: path.join(agentHome, '.local/share'),
    XDG_CACHE_HOME: path.join(agentHome, '.cache'),
    GIT_TERMINAL_PROMPT: '0',
    CI: '1',
  };
  delete env[NVIDIA_ARTIFACT_KEY];
  isolateProviderEnvironment(env, config, slot);
  const pilotScope = attempt.pilot ? config.freellmapiPilotFiles?.[task.devId] : null;
  if (attempt.pilot && !artifactAdmission) {
    const id = freellmCatalogId(config.model);
    if (
      attempt.recovery ||
      slot !== SLOT_FREELLM ||
      !config.freellmapiPilotDevIds?.includes(task.devId) ||
      pilotScope?.project !== task.project ||
      id !== PILOT_MODEL ||
      ((config.freellmapiPilotContractVersion === 2 ||
        config.freellmapiPilotDevIds?.length > 2 ||
        Object.hasOwn(pilotScope ?? {}, 'expectedFile')) &&
        !pilotArtifactName(pilotScope?.expectedFile)) ||
      !config.freellmapiModelAllowlist?.includes(id) ||
      !env.FREELLMAPI_API_KEY
    )
      throw new Error('FreeLLMAPI pilot: exact model, slot and isolated credentials are required');
  }
  secrets = Object.entries(env)
    .filter(([k]) => /TOKEN|KEY|SECRET|PASSWORD|PROXY/.test(k))
    .map(([, v]) => v);
  if (artifactAdmission) secrets.push(artifactAdmission.key);
  for (const [name, value] of Object.entries(env)) {
    if (!/PROXY$/i.test(name)) continue;
    try {
      const proxy = new URL(value);
      const parts = [
        value,
        proxy.username,
        proxy.password,
        decodeURIComponent(proxy.username),
        decodeURIComponent(proxy.password),
      ];
      if (proxy.username || proxy.password)
        parts.push(
          Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64'),
        );
      for (const part of parts) {
        if (part) proxySecrets.push(part, JSON.stringify(part).slice(1, -1));
      }
    } catch {
      /* NO_PROXY — список адресов, а не URL. */
    }
  }
  for (const p of [
    env.GOOGLE_APPLICATION_CREDENTIALS,
    env.TFC_FIRESTORE_KEY,
    path.join(env.XDG_DATA_HOME, 'opencode/auth.json'),
  ].filter(Boolean)) {
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      function collect(v) {
        if (typeof v === 'string' && v.length >= 16) secrets.push(v);
        else if (v && typeof v === 'object') Object.values(v).forEach(collect);
      }
      collect(data);
    } catch {
      /* Отсутствие ключа будет видно при обращении к провайдеру. */
    }
  }
  // Тот же клиент трекера, что у очереди: запуск отмечает doing, отчёты и журнал идут туда же
  const tracker = createTfcPlansTracker({
    url: env.TFC_PACK_URL,
    token: env.TFC_PACK_TOKEN,
    agentName: config.agentName,
    siteUrl: config.trackerSiteUrl,
  });
  const dev = (method, endpoint, body) => {
    if (!tracker) throw new Error('Не настроен dev tracker');
    return tracker.request(method, endpoint, body);
  };
  // OpenCode 2 хранит ключи в собственной БД; получаем их через штатный CLI только для редактирования логов.
  // В слоте FreeLLMAPI своего auth-хранилища может не быть: ключ приходит из env, пустой вывод — не сбой.
  const exported = attempt.pilot
    ? { stdout: '{}' }
    : slot === SLOT_FREELLM
      ? await run(config.opencode, ['auth', 'export', '--standalone'], {
          cwd: agentHome,
          env,
          timeout: 20000,
          allowFailure: true,
        })
      : await run(config.opencode, ['auth', 'export', '--standalone'], {
          cwd: agentHome,
          env,
          timeout: 20000,
        });
  function collectCredentials(value) {
    if (typeof value === 'string' && value.length >= 8) secrets.push(value, JSON.stringify(value).slice(1, -1));
    else if (value && typeof value === 'object') Object.values(value).forEach(collectCredentials);
  }
  collectCredentials(slot === SLOT_FREELLM ? parseCredentials(exported.stdout) : JSON.parse(exported.stdout));
  let pilotSnapshot = null;
  if (attempt.pilot) {
    pilotSnapshot = await makePilotWorkspace({
      repository: project.repo,
      root: attempt.dir,
      files: config.freellmapiPilotFiles[task.devId].files,
      ...(artifactAdmission && { expectedCommit: artifactAdmission.sourceCommit }),
    });
    fs.writeFileSync(path.join(attempt.dir, 'base.txt'), pilotSnapshot.commit, { mode: 0o600 });
    appendJournal(attempt.dir, {
      stage: 'git',
      event: 'pilot-local-head',
      status: 'ok',
      detail: `Пилот: снимок утверждённых документов из локального коммита ${pilotSnapshot.commit}, без fetch/рабочего дерева.`,
    });
  } else if (attempt.recovery) {
    appendJournal(attempt.dir, { stage: 'resume', event: 'verify', status: 'info', detail: attempt.recovery.from });
    await verifyRecovery(project, attempt.recovery, slot);
    await confirmSession(config, attempt.recovery, env);
    appendJournal(attempt.dir, {
      stage: 'resume',
      event: 'verify',
      status: 'ok',
      detail: `сессия ${attempt.recovery.sessionId}, worktree ${attempt.recovery.worktree}`,
    });
  } else {
    preparingGit = true;
    // Основная копия общая для обоих слотов: fetch, merge и npm ci нельзя выполнять одновременно —
    // второй слот ждёт первый под замком (иначе npm ci двух слотов ломает общий node_modules).
    await withMainCloneLock(
      project.repo,
      async () => {
        appendJournal(attempt.dir, { stage: 'git', event: 'fetch', status: 'info', detail: 'origin main' });
        await git(project.repo, 'fetch', 'origin', 'main');
        appendJournal(attempt.dir, { stage: 'git', event: 'fetch', status: 'ok', detail: 'origin main' });
        if ((await git(project.repo, 'branch', '--show-current')).stdout.trim() !== 'main')
          throw new Error('Основной clone должен быть на main');
        const merge = await run('git', ['-C', project.repo, 'merge', '--ff-only', 'origin/main'], {
          allowFailure: true,
          timeout: 120000,
        });
        if (merge.code !== 0) {
          // После неудачной сдачи main расходится с origin/main: в нём остаётся локальное слияние, а сама работа — в
          // ветках. Если все коммиты, которых нет в origin/main, есть в какой-то ветке, main можно вернуть к
          // origin/main; иначе это чужая работа и трогать нельзя. Без этого каждая попытка умирает на merge --ff-only.
          const base = 'origin/main';
          const refs = await run('git', ['-C', project.repo, 'for-each-ref', '--format=%(refname)', 'refs/heads'], {
            allowFailure: true,
            timeout: 120000,
          });
          const others = refs.stdout
            .split('\n')
            .map((x) => x.trim())
            .filter((x) => x && x !== 'refs/heads/main');
          const localOnly = await run(
            'git',
            ['-C', project.repo, 'rev-list', `${base}..HEAD`, ...(others.length ? ['--not', ...others] : [])],
            { allowFailure: true, timeout: 120000 },
          );
          const stray = localOnly.stdout.trim().split('\n').filter(Boolean);
          if (refs.code !== 0 || localOnly.code !== 0 || stray.length)
            throw new Error(
              `Основной clone не догоняет origin/main, а коммиты ${
                stray
                  .slice(0, 5)
                  .map((x) => x.slice(0, 8))
                  .join(', ') || '(нет)'
              } ` + `не принадлежат ни одной ветке — не трогаю: ${(merge.stderr || merge.stdout).trim().slice(-500)}`,
            );
          const dirty = (await git(project.repo, 'status', '--porcelain', '--ignore-submodules')).stdout.trim();
          if (dirty)
            throw new Error(
              `Основной clone разошёлся с origin/main, но в нём есть незакоммиченное — не трогаю: ${dirty.slice(0, 300)}`,
            );
          appendJournal(attempt.dir, {
            stage: 'git',
            event: 'merge',
            status: 'info',
            detail: 'main расходился с origin/main после неудачной сдачи — возвращаю к origin/main (работа в ветках)',
          });
          await git(project.repo, 'reset', '--hard', base);
        }
        appendJournal(attempt.dir, { stage: 'git', event: 'merge', status: 'ok', detail: 'origin/main' });
        // Сначала заполняем все закреплённые подмодули: scripts тоже может быть gitlink, и нужен уже для npm ci.
        appendJournal(attempt.dir, {
          stage: 'git',
          event: 'submodule',
          status: 'info',
          detail: 'подмодули (основной clone)',
        });
        if (!attempt.pilot) await prepareTools(project.repo, project.repo, { env });
        appendJournal(attempt.dir, {
          stage: 'git',
          event: 'submodule',
          status: 'ok',
          detail: 'подмодули (основной clone)',
        });
        // Чужой незакоммиченный файл не должен останавливать всю очередь: агент после сдачи мог записать его прямо
        // в основную копию. Переносим такие файлы в каталог попытки (ничего не удаляем) и пишем об этом в журнал
        // и в задачу. Изменённые отслеживаемые файлы — чужая работа: их не трогаем, дальше решает служба гигиены.
        // Запись в dev-задачу — наблюдение: недоступность трекера не мешает запуску, журнал уже содержит перечень.
        const noteTask = async (text) => {
          try {
            await dev('POST', `tasks/${task.devId}/notes`, { text });
          } catch {
            /* Трекер недоступен — перечень остаётся в журнале попытки. */
          }
        };
        strayDir = path.join(attempt.dir, 'main-clone-stray');
        const { moved, failed } = await setAsideUntracked(project.repo, strayDir);
        strayFiles = moved;
        if (failed.length)
          appendJournal(attempt.dir, {
            stage: 'git',
            event: 'stray',
            status: 'error',
            detail: `не перенесены из основной копии: ${names(failed.map(([file]) => file))}`,
          });
        if (moved.length) {
          appendJournal(attempt.dir, {
            stage: 'git',
            event: 'stray',
            status: 'ok',
            detail: `незакоммиченные файлы основной копии → ${strayDir}: ${names(moved)}`,
          });
          await noteTask(
            `Основная копия воркера: перед запуском из неё перенесены незакоммиченные файлы — иначе очередь встала бы на паузу: ${names(moved)}. Сохранены в ${strayDir} с теми же относительными путями; нужный возвращается в основную копию командой mv.`,
          );
        }
        // Служба гигиены проекта лечит остатки основной копии (старый снимок файлов, брошенные правки) сама:
        // без неё такая копия ставила на паузу всю очередь. Пауза остаётся только для чужих правок — код 2
        // или непустой unresolved. Нет службы или она сломана — дальше решает прежняя проверка чистоты.
        const repair = await repairMainClone(project, env);
        if (repair) {
          const unresolved = (Array.isArray(repair.report?.unresolved) ? repair.report.unresolved : [])
            .map((item) => String(item?.path || item?.detail || '').trim())
            .filter(Boolean);
          const outcome = repairOutcome(repair.report);
          // Старый клон проекта знает только аудит worktree: ответ «неизвестный параметр» — службы ещё нет.
          const unsupported = repair.code === 1 && /неизвестн\S* параметр/i.test(repair.stderr);
          if (repair.code === 2 || unresolved.length) {
            const paths = unresolved.length ? names(unresolved) : 'перечень служба не передала';
            appendJournal(attempt.dir, {
              stage: 'git',
              event: 'repair',
              status: 'error',
              detail: `чужие правки, пауза: ${paths}${repair.report?.archive ? `; архив ${repair.report.archive}` : ''}`,
            });
            await noteTask(
              `Основная копия воркера: служба гигиены нашла чужие правки и не стала их трогать — ${paths}${repair.report?.archive ? `. Архив службы: ${repair.report.archive}` : ''}. Очередь на паузе до решения: сохраните или удалите эти правки и выполните ocw resume.`,
            );
            throw new Error(
              `Основной clone содержит чужие правки — служба гигиены их не тронула: ${paths}. ` +
                'Сохраните их вне основной копии и выполните ocw resume.',
            );
          }
          if (repair.code === 0) {
            appendJournal(attempt.dir, {
              stage: 'git',
              event: 'repair',
              status: outcome.changed.length ? 'ok' : 'info',
              detail: outcome.text,
            });
            if (outcome.changed.length)
              await noteTask(
                `Основная копия воркера: служба гигиены вылечила остатки, очередь продолжается — ${outcome.text}.`,
              );
          } else if (unsupported) {
            appendJournal(attempt.dir, {
              stage: 'git',
              event: 'repair',
              status: 'info',
              detail: 'служба гигиены не поддерживает --repair-main — действует проверка чистоты',
            });
          } else {
            appendJournal(attempt.dir, {
              stage: 'git',
              event: 'repair',
              status: 'error',
              detail: `служба гигиены не ответила: ${
                repair.timedOut ? `таймаут ${REPAIR_TIMEOUT_MS} мс` : `код ${repair.code ?? '—'}`
              }${repair.stderr ? `: ${redact(repair.stderr.replace(/\s+/g, ' ')).slice(-300)}` : ''}`,
            });
          }
        }
        const dirty = (await git(project.repo, 'status', '--porcelain')).stdout.trim();
        if (dirty) throw new Error(`Основной clone должен быть чистым и на main: ${dirty.slice(0, 300)}`);
        preparingGit = false;
        if (!attempt.pilot && !preparationProfile) await prepareMain(project.repo, env);
        appendJournal(attempt.dir, {
          stage: 'git',
          event: 'dependencies',
          status: 'ok',
          detail: preparationProfile
            ? 'Подготовка: установка зависимостей по правилам целевого repo выполняется агентом'
            : 'npm ci',
        });
      },
      {
        // Под тем же замоком идёт подготовка выпуска (worker.mjs, releaseStage): её проверки
        // длятся минутами, поэтому ждать замок можно час — иначе запуск слота сорвётся.
        timeoutMs: 3600000,
        onWait: () =>
          appendJournal(attempt.dir, {
            stage: 'git',
            event: 'lock',
            status: 'info',
            detail: 'основная копия готовится другим слотом — жду',
          }),
      },
    );
  }
  if (!attempt.pilot) {
    // Запись в origin — до запуска агента, теми же опциями ssh, что и сдача: чтение публичного репозитория
    // проходит с любым ключом, а отказ всплывает только на сдаче — после часов работы агента.
    appendJournal(attempt.dir, {
      stage: 'git',
      event: 'write-access',
      status: 'info',
      detail: 'dry-run push из основной копии и всех подмодулей',
    });
    const access = await checkWriteAccess(project.repo, { env });
    if (!access.ok) {
      appendJournal(attempt.dir, {
        stage: 'git',
        event: 'write-access',
        status: 'error',
        detail: redact(access.message).slice(0, 300),
        error: { message: redact(access.message), ...access.failure },
        pre: true,
      });
      // Отказ записи ломает каждую следующую задачу, как и сломанная основная копия: очередь — на паузу.
      throw Object.assign(
        new Error(access.message),
        access.kind === 'denied' ? { setupBlocked: true } : { network: access.failure, networkLike: true },
      );
    }
    appendJournal(attempt.dir, {
      stage: 'git',
      event: 'write-access',
      status: 'ok',
      detail: access.targets.map((target) => `${target.name}: ${target.url || 'запись есть'}`).join(', '),
    });
  } else {
    appendJournal(attempt.dir, {
      stage: 'git',
      event: 'write-access',
      status: 'info',
      detail: 'Пилот только для review: проверка прав публикации не нужна.',
    });
  }
  appendJournal(attempt.dir, { stage: 'tracker', event: 'start', status: 'info', detail: `dev #${task.devId}` });
  // Старые локальные записи без поколения дополняем один раз; известное поколение не освежаем:
  // оно должно отклонить попытку из предыдущей постановки задачи в очередь.
  const generation =
    task.queueGeneration > 0 ? task.queueGeneration : (await dev('GET', `tasks/${task.devId}`)).task?.queueGeneration;
  await dev('POST', `tasks/${task.devId}/start`, {
    ...(!attempt.pilot && { branch: attempt.branch }),
    // The tracker must compare this revision atomically with the queue claim. Legacy tracker
    // versions reject artifactOnlyAdmission before changing task state, so this mode cannot silently start.
    ...(artifactAdmission && { artifactOnlyAdmission: true }),
    ...(config.agentName.toLowerCase() === 'ocworker' && {
      queueClaim: {
        id: task.id,
        generation,
        ...(artifactAdmission && {
          admission: { devId: task.devId, project: task.project, rev: artifactAdmission.trackerRev },
        }),
      },
    }),
    note: `Запуск очереди ${task.id}, попытка ${task.attempts.length}.${attempt.recovery ? ` Продолжение сессии попытки ${attempt.recovery.from}.` : ''}`,
  }).catch((e) => {
    // Незавершённый предшественник (связи blocks) — не провал попытки, а ожидание зависимости:
    // трекер не отдаёт задачу в работу. Очередь исчерпала бы попытки на задаче, которая ещё не готова.
    if (/HTTP 409/.test(e.message) && /заблокирована/.test(e.message))
      throw Object.assign(new Error(e.message), { dependencyBlocked: true, retryAfterMs: e.retryAfterMs });
    throw e;
  });
  appendJournal(attempt.dir, { stage: 'tracker', event: 'start', status: 'ok', detail: `dev #${task.devId}` });
  const detail = await dev('GET', `tasks/${task.devId}?notes=20`);
  // План попытки — крупные подзадачи из чек-листа. Ведущий дополняет его по ходу, поэтому обновляем
  // не только на старте: секции прогресса на сайте должны совпадать с тем, что он реально раздаёт.
  setPlan(detail.task?.checklist);
  let planBusy = false;
  startPlanRefresh(async () => {
    if (planBusy) return;
    planBusy = true;
    try {
      const { task: card } = await dev('GET', `tasks/${task.devId}`);
      setPlan(card?.checklist);
    } catch {
      /* План — наблюдение: сбой трекера не должен мешать работе агента. */
    } finally {
      planBusy = false;
    }
  });
  let base;
  if (attempt.pilot) {
    base = pilotSnapshot.commit;
  } else if (attempt.recovery) {
    base = attempt.recovery.base;
    fs.writeFileSync(path.join(attempt.dir, 'base.txt'), base);
  } else {
    appendJournal(attempt.dir, { stage: 'git', event: 'worktree', status: 'info', detail: attempt.branch });
    await git(project.repo, 'worktree', 'add', '-b', attempt.branch, attempt.worktree, 'main');
    base = (await git(attempt.worktree, 'rev-parse', 'HEAD')).stdout.trim();
    fs.writeFileSync(path.join(attempt.dir, 'base.txt'), base);
    appendJournal(attempt.dir, {
      stage: 'git',
      event: 'worktree',
      status: 'ok',
      detail: `${attempt.branch} @ ${base.slice(0, 12)}`,
    });
    if (!attempt.pilot && fs.existsSync(path.join(project.repo, '.env.local')))
      fs.copyFileSync(path.join(project.repo, '.env.local'), path.join(attempt.worktree, '.env.local'));
  }
  if (!attempt.pilot && fs.existsSync(path.join(attempt.worktree, '.gitmodules'))) {
    appendJournal(attempt.dir, {
      stage: 'git',
      event: 'submodule',
      status: 'info',
      detail: attempt.recovery
        ? 'подмодули продолжения (сохраняем HEAD и правки)'
        : 'подмодули (локальные объекты основной копии)',
    });
    await prepareTools(project.repo, attempt.worktree, { env, preserveInitialized: Boolean(attempt.recovery) });
    appendJournal(attempt.dir, { stage: 'git', event: 'submodule', status: 'ok', detail: 'подмодули worktree' });
  }

  const links = attempt.pilot ? null : await prepareWorkspaces(project.repo, attempt.worktree);
  if (links) appendJournal(attempt.dir, { stage: 'git', event: 'workspaces', status: 'ok', detail: links });
  if (!attempt.pilot && executionProfile === 'npm-library') await prepareMain(attempt.worktree, env);
  const workflowRepo = config.workflowRepo ?? project.repo;
  const trackerArgs =
    config.trackerCommand ??
    (config.workflowRepo ? ['node', path.join(config.workflowRepo, 'scripts/mcp-call.mjs'), 'tfc-plans-dev'] : null);
  if (
    !attempt.pilot &&
    standaloneProfile &&
    (!Array.isArray(trackerArgs) || !trackerArgs.length || trackerArgs.some((x) => typeof x !== 'string'))
  )
    throw new Error('Самостоятельному профилю нужна явная trackerCommand либо workflowRepo для внешнего трекера');
  const trackerCommand = trackerArgs
    ? trackerArgs.map((x) => "'" + x.replaceAll("'", "'\\''") + "'").join(' ')
    : `node ${workflowRepo}/scripts/mcp-call.mjs tfc-plans-dev`;
  // Факты стенда собирает воркер, а не модель: иначе «стенд недоступен» пишется без единого вызова.
  const stand = attempt.pilot
    ? { skipped: true, reason: 'Локальный пилот без внешних инструментов' }
    : standaloneProfile
      ? { skipped: true, reason: 'Подготовка самостоятельного репозитория не требует игрового стенда' }
      : await standSelfCheck(attempt, workflowRepo, env);
  const instructions = attempt.pilot
    ? `Ограниченный пилот FreeLLMAPI. Исправления и отчёт пиши по-русски.
Работай только с исходниками и документацией в текущей рабочей копии. Доступны чтение, поиск и редактирование; shell и внешние инструменты не предоставляются.
Не отправляй, не публикуй, не закрывай карточку и не отмечай проверки, которые не запускал. В конце перечисли изменения и предложи команды для проверки ревьюером.
Проверенный объём документации: ${pilotScope.prompt}
${pilotScope.expectedFile ? `Один итоговый файл в корне: ${pilotScope.expectedFile} (UTF-8, непустой, до 16 КиБ и 200 строк). Не меняй входные документы и не создавай другие файлы. Ответ в чате не заменяет файл.` : ''}
`
    : `Ты автономный OpenCode Worker. Отвечай и пиши отчёты по-русски.
${attempt.recovery ? `Это продолжение прерванной попытки ${attempt.recovery.from} в той же сессии и worktree. Сначала проверь git status/diff, свою историю, журнал dev-задачи и связанные worktrees SDK. Сохрани незакоммиченные изменения; не начинай реализацию заново и не повторяй уже выполненные внешние действия. Заверши незаконченные проверки и выпуск.` : ''}
${attempt.recovery?.note === 'false-blocker' ? 'Прошлая попытка заявила недоступность стенда, не вызвав ни одного стендового инструмента, хотя самопроверка воркера прошла. Это не факт, а незавершённая работа: выполни инструмент и приложи его вывод, повторять заявление без вызова нельзя.' : ''}
Текущее устройство: ${os.hostname()} (${process.platform}), а не компьютер владельца.
${config.hostContext ?? ''}
${standaloneProfile ? 'Самостоятельный профиль: только подготовка кода, собственные проверки, merge/push. Не выполняй npm publish, deploy:site, установку/перезапуск production или смену хостовых конфигов. Общие процедуры TFC не заменяют правила целевого repo.' : ''}
Работай по AGENTS.md целевого репозитория и стандартным навыкам проекта, включая dev-session, проверки, ship, merge, push и deploy.
${preparationProfile ? 'Общие навыки TFC для справки, действуют правила AGENTS.md выбранного repo.' : `Общие навыки TFC доступны в ${workflowRepo}/.claude/skills.`} Исходники отдельного ядра стенда: ${config.standRepo ?? 'не настроены'}.
Для задач по SDK стенда читай его собственные AGENTS.md, README.md, INSTALL.md и MIGRATION.md; не правь установленный read-only выпуск.
${stand?.skipped ? '' : 'Живая приёмка идёт через мост отправителя: stand_runtime, stand_jobs, stand_submit, stand_wait, stand_log,\npack_client, addon_stand — тем же путём, что у воркера, без SSH к master и без socket/CAS.\n'}
${standFactsText(stand)}
Не выдавай fixture-проверки за живую приёмку и не обходи права стенда.
Пользователь явно разрешил стандартный выпуск для задач этой очереди. Соблюдай ограничения и отдельные подтверждения, которые требуют навыки.
Dev-задача уже взята от имени ${config.agentName}; отдельный worktree уже создан: ${attempt.worktree}, ветка ${attempt.branch}.
Абсолютные пути Mac из примеров навыков заменяй фактическими путями этого сервера.
Не создавай ещё один worktree. Основной clone ${project.repo} остаётся на main и открыт только для чтения: не создавай и не меняй в нём файлы — ни во время работы, ни после ship; всё новое, включая документацию, вноси в свой worktree до ship. Не бери другие dev-задачи.
${
  strayFiles.length
    ? `Перед запуском из основной копии в ${strayDir} перенесены чужие незакоммиченные файлы: ${strayFiles.slice(0, 20).join(', ')}${strayFiles.length > 20 ? ', …' : ''}. Если они нужны этой задаче — скопируй их к себе в worktree; обратно в основную копию не возвращай.
`
    : ''
}Для dev tracker используй shell MCP: ${trackerCommand} <tool> '<json>'.
План работы — пункты чек-листа dev-задачи: до делегирования зафиксируй крупные подзадачи пунктами
(dev_check add/edit), отмечай пункт (dev_check done) сразу после приёмки. По этим пунктам сайт показывает прогресс.
Git-инструменты этого MCP относятся только к TFC clone ${workflowRepo}. Для другого репозитория выполняй Git по его AGENTS.md
из его worktree, не сливай его ветку через TFC ship. Доступны npm, git и средства деплоя сайта.
Если не хватает утилиты, сначала проверь PATH, доступные аналоги и зависимости репозитория.
По возможности установи её без root в собственный HOME (например, ~/.local/bin, отдельный Python venv)
из официального источника с закреплённой версией; не запускай скачанные shell-скрипты через curl | sh.
Не меняй системные пакеты, права, sandbox, службы и общие конфиги ради обхода ограничения.
Безопасный временный аналог допустим, если сохраняет смысл проверки и правила проекта.
Если нужна установка администратором или обход оставляет ограничение, создай связанную dev-задачу:
утилита и версия, зачем нужна, источник/пакет, команды установки и проверки; продолжай независимую работу.
Не повторяй бесконечно отсутствующую команду и не выдавай обход за полноценную проверку.
Если для нужного деплоя нет инструмента, доступа или среды, создай dev-задачу (dev_create) с описанием:
что задеплоить; исходный репозиторий, ветка, полный SHA/артефакт; целевой сервер/сервис/путь;
точные команды и порядок; чего не хватает; как проверить. Свяжи её с исходной задачей и укажи ссылку в итоговом отчёте.
Ошибку или ограничение, которое не устранить в рамках задачи (среда, доступ, установка, чужой сервис), не оставляй
только в логах: вынеси её в отдельную dev-задачу фикса — dev_create: что ломается, на что влияет, 2–3 пути решения,
как проверить; свяжи её с исходной (dev_link) и перечисли созданные задачи в итоговом отчёте.
Ошибка без задачи фикса считается потерянной.
Не выдавай отложенный деплой за выполненный. Не меняй настройки очереди, systemd и чужих служб. Не выводи секреты.
Книга учёта dev-задачи — часть работы, а не оформление в конце: пункт чек-листа отмечай выполненным
(dev_check tfc-plans-dev через shell MCP) сразу после его проверки, не откладывай на конец;
в конце — итоговый отчёт и закрытие задачи (dev_finish). Попытка без отмеченных пунктов и незакрытой задачей
считается незавершённой.
«Готово» с остатком трекер не принимает: dev_finish и dev_update status=done ответят 409, пока в чек-листе есть
неотмеченные пункты, не закрыт блокирующий предшественник (связь blocks) или сам отчёт заявляет остаток —
«заблокировано», «не выполнено», «не удалось», «осталось». Отчёт пиши прямо: что сделано, что нет; «не проверено»
остатком не считается — это обязательная часть отчёта, а заявленная невыполненная часть — остаток. Остаток, который
нельзя выполнить сейчас, выноси отдельной задачей: dev_create — что осталось, 2–3 пути решения, как проверить;
сослись на новую задачу и на исходную (#номера в тексте), затем убери вынесенные пункты (dev_check remove) и
переформулируй отчёт: невыполненного в нём больше нет, остаток назван ссылкой на новую задачу. Если работу продолжит
другой исполнитель — оставь карточку открытой, не закрывай. force=true с причиной в note — только по решению
пользователя; закрывать с невыполненным остатком молча нельзя.
После выполнения сохрани итоговый отчёт, результаты проверок и сведения о выпуске в dev tracker согласно навыкам.
Если требуется ответ человека — зафиксируй блокировку в tracker и завершись с пояснением; не жди ввода бесконечно.

Исходный текст пользователя:
${task.text}

Текущая карточка из dev tracker:
${JSON.stringify(detail, null, 2)}
`;
  const promptFile = path.join(attempt.dir, 'prompt.txt');
  fs.writeFileSync(promptFile, instructions, { mode: 0o600 });
  const modelWorkspace = pilotSnapshot?.workspace ?? attempt.worktree;
  const modelEnv =
    artifactAdmission && slot !== SLOT_FREELLM
      ? nvidiaArtifactEnvironment({
          home: fs.mkdtempSync(path.join(attempt.dir, 'pilot-home-')),
          ...artifactAdmission,
        })
      : attempt.pilot
        ? pilotOpenCodeEnvironment({
            home: fs.mkdtempSync(path.join(attempt.dir, 'pilot-home-')),
            config,
            key: env.FREELLMAPI_API_KEY,
          })
        : env;
  const pilotSteps = new Set();
  let pilotBudgetExceeded = false;
  nativeSession = await startOpenCodeSession({
    command: config.opencode,
    cwd: modelWorkspace,
    env: modelEnv,
    title: attempt.pilot ? 'Documentation pilot' : `Dev #${task.devId} / ${task.id}`,
    sessionId: attempt.recovery?.sessionId,
    identity: {
      agent: useAdvisor ? 'ocw-advisor' : undefined,
      model: executionModel,
      tierNotice: useAdvisor ? config.modelDelegation?.[config.modelTier]?.detail : undefined,
    },
    delegation: attempt.pilot ? {} : (config.modelDelegation ?? {}),
    childIdleTimeoutMs: config.childIdleTimeoutMs,
    onUsage: (usage) => {
      Object.assign(progress, usage);
      saveProgress();
    },
    emit: (event) => {
      if (attempt.pilot && event.k === 'step' && event.status === 'running') {
        pilotSteps.add(event.id);
        if (pilotSteps.size > 12 && !pilotBudgetExceeded) {
          pilotBudgetExceeded = true;
          void nativeSession.stop().catch(() => {});
        }
      }
      if (event.k === 'tool' && ['running', 'completed', 'error'].includes(event.status)) toolUsed = true;
      if (event.k === 'tool') {
        if (
          event.status === 'running' &&
          event.name !== 'subagent' &&
          standToolTouched(event.name, event.title, event.input)
        )
          activeStandTools.add(event.id);
        if (['completed', 'error'].includes(event.status)) activeStandTools.delete(event.id);
        const waitingForStand = activeStandTools.size > 0;
        if (progress.waitingForStand !== waitingForStand) {
          progress.waitingForStand = waitingForStand;
          saveProgress(true);
        }
      }
      if (event.k === 'text') {
        progress.lastText = event.text ?? '';
        saveProgress();
      }
      sessionLine(event);
    },
    redact,
    secrets: () => [...proxySecrets, ...secrets],
    diagnostic: (message) => log(`${message}\n`),
  });
  sessionId = nativeSession.sessionId;
  progress.sessionId = sessionId;
  progress.rootSessionId = sessionId;
  saveProgress(true);
  secrets.push(
    nativeSession.env.OPENCODE_PASSWORD,
    Buffer.from(`opencode:${nativeSession.env.OPENCODE_PASSWORD}`).toString('base64'),
  );
  fs.writeFileSync(path.join(attempt.dir, 'agent-started'), String(Date.now()), { mode: 0o600 });
  agentStarted = true;
  progress.state = 'running';
  saveProgress(true);
  appendJournal(attempt.dir, {
    stage: 'model',
    event: 'spawn',
    status: 'info',
    detail: `${slot}:${executionModel}${attempt.recovery ? `, продолжение ${attempt.recovery.sessionId}` : ''}`,
  });
  const executionStartedAt = Date.now();
  const child = spawn(
    config.opencode,
    [
      'run',
      '--server',
      nativeSession.url,
      '--auto',
      '--format',
      'json',
      '--session',
      sessionId,
      '--model',
      executionModel,
      ...(useAdvisor ? ['--agent', 'ocw-advisor'] : []),
      '--title',
      attempt.pilot ? 'Documentation pilot' : `Dev #${task.devId} / ${task.id}`,
      '--file',
      promptFile,
      'Выполни задачу и инструкции из приложенного файла.',
    ],
    { cwd: modelWorkspace, env: nativeSession.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const consume = (stream, structured) => {
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    lines.on('line', (line) => {
      log(redact(line).slice(0, 1048576) + '\n');
      if (!structured) return;
      try {
        const event = JSON.parse(line);
        const eventSession = event.sessionID ?? event.sessionId ?? event.session?.id ?? event.part?.sessionID;
        const isRootEvent = !eventSession || eventSession === sessionId;
        if (event.type?.includes('tool') || event.part?.type === 'tool') toolUsed = true;
        if (isRootEvent && (event.type === 'error' || event.part?.type === 'error')) {
          errorEvent = redact(JSON.stringify(event));
          errorInfo = describeFailure(event);
          progress.errors++;
          appendJournal(attempt.dir, {
            stage: 'model',
            event: 'error',
            status: 'error',
            detail: errorInfo.message.slice(0, 300),
            error: { message: errorInfo.message, ...errorInfo.failure },
          });
        }
        if (isRootEvent && (event.type === 'text' || event.part?.type === 'text'))
          lastText += (event.part?.text ?? event.text ?? '') + '\n';
        lastText = lastText.slice(-60000);
        // stdout CLI нужен прогрессу/retry; снимки транскрипта идут из нативного канала без дублей.
        // Прогресс попытки для снимка воркера
        const p = event.part ?? event;
        const tool = p.type === 'tool' || event.type === 'tool-use' ? toolEvent(event) : null;
        if (tool) {
          if (useAdvisor && tool.name === 'subagent') {
            const agent = p.state?.input?.agent;
            const tier = /^ocw-tier-([sabc])$/.exec(agent ?? '')?.[1]?.toUpperCase();
            const selection = config.modelDelegation?.[tier];
            appendJournal(attempt.dir, {
              stage: 'model',
              event: 'delegation',
              status: p.state?.status === 'error' ? 'error' : 'info',
              detail: `${agent ?? 'неизвестный исполнитель'}: ${selection?.detail ?? 'нет назначения'}`,
              requestedTier: tier ?? null,
              model: selection?.id ?? null,
            });
          }
          progress.toolCalls++;
          progress.lastTools.push(tool);
          saveProgress();
          // История инструментов отдельным потоком: по ней видно ход работы без разбора журнала OpenCode
          const toolState = p.state?.status ?? event.state?.status ?? null;
          const failed = toolState === 'error';
          if (failed) progress.toolErrors++;
          appendTool(attempt.dir, {
            name: tool.name,
            title: tool.title ?? null,
            status: failed ? 'error' : toolState === 'completed' ? 'ok' : 'info',
            ...(failed
              ? { error: redact(String(p.state?.error ?? p.error ?? 'ошибка инструмента')).slice(0, 300) }
              : {}),
          });
          appendJournal(attempt.dir, {
            stage: 'tool',
            event: 'call',
            status: failed ? 'error' : toolState === 'completed' ? 'ok' : 'info',
            detail: `${tool.name}${tool.title ? `: ${tool.title}` : ''}`.slice(0, 300),
            tool: tool.name,
          });
          // Стендовый вызов (в том числе через shell MCP и addon-stand) — доказательство, что агент проверял.
          if (standToolTouched(tool.name, tool.title, JSON.stringify(p.state?.input ?? ''))) standTouched = true;
        }
        if (isRootEvent && (event.type === 'text' || p.type === 'text')) {
          progress.lastText = lastText;
          saveProgress();
        }
        const retry = event.error?.retryAfter ?? event.retryAfter ?? event.error?.headers?.['retry-after'];
        if (isRootEvent && retry !== undefined) {
          retryAfterMs = retryAfter(retry);
          progress.delays++;
        }
      } catch {
        /* Диагностика OpenCode может содержать обычный текст. */
      }
    });
    return new Promise((r) => lines.on('close', r));
  };
  const outputs = [consume(child.stdout, true), consume(child.stderr, false)];
  const exit = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  await Promise.all(outputs);
  try {
    await nativeSession.finish();
  } catch {
    sessionLine({
      k: 'error',
      t: Date.now(),
      text: 'Не удалось дочитать поток OpenCode; доступен сырой журнал попытки.',
    });
  }
  await nativeSession.stop();
  if (pilotBudgetExceeded) throw new Error('FreeLLMAPI pilot: лимит в 12 шагов достигнут, результат не принят');
  if (nativeSession.failure) throw nativeSession.failure;
  const confirmed = confirmedExecution({
    exit,
    sessionId,
    startedAt: executionStartedAt,
    evidence: nativeSession.terminalEvidence,
    errorEvent,
    failure: nativeSession.failure,
  });
  const completionWarning = confirmed
    ? 'CLI OpenCode вернул код 1, но сервер подтвердил свежее успешное завершение сессии'
    : null;
  if (confirmed) {
    log(`${completionWarning}\n`);
    appendJournal(attempt.dir, {
      stage: 'model',
      event: 'exit-confirmed',
      status: 'warning',
      detail: completionWarning,
      code: exit.code,
      terminal: nativeSession.terminalEvidence,
    });
  }
  if ((exit.code !== 0 && !confirmed) || errorEvent) {
    const failure = errorInfo?.failure ?? {
      operation: 'model',
      endpoint: '',
      status: null,
      cause: { code: null, message: message0(errorEvent) },
    };
    appendJournal(attempt.dir, {
      stage: 'model',
      event: 'exit',
      status: 'error',
      detail: `код ${exit.code ?? '—'}${exit.signal ? `, сигнал ${exit.signal}` : ''}`,
      error: { message: errorInfo?.message ?? failure.cause.message, ...failure },
    });
    throw Object.assign(new Error(errorEvent ?? `OpenCode завершился: ${exit.signal ?? exit.code}`), {
      retryAfterMs,
      network: failure,
    });
  }
  // Ложная блокировка: «стенд недоступен» без единого стендового вызова при зелёной самопроверке.
  // Попытка заканчивается не успехом, а ошибкой: следующая продолжит ту же сессию с фактами проверки.
  if (stand?.ok && !standTouched && claimsStandUnavailable(lastText)) {
    const message =
      'Ложная блокировка: попытка заявила недоступность стенда, хотя самопроверка воркера прошла и ни один стендовый инструмент не вызывался';
    appendJournal(attempt.dir, {
      stage: 'stand',
      event: 'false-blocker',
      status: 'error',
      detail: message,
      claim: redact(lastText).slice(-800),
    });
    throw Object.assign(new Error(message), { falseBlocker: true, retryable: true, resumeable: true });
  }
  let pilotArtifact = null;
  if (attempt.pilot && pilotScope.expectedFile) {
    try {
      pilotArtifact = await verifyPilotArtifact(pilotSnapshot, pilotScope.expectedFile);
    } catch (error) {
      const detail = error?.code ? 'не удалось безопасно прочитать результат' : error.message;
      throw Object.assign(new Error(`FreeLLMAPI pilot: Markdown-артефакт не принят: ${detail}`), {
        pilotArtifactFailed: true,
      });
    }
  }
  let commits = [];
  if (!attempt.pilot) {
    const repo = fs.existsSync(attempt.worktree) ? attempt.worktree : project.repo;
    commits = (await git(repo, 'log', '--format=%H', `${base}..HEAD`)).stdout.trim().split('\n').filter(Boolean);
  }
  appendJournal(attempt.dir, {
    stage: 'git',
    event: 'commits',
    status: 'ok',
    detail: `коммитов: ${commits.length}`,
  });
  save({
    ok: true,
    commits,
    ...(!attempt.pilot && { branch: attempt.branch }),
    ...(attempt.pilot
      ? {
          pilotReviewDirectory: path.basename(modelWorkspace),
          pilotSourceRevision: pilotSnapshot.commit,
          ...(pilotArtifact && { pilotArtifact }),
          completionKind: 'warning',
          warning: 'Пилот: только локальный результат для ручной проверки; нет доставки, выпуска или закрытия задачи.',
        }
      : completionWarning
        ? {
            warning: completionWarning,
            completionKind: 'warning',
            terminal: nativeSession.terminalEvidence,
          }
        : {}),
  });
  // Последний пункт чек-листа мог быть отмечен только что — забираем план перед финальной записью.
  await planRefresh?.();
  stopPlanRefresh();
  finishProgress('done');
}
/** Текст ошибки из события OpenCode: событие может быть строкой JSON. */
function message0(value) {
  if (!value) return 'ошибка модели';
  try {
    const parsed = JSON.parse(value);
    return String(parsed?.error?.message ?? parsed?.message ?? value).slice(0, 300);
  } catch {
    return String(value).slice(0, 300);
  }
}
main().catch(async (e) => {
  await nativeSession?.stop();
  const message = redact(e.message);
  const failure = e.network ?? errorInfo?.failure ?? null;
  log(`\nОшибка: ${message}\n`);
  sessionLine({ k: 'error', t: Date.now(), text: message.slice(0, 4000) });
  // Сбой сети узнаётся и по тексту: ssh и провайдер не всегда отдают структурированную ошибку
  // («Could not resolve hostname…», «ENETUNREACH: …» без поля code).
  const networkLike =
    e.networkLike === true ||
    isNetworkFailure(failure) ||
    isNetworkFailure({ cause: { message } }) ||
    (preparingGit && /^git: таймаут \d+ мс/.test(message));
  // До старта агента внешних действий ещё нет — повторяется любая ошибка: сеть появится — worker дождётся,
  // при сети — повтор в лимите maxAttempts. После старта новую попытку не запускают (инструменты уже
  // действовали вовне): сетевой сбой помечается продолжаемым, и следующая попытка продолжит ту же сессию.
  const safety = retrySafety({ agentStarted, toolUsed, errorEvent: !!errorEvent, networkLike });
  // Ложная блокировка — не сбой среды: продолжаем ту же сессию с фактами самопроверки стенда.
  const retryable = e.pilotArtifactFailed ? false : e.falseBlocker ? true : safety.retryable;
  const resumeable = e.pilotArtifactFailed ? false : e.falseBlocker ? Boolean(sessionId) : safety.resumeable;
  appendJournal(attempt.dir, {
    stage: 'worker',
    event: 'error',
    status: 'error',
    detail: message.slice(0, 300),
    ...(failure ? { error: { message, ...failure } } : { error: { message } }),
    // Сбой до старта агента: внешних действий не было, повтор не зацикливание (loop.mjs пропускает pre)
    ...(agentStarted ? {} : { pre: true }),
  });
  save({
    ok: false,
    error: message,
    ...(attempt.pilot && !agentStarted && { pre: true }),
    ...(e.setupBlocked || (preparingGit && !networkLike) ? { setupBlocked: true } : {}),
    ...(e.falseBlocker ? { falseBlocker: true } : {}),
    ...(e.pilotArtifactFailed ? { pilotArtifactFailed: true } : {}),
    ...(e.dependencyBlocked ? { dependencyBlocked: true } : {}),
    retryable,
    resumeable,
    retryAfterMs: e.retryAfterMs ?? retryAfterMs,
    ...(failure ? { network: failure } : {}),
  });
  stopPlanRefresh();
  finishProgress('error', message);
  process.exitCode = 1;
});
