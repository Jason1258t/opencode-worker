#!/usr/bin/env node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { checkpointWorktree } from './save-worktree.mjs';
import { classifyAttemptStage } from './attempt-stage.mjs';
import { createToolRecoveryEvidence, watchMemoryStop } from './interruption-recovery.mjs';
import { observeNvidiaNativeTransient } from './nvidia-failover.mjs';
import { hasUnknownBaseChanges } from './registered-worktrees.mjs';
import { runOrdinaryCode } from './ordinary-runtime.mjs';
import { makePilotWorkspace, pilotArtifactName, verifyPilotArtifact } from './pilot-workspace.mjs';
import { automaticReleaseOwnsDelivery, projectProfile } from './project-profiles.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import {
  checkWriteAccess,
  installedScriptsReadEngine,
  prepareMain,
  prepareTools,
  prepareWorkspaces,
  withMainCloneLock,
} from './workspaces.mjs';
import { planMainCloneCleanup, applyMainCloneCleanup } from './main-clone-cleanup.mjs';
import { git, run } from './process.mjs';
import { isolateProviderEnvironment, PILOT_MODEL, readOptionalEnvironment } from './config.mjs';
import { retryAfter } from './retry.mjs';
import { startOpenCodeSession, confirmedExecution, readProfile, readInstructions } from './opencode-session.mjs';
import { compactEvents } from './opencode-events.mjs';
let nativeSession;
let preparingGit = false;
let failureStage = 'initialization';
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
function saveUsage() {
  try {
    const rows = nativeSession?.usage?.() ?? [];
    if (!Array.isArray(rows) || !rows.length) return;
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
  const { t: _t, ...content } = event;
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
const recoveryTools = createToolRecoveryEvidence();
let nvidiaNativeObservation = null;
function save(result) {
  const out = {
    ...result,
    ...(nvidiaNativeObservation?.read() && { nvidiaNativeTransient: nvidiaNativeObservation.read() }),
    modelStats: modelStats(),
    sessionId,
    provenance: {
      queueId: task.id,
      queueGeneration: task.queueGeneration,
      attemptNumber: attempt.number,
      rootSessionId: sessionId,
    },
    toolUsed,
    completedReadOnlyTools: recoveryTools.completedReadOnly(),
    agentStarted,
    finishedAt: Date.now(),
    result: redact(lastText).slice(-60000),
  };
  fs.writeFileSync(resultFile + '.tmp', JSON.stringify(out, null, 2), { mode: 0o600 });
  saveUsage(); // Метрики записаны до публикации терминального результата.
  fs.renameSync(resultFile + '.tmp', resultFile);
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

async function main() {
  if (Object.hasOwn(attempt, 'ordinaryAdmission')) {
    const fileEnv = readOptionalEnvironment(config.environmentFile);
    secrets = [fileEnv.FREELLMAPI_API_KEY, fileEnv.TFC_PACK_TOKEN, fileEnv.OCW_TASK_TOKEN].filter(Boolean);
    const review = await runOrdinaryCode({
      config,
      project,
      task,
      attempt,
      slot,
      fileEnv,
      redact,
      onUsage: (usage) => {
        Object.assign(progress, usage);
        saveProgress();
      },
      onEvent: (event) => {
        if (event.k === 'tool') toolUsed = true;
        sessionLine(event);
      },
      onStart: (session) => {
        sessionId = session;
        progress.sessionId = session;
        progress.rootSessionId = session;
        fs.writeFileSync(path.join(attempt.dir, 'agent-started'), String(Date.now()), { mode: 0o600 });
        agentStarted = true;
        progress.state = 'running';
        saveProgress(true);
      },
    });
    save({ ok: true, ...review });
    finishProgress('done');
    return;
  }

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
  const fileEnv = readOptionalEnvironment(config.environmentFile);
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
  isolateProviderEnvironment(env, config, slot);
  const pilotScope = attempt.pilot ? config.freellmapiPilotFiles?.[task.devId] : null;
  if (attempt.pilot) {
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
    privateRoute: config.trackerPrivateRoute,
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
    failureStage = 'git';
    preparingGit = true;
    // Основная копия общая для обоих слотов: fetch, merge и npm ci нельзя выполнять одновременно —
    // второй слот ждёт первый под замком (иначе npm ci двух слотов ломает общий node_modules).
    await withMainCloneLock(
      project.repo,
      async () => {
        // Из неизвестной грязной копии ничего не переносим, даже при отсутствии службы гигиены.
        const dirtyBefore = await hasUnknownBaseChanges(project.repo, input.recordedWorktrees);
        if (dirtyBefore) {
          if (!project.ownedMainCleanup)
            throw new Error('В основной копии есть изменения без подтверждённого происхождения; ничего не трогаю');
          try {
            const plan = planMainCloneCleanup(project.repo, project.ownedMainCleanup);
            appendJournal(attempt.dir, {
              stage: 'git',
              event: 'known-cleanup-plan',
              status: 'info',
              detail: `Проверено путей для точечной очистки: ${plan.files}`,
            });
            const count = applyMainCloneCleanup(project.repo, project.ownedMainCleanup, plan, attempt.dir);
            appendJournal(attempt.dir, {
              stage: 'git',
              event: 'known-cleanup',
              status: 'ok',
              detail: `Исправлено подтверждённых путей: ${count}; исходные байты сохранены в каталоге попытки`,
            });
          } catch (e) {
            const message = String(e.message).startsWith('Безопасная очистка основной копии: ')
              ? e.message
              : 'Достоверность состояния основной копии не подтверждена; остановка без догадок';
            throw new Error(message);
          }
        }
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
          // История main диагностируется отдельно от очистки файлов (#926); refs и worktree не сбрасываем.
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
          if (refs.code !== 0 || localOnly.code !== 0)
            throw new Error(
              `Основной clone не догоняет origin/main, но не удалось собрать ссылки и коммиты для диагностики: ${(
                merge.stderr || merge.stdout
              )
                .trim()
                .slice(-500)}`,
            );
          if (stray.length)
            throw new Error(
              `Основной clone не догоняет origin/main, а коммиты ${stray
                .slice(0, 5)
                .map((x) => x.slice(0, 8))
                .join(
                  ', ',
                )} достижимы только из локальной main: их нет в origin и в других ветках — не трогаю. Доставка main в origin требует отдельного согласования; не публиковать старые коммиты вслепую.`,
            );
          const dirty = await hasUnknownBaseChanges(project.repo, input.recordedWorktrees);
          if (dirty)
            throw new Error('Основной clone разошёлся с origin/main, но в нём есть незакоммиченное — не трогаю');
          throw new Error(
            'Основной clone разошёлся с origin/main; локальные коммиты видны в других ветках. ' +
              'Нужно отдельно согласовать историю main, основная копия не сбрасывалась.',
          );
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
        const dirty = await hasUnknownBaseChanges(project.repo, input.recordedWorktrees);
        if (dirty) throw new Error('Основной clone должен быть чистым и на main: есть неподтверждённые изменения');
        preparingGit = false;
        if (!attempt.pilot && !preparationProfile)
          await prepareMain(project.repo, env, { recordedWorktrees: input.recordedWorktrees });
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
  failureStage = 'tracker-read';
  const generation =
    task.queueGeneration > 0 ? task.queueGeneration : (await dev('GET', `tasks/${task.devId}`)).task?.queueGeneration;
  failureStage = 'tracker-claim';
  await dev('POST', `tasks/${task.devId}/start`, {
    ...(!attempt.pilot && { branch: attempt.branch }),
    ...(config.agentName.toLowerCase() === 'ocworker' && { queueClaim: { id: task.id, generation } }),
    note: `Запуск очереди ${task.id}, попытка ${task.attempts.length}.${attempt.recovery ? ` Продолжение сессии попытки ${attempt.recovery.from}.` : ''}`,
  }).catch((e) => {
    // Незавершённый предшественник (связи blocks) — не провал попытки, а ожидание зависимости:
    // трекер не отдаёт задачу в работу. Очередь исчерпала бы попытки на задаче, которая ещё не готова.
    if (/HTTP 409/.test(e.message) && /заблокирована/.test(e.message))
      throw Object.assign(new Error(e.message), { dependencyBlocked: true, retryAfterMs: e.retryAfterMs });
    throw e;
  });
  appendJournal(attempt.dir, { stage: 'tracker', event: 'start', status: 'ok', detail: `dev #${task.devId}` });
  failureStage = 'tracker-read';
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

  const links = attempt.pilot ? null : await prepareWorkspaces(project.repo, attempt.worktree, { env });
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
  failureStage = 'stand';
  const stand = attempt.pilot
    ? { skipped: true, reason: 'Локальный пилот без внешних инструментов' }
    : standaloneProfile
      ? { skipped: true, reason: 'Подготовка самостоятельного репозитория не требует игрового стенда' }
      : await standSelfCheck(attempt, workflowRepo, env);
  const controllerOwnsRelease = automaticReleaseOwnsDelivery(task.project, project);
  let readConfig;
  if (task.project === 'tfc-plans' && !attempt.pilot && !attempt.ordinaryAdmission && !attempt.recovery) {
    try {
      const projectConfig = JSON.parse(fs.readFileSync(path.join(attempt.worktree, 'opencode.json'), 'utf8'));
      // Вложенный worktree получает внешние зависимости из основной копии.
      const installedEngine = installedScriptsReadEngine(attempt.worktree);
      const engine = installedEngine ?? path.join(attempt.worktree, 'scripts/mcp/code-engine.mjs');
      if (fs.existsSync(engine)) {
        createRequire(engine).resolve('quickjs-emscripten');
        readConfig = readProfile(task.project, attempt, env, projectConfig.mcp?.servers?.['tfc-pack-read'], {
          installedScripts: Boolean(installedEngine),
        });
      }
    } catch {
      log('Профиль чтения MCP проекта недоступен, использую штатную конфигурацию.\n');
    }
  }
  const instructions = attempt.pilot
    ? `Ограниченный пилот FreeLLMAPI. Исправления и отчёт пиши по-русски.
Работай только с исходниками и документацией в текущей рабочей копии. Доступны чтение, поиск и редактирование; shell и внешние инструменты не предоставляются.
Не отправляй, не публикуй, не закрывай карточку и не отмечай проверки, которые не запускал. В конце перечисли изменения и предложи команды для проверки ревьюером.
Проверенный объём документации: ${pilotScope.prompt}
${pilotScope.expectedFile ? `Один итоговый файл в корне: ${pilotScope.expectedFile} (UTF-8, непустой, до 16 КиБ и 200 строк). Не меняй входные документы и не создавай другие файлы. Ответ в чате не заменяет файл.` : ''}
`
    : `Ты автономный OpenCode Worker. Отвечай и пиши отчёты по-русски.
${readConfig ? readInstructions : ''}
${attempt.recovery ? `Это продолжение прерванной попытки ${attempt.recovery.from} в той же сессии и worktree. Сначала проверь git status/diff, свою историю, журнал dev-задачи и связанные worktrees SDK. Сохрани незакоммиченные изменения; не начинай реализацию заново и не повторяй уже выполненные внешние действия. Заверши незаконченные проверки и следуй указанному ниже порядку выпуска.` : ''}
${attempt.recovery?.note === 'false-blocker' ? 'Прошлая попытка заявила недоступность стенда, не вызвав ни одного стендового инструмента, хотя самопроверка воркера прошла. Это не факт, а незавершённая работа: выполни инструмент и приложи его вывод, повторять заявление без вызова нельзя.' : ''}
Текущее устройство: ${os.hostname()} (${process.platform}), а не компьютер владельца.
${config.hostContext ?? ''}
${standaloneProfile ? 'Самостоятельный профиль: подготовка кода и собственные проверки; соблюдай указанный ниже порядок выпуска. Не выполняй npm publish, deploy:site, установку/перезапуск production или смену хостовых конфигов. Общие процедуры TFC не заменяют правила целевого repo.' : ''}
Работай по AGENTS.md целевого репозитория и стандартным навыкам проекта, включая dev-session и проверки.
${controllerOwnsRelease ? 'Автоматический выпуск этого проекта выполняет контроллер после твоего завершения. Проверяй и коммить только в назначенном worktree; оставь его и ветку на месте. Не запускай ship, не сливай в main, не отправляй push, не запускай deploy, не удаляй рабочую копию или ветку.' : 'Автоматический выпуск отключён: для ручного выпуска используй стандартные навыки проекта (ship, merge, push и deploy) и их подтверждения.'}
${preparationProfile ? 'Общие навыки TFC для справки, действуют правила AGENTS.md выбранного repo.' : `Общие навыки TFC доступны в ${workflowRepo}/.claude/skills.`} Исходники отдельного ядра стенда: ${config.standRepo ?? 'не настроены'}.
Для задач по SDK стенда читай его собственные AGENTS.md, README.md, INSTALL.md и MIGRATION.md; не правь установленный read-only выпуск.
${stand?.skipped ? '' : 'Живая приёмка идёт через мост отправителя: stand_runtime, stand_jobs, stand_submit, stand_wait, stand_log,\npack_client, addon_stand — тем же путём, что у воркера, без SSH к master и без socket/CAS.\n'}
${standFactsText(stand)}
Не выдавай fixture-проверки за живую приёмку и не обходи права стенда.
Пользователь явно разрешил стандартный выпуск для задач этой очереди. Соблюдай ограничения и отдельные подтверждения, которые требуют навыки.
Dev-задача уже взята от имени ${config.agentName}; отдельный worktree уже создан: ${attempt.worktree}, ветка ${attempt.branch}.
Абсолютные пути Mac из примеров навыков заменяй фактическими путями этого сервера.
Не создавай ещё один worktree. Основной clone ${project.repo} остаётся на main и открыт только для чтения: не создавай и не меняй в нём файлы; всё новое, включая документацию, вноси в свой worktree. Не бери другие dev-задачи.
Для dev tracker используй shell MCP: ${trackerCommand} <tool> '<json>'.
План работы — пункты чек-листа dev-задачи: до делегирования зафиксируй крупные подзадачи пунктами
(dev_check add/edit), отмечай пункт (dev_check done) сразу после приёмки. По этим пунктам сайт показывает прогресс.
Git-инструменты этого MCP относятся только к TFC clone ${workflowRepo}. Для другого репозитория выполняй Git по его AGENTS.md
из его worktree, не сливай его ветку через TFC ship. Доступны npm и git; средства деплоя сайта используй только согласно указанному выше порядку выпуска.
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
  const modelEnv = attempt.pilot
    ? pilotOpenCodeEnvironment({
        home: fs.mkdtempSync(path.join(attempt.dir, 'pilot-home-')),
        config,
        key: env.FREELLMAPI_API_KEY,
      })
    : env;
  const pilotSteps = new Set();
  let pilotBudgetExceeded = false;
  failureStage = 'model';
  nativeSession = await startOpenCodeSession({
    quota: config.passiveQuotaJournal === true ? { config, provider: slot, dir: attempt.dir } : undefined,
    onNativeEvent: (event) => nvidiaNativeObservation?.accept(event),
    onGeneration: (rows) => {
      try {
        const file = path.join(attempt.dir, 'generation.json');
        fs.writeFileSync(file + '.tmp', JSON.stringify(rows), { mode: 0o600 });
        fs.renameSync(file + '.tmp', file);
      } catch {
        /* Метрики не меняют исход выполнения. */
      }
    },
    command: config.opencode,
    cwd: modelWorkspace,
    env: readConfig ? { ...modelEnv, OPENCODE_CONFIG_CONTENT: readConfig } : modelEnv,
    warmRead: Boolean(readConfig),
    title: attempt.pilot ? 'Documentation pilot' : `Dev #${task.devId} / ${task.id}`,
    sessionId: attempt.recovery?.sessionId,
    identity: {
      agent: config.modelTier ? 'ocw-advisor' : undefined,
      model: model ?? config.model,
      tierNotice: config.modelDelegation?.[config.modelTier]?.detail,
    },
    delegation: config.modelDelegation ?? {},
    childIdleTimeoutMs: config.childIdleTimeoutMs,
    onUsage: (usage) => {
      Object.assign(progress, usage);
      saveProgress();
    },
    emit: (event) => {
      recoveryTools.observe(event);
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
  if (slot === 'nvidia' && !attempt.pilot && !attempt.ordinaryAdmission)
    nvidiaNativeObservation = observeNvidiaNativeTransient({ sessionId, model: attempt.model });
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
    detail: `${slot}:${model ?? config.model}${attempt.recovery ? `, продолжение ${attempt.recovery.sessionId}` : ''}`,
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
      model ?? config.model,
      ...(config.modelTier ? ['--agent', 'ocw-advisor'] : []),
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
        if (event.type?.includes('tool') || event.part?.type === 'tool') {
          toolUsed = true;
          recoveryTools.observeCli(event.part?.callID ?? event.callID ?? event.part?.callId ?? event.callId);
        }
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
          if (config.modelTier && tool.name === 'subagent') {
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
  const stopWatcher =
    !attempt.recovery && !attempt.pilot && !attempt.ordinaryAdmission && slot === 'nvidia'
      ? watchMemoryStop(attempt.dir, nativeSession)
      : null;
  const exit = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  const stopping = stopWatcher?.close();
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
  if (stopping) {
    const nonce = await stopping;
    const verified = nonce && (await nativeSession.verifyMemoryStop(executionStartedAt).catch(() => false));
    if (verified) {
      // Сначала публикуем итог. Окончание процесса независимо проверит контроллер.
      save({
        ok: false,
        error: 'Остановка при давлении памяти',
        retryable: false,
        resumeable: false,
        stageEvidence: classifyAttemptStage('model'),
        memoryStop: nonce,
      });
      stopPlanRefresh();
      process.exitCode = 1;
      await nativeSession.stop();
      return;
    }
    await nativeSession.stop();
    throw new Error('Остановка при давлении памяти');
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
  failureStage = 'artifact';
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
  if (!attempt.pilot && controllerOwnsRelease && fs.existsSync(attempt.worktree)) {
    const checkpoint = await checkpointWorktree(attempt.worktree, attempt.branch, task.devId ?? task.id);
    if (checkpoint)
      appendJournal(attempt.dir, {
        stage: 'git',
        event: 'checkpoint',
        status: 'ok',
        detail: `Результат сохранён: ${checkpoint}`,
      });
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
  const ordinaryClaimUncertain = Boolean(attempt.ordinaryAdmission && e.delivery === 'unknown');
  const stageEvidence = ordinaryClaimUncertain
    ? { stage: 'tracker-claim', claimOutcomeUncertain: true }
    : classifyAttemptStage(failureStage, failure);
  log(`\nОшибка: ${message}\n`);
  sessionLine({ k: 'error', t: Date.now(), text: message.slice(0, 4000) });
  // Сбой сети узнаётся и по тексту: ssh и провайдер не всегда отдают структурированную ошибку
  // («Could not resolve hostname…», «ENETUNREACH: …» без поля code).
  const networkLike =
    e.networkLike === true ||
    isNetworkFailure(failure) ||
    isNetworkFailure({ cause: { message } }) ||
    (preparingGit && /^git: таймаут \d+ мс/.test(message));
  // До старта агента повтор возможен только без неопределённой внешней записи: сеть появится — worker дождётся,
  // при сети — повтор в лимите maxAttempts. После старта новую попытку не запускают (инструменты уже
  // действовали вовне): сетевой сбой помечается продолжаемым, и следующая попытка продолжит ту же сессию.
  const safety = retrySafety({ agentStarted, toolUsed, errorEvent: !!errorEvent, networkLike });
  // Ложная блокировка — не сбой среды: продолжаем ту же сессию с фактами самопроверки стенда.
  const retryable =
    attempt.ordinaryAdmission || e.pilotArtifactFailed ? false : e.falseBlocker ? true : safety.retryable;
  const resumeable =
    attempt.ordinaryAdmission || e.pilotArtifactFailed
      ? false
      : e.falseBlocker
        ? Boolean(sessionId)
        : safety.resumeable;
  appendJournal(attempt.dir, {
    stage: 'worker',
    event: 'error',
    status: 'error',
    detail: message.slice(0, 300),
    ...(failure ? { error: { message, ...failure } } : { error: { message } }),
    // Неопределённый ordinary claim не является доказанным сбоем до внешних действий.
    ...(agentStarted || ordinaryClaimUncertain ? {} : { pre: true }),
  });
  save({
    ok: false,
    error: message,
    ...((attempt.pilot || attempt.ordinaryAdmission) && !agentStarted && !ordinaryClaimUncertain && { pre: true }),
    ...(e.setupBlocked || (preparingGit && !networkLike) ? { setupBlocked: true } : {}),
    ...(e.falseBlocker ? { falseBlocker: true } : {}),
    ...(e.pilotArtifactFailed ? { pilotArtifactFailed: true } : {}),
    ...(e.dependencyBlocked ? { dependencyBlocked: true } : {}),
    retryable: stageEvidence.claimOutcomeUncertain ? false : retryable,
    resumeable,
    stageEvidence,
    retryAfterMs: e.retryAfterMs ?? retryAfterMs,
    ...(failure ? { network: failure } : {}),
  });
  stopPlanRefresh();
  finishProgress('error', message);
  process.exitCode = 1;
});
