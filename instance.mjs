import { captureWorkspacePre } from './workspace-telemetry.mjs';
import { recordedProjectWorktrees } from './registered-worktrees.mjs';
import { ordinaryContract } from './ordinary-execution.mjs';
/**
 * Инстанс исполнения на стороне OCW: ведёт одну задачу от приёмки до запуска попытки
 * и выпускает события потока (accepted, started, session, step, finished).
 * Не импортирует pack server — только локальные модули воркера (model, advisor, store,
 * executor, journal, config) и встроенные модули Node.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SLOT_NVIDIA, SLOT_FREELLM, SLOT_OLLAMA } from './store.mjs';
import {
  ensureOpencodeModel,
  fetchCatalog,
  controlRequest,
  resolveModel,
  providerModel as nvidiaProviderModel,
  catalogId as nvidiaCatalogId,
} from './model.mjs';
import { readOptionalEnvironment, saveModelChoice } from './config.mjs';
import { ensureAdvisorAgents } from './advisor.mjs';
import { appendJournal } from './journal.mjs';
import { PROVIDER_NVIDIA } from './model-picker.mjs';

/** Причины финализации попытки — скопировано из worker.mjs. */
export const REASONS = {
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  timeout: 'timeout',
  idle: 'idle',
  memoryIdle: 'memory-idle',
  memory: 'memory',
  start: 'start-failure',
};

/** progress.json попытки (пишет runner.mjs) — в снимок идёт урезанным. */
export function readProgress(dir) {
  const file = path.join(dir, 'progress.json');
  try {
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      ...p,
      lastText: typeof p.lastText === 'string' ? p.lastText.slice(-1000) : undefined,
      lastTools: Array.isArray(p.lastTools) ? p.lastTools.slice(-8) : undefined,
      // План попытки: крупные подзадачи из чек-листа; сайт рисует по ним секции прогресса.
      plan: Array.isArray(p.plan)
        ? p.plan
            .slice(0, 60)
            .map((item) => ({
              ...(Number.isInteger(item?.num) ? { num: item.num } : {}),
              text: String(item?.text ?? '').slice(0, 300),
              done: Boolean(item?.done),
            }))
            .filter((item) => item.text)
        : undefined,
    };
  } catch {
    return null;
  }
}

function now() {
  return Date.now();
}

/** Вызвать подписчика событий, если задан. */
function emitEvent(onEvent, event, payload) {
  if (typeof onEvent === 'function') onEvent(event, payload);
}

export class Instance {
  constructor({
    id,
    label,
    role = 'main',
    provider = SLOT_NVIDIA,
    harness = 'opencode',
    modelPolicy = { tiers: [], allowed: [] },
    maxTasks = 1,
    config,
    store,
    executor,
    onEvent,
    workspaceHygiene,
  } = {}) {
    this.id = id;
    this.label = label;
    this.role = role;
    this.provider = provider;
    this.harness = harness;
    this.modelPolicy = modelPolicy;
    this.maxTasks = maxTasks;
    this.config = config;
    this.store = store;
    this.executor = executor;
    this.onEvent = onEvent;
    this.workspaceHygiene = workspaceHygiene;
    this.state = 'idle';
    this.current = null;
  }

  /** Текущее состояние инстанса для снимка (worker.snapshot). */
  getState() {
    return {
      id: this.id,
      label: this.label,
      role: this.role,
      provider: this.provider,
      harness: this.harness,
      modelPolicy: this.modelPolicy,
      maxTasks: this.maxTasks,
      state: this.state,
      current: this.current
        ? {
            devId: this.current.devId,
            attempt: this.current.attempt,
            startedAt: this.current.startedAt,
          }
        : null,
    };
  }

  /** Принять задачу в работу (maxTasks = 1 — одна задача). */
  accept(task) {
    if (this.state === 'working') {
      emitEvent(this.onEvent, 'accepted', {
        ok: false,
        id: this.id,
        reason: 'instance is working',
        at: now(),
      });
      return { ok: false, event: 'accepted', reason: 'instance is working', at: now() };
    }
    this.state = 'working';
    this.current = { devId: task.devId, attempt: null, startedAt: now() };
    emitEvent(this.onEvent, 'accepted', {
      ok: true,
      id: this.id,
      devId: task.devId,
      state: this.state,
      at: now(),
    });
    return { ok: true, event: 'accepted', id: this.id, devId: task.devId, at: now() };
  }

  /** Запустить попытку (перенесена логика worker.launch). */
  async start(
    task,
    {
      reason = null,
      delegation = {},
      selection: primarySelection = null,
      exactModel = null,
      ordinaryAdmission = null,
      nvidiaAdmission = null,
      beforeStart = null,
      trustedUnits = null,
    } = {},
  ) {
    if (!this.store || !this.executor) {
      throw new Error('Инстанс не сконфигурирован: store и executor обязательны');
    }
    const project = this.config.projects[task.project];
    const n = task.attempts.length + 1;
    const short = String(task.id).replaceAll('-', '');
    const unit = `ocw-${short}-${n}.service`;
    const dir = path.join(this.config.stateDir, 'runs', task.id, String(n));

    // Делегирование по тирам живёт в состоянии воркера (model.delegation), а не в config.model:
    // config.model — строка с моделью по умолчанию. Пустое делегирование — штатный случай.
    delegation = delegation && typeof delegation === 'object' ? delegation : {};

    // Выбор модели конкретного провайдера.
    const pilot = !ordinaryAdmission && this.provider === SLOT_FREELLM && Boolean(exactModel);
    const restricted = Boolean(pilot || ordinaryAdmission);
    let model = restricted ? exactModel : this.config.model;
    if (ordinaryAdmission) {
      try {
        ordinaryContract({
          config: { ...this.config, model },
          project,
          task,
          attempt: { ordinaryAdmission },
          slot: this.provider,
          key: readOptionalEnvironment(this.config.environmentFile).FREELLMAPI_API_KEY,
        });
        if (typeof beforeStart !== 'function') throw new Error('ordinaryFree: отсутствует подпись допуска');
      } catch {
        return { ok: false, blocked: true };
      }
    }
    if (!restricted && this.config.modelTier) {
      const tier =
        this.provider === SLOT_FREELLM
          ? this.config.freellmapiModelTier
          : this.provider === SLOT_OLLAMA
            ? this.config.ollamaModelTier
            : this.config.modelTier;
      const selection = delegation?.[tier];
      const tierSelections = Array.isArray(selection) ? selection : selection ? [selection] : [];
      const candidates =
        this.provider === SLOT_NVIDIA && primarySelection?.fullModel
          ? Object.values(delegation ?? {}).flatMap((value) => (Array.isArray(value) ? value : [value]))
          : tierSelections;
      const selected = candidates.find(
        (s) =>
          s?.ok === true &&
          s?.provider === this.provider &&
          s?.fullModel &&
          (this.provider !== SLOT_NVIDIA || !primarySelection?.fullModel || s.fullModel === primarySelection.fullModel),
      );
      if (!selected) {
        const error = `Ожидание модели: для провайдера ${this.provider} нет проверенного кандидата тира ${tier}`;
        this.store.update(task.id, { status: 'blocked', error });
        return { ok: false, blocked: true, error };
      }
      model = selected.fullModel;
    }

    if (
      task.recovery?.expectedModel &&
      (model !== task.recovery.expectedModel || this.provider !== task.recovery.provider)
    ) {
      this.store.update(task.id, {
        status: 'blocked',
        error: 'Продолжение ожидает исходную проверенную модель и провайдера',
      });
      return { ok: false, blocked: true };
    }

    // Регистрация модели в OpenCode и профили исполнителей Advisor.
    if (!restricted) ensureOpencodeModel(this.config, model);
    if (!restricted && this.config.modelTier) {
      ensureAdvisorAgents(this.config, delegation, primarySelection);
    }

    const attempt = {
      number: n,
      unit,
      dir,
      worktree: restricted
        ? null
        : (task.recovery?.worktree ?? path.join(project.repo, '.claude/worktrees', `ocw-${short}-${n}`)),
      branch: restricted ? null : (task.recovery?.branch ?? `feat/ocw-${task.devId}-${short.slice(0, 8)}-${n}`),
      ...(!restricted && task.recovery ? { recovery: task.recovery } : {}),
      startedAt: now(),
      activeMs: 0,
      resourceMode: null,
      provider: this.provider,
      model,
      executorId: this.id,
      assignmentReason: reason ?? null,
      ...(pilot && { pilot: true }),
      ...(ordinaryAdmission && { ordinaryAdmission }),
    };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendJournal(dir, {
      stage: 'worker',
      event: task.recovery ? 'resume' : 'launch',
      status: 'info',
      detail: restricted
        ? `unit ${unit}, локальный снимок документов, провайдер ${this.provider}`
        : `unit ${unit}, ветка ${attempt.branch}, провайдер ${this.provider}`,
      attempt: n,
    });

    task = this.store.update(task.id, {
      status: 'running',
      slot: this.provider === SLOT_FREELLM ? 1 : this.provider === SLOT_OLLAMA ? 2 : 0,
      recovery: null,
      nvidiaFailover: null,
      startedAt: now(),
      error: null,
      attempts: [...task.attempts, attempt],
      notBefore: 0,
      waitNetwork: false,
      result: { attempt: n, outcome: 'running', reason: null, ok: false, error: null, finishedAt: null },
    });
    if (this.config.modelTier) {
      appendJournal(dir, {
        stage: 'model',
        event: nvidiaAdmission === 'future' ? 'same-tier-new-admission' : 'tier-selection',
        status: 'info',
        detail: model,
        selection: model,
        delegation,
        attempt: n,
      });
    }
    const config = {
      ...this.config,
      modelDelegation: restricted ? {} : delegation,
      token: undefined,
      trustedScreenshotCanary: undefined,
      projects: undefined,
      freellmapiKey: this.provider === SLOT_FREELLM && !restricted ? this.config.freellmapiKey : undefined,
      ollamaKey: this.provider === SLOT_OLLAMA && !restricted ? this.config.ollamaKey : undefined,
      provider: this.provider,
      model,
      ...(restricted && { modelTier: null }),
    };
    const input = ordinaryAdmission
      ? {
          task: { id: task.id, devId: task.devId, project: task.project, queueGeneration: task.queueGeneration },
          attempt,
          project: { repo: project.repo, profile: project.profile, ordinaryFree: project.ordinaryFree },
          config: {
            provider: config.provider,
            model: config.model,
            environmentFile: config.environmentFile,
            ordinaryTaskService: config.ordinaryTaskService,
            freellmapiUrl: config.freellmapiUrl,
            ...(config.passiveQuotaJournal === true && { passiveQuotaJournal: true }),
            opencode: config.opencode,
            agentName: config.agentName,
            freellmapiEnabled: config.freellmapiEnabled,
            freellmapiModelAllowlist: config.freellmapiModelAllowlist,
            childIdleTimeoutMs: config.childIdleTimeoutMs,
            logMaxBytes: config.logMaxBytes,
          },
        }
      : {
          task,
          attempt,
          project,
          config,
          recordedWorktrees: recordedProjectWorktrees(this.store.list(), task.project, project.repo),
        };
    fs.writeFileSync(path.join(dir, 'input.json'), JSON.stringify(input), { mode: 0o600 });
    try {
      if (this.workspaceHygiene) {
        try {
          const audit = await this.workspaceHygiene({ phase: 'pre', task, project, rows: this.store.list() });
          const captured = captureWorkspacePre(this.store, task, attempt, audit);
          if (captured) {
            task = captured;
            appendJournal(dir, {
              stage: 'check',
              event: 'workspace-hygiene-preflight',
              status: audit.finding === 'clear' ? 'ok' : 'info',
              detail: audit.advisor ? audit.finding + ': ' + audit.advisor.nextAction : audit.finding,
              ...(audit.remediation && { remediation: audit.remediation }),
              attempt: n,
            });
          }
        } catch {
          /* The runner still owns the locked mandatory base guard, recovery and release semantics. */
        }
      }
      if (ordinaryAdmission) await beforeStart(task, attempt);
      const retainResult = Boolean(this.config.trustedScreenshotCanary && trustedUnits?.prepare(task, attempt));
      await this.executor.start(task, attempt, project, { retainResult });
      const identityConfirmed = !retainResult || (await trustedUnits.confirmStart(task, attempt, this.executor, true));
      if (!identityConfirmed)
        appendJournal(dir, {
          stage: 'systemd',
          event: 'identity-unresolved',
          status: 'info',
          detail: 'Runner запущен; доверенная съёмка и автоматическая уборка требуют подтверждённой identity',
          attempt: n,
        });
      appendJournal(dir, { stage: 'systemd', event: 'start', status: 'ok', detail: unit, attempt: n });
      this.current = { devId: task.devId, attempt: attempt.number, startedAt: now() };
      emitEvent(this.onEvent, 'started', {
        id: this.id,
        attempt: attempt.number,
        unit,
        dir,
        model,
        provider: this.provider,
        at: now(),
      });
      return {
        ok: true,
        attempt,
        unit,
        dir,
        ...(!identityConfirmed && { warning: 'Системная identity не подтверждена; PNG недоступен' }),
      };
    } catch (e) {
      // Ответ запуска мог потеряться после создания unit: живую попытку нельзя запускать повторно.
      let state = null;
      for (let read = 0; read < 3 && !state; read++) {
        state = await this.executor.inspect(unit).catch(() => null);
        if (!state && read < 2) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (!state && trustedUnits?.owns(task, attempt)) {
        trustedUnits.unresolved(task, attempt, 'start-outcome-unconfirmed');
        this.current = { devId: task.devId, attempt: attempt.number, startedAt: now() };
        return { ok: true, attempt, unit, dir, warning: 'Исход запуска не подтверждён; повтор и остановка запрещены' };
      }
      if (['active', 'activating', 'deactivating'].includes(state?.ActiveState)) {
        if (trustedUnits?.owns(task, attempt)) await trustedUnits.confirmStart(task, attempt, this.executor, false);
        appendJournal(dir, {
          stage: 'systemd',
          event: 'start',
          status: 'info',
          detail: `Unit запущен, ответ команды потерян: ${e.message}`,
          attempt: n,
        });
        this.current = { devId: task.devId, attempt: attempt.number, startedAt: now() };
        return { ok: true, attempt, unit, dir, warning: e.message };
      }
      appendJournal(dir, {
        stage: 'systemd',
        event: 'start',
        status: 'error',
        detail: unit,
        attempt: n,
        error: { message: e.message },
      });
      this.store.update(task.id, {
        status: 'failed',
        error: e.message,
        finishedAt: now(),
        attempts: task.attempts,
      });
      return { ok: false, event: 'started', reason: REASONS.start, error: e.message, attempt, at: now() };
    }
  }

  /** Завершить попытку: обновить состояние, emitió finished. */
  finalize(outcome, { reason = null, error = null, storeResult = null } = {}) {
    if (this.current && this.current.attempt != null && this.store) {
      try {
        this.store.update(this.currentTaskId(), {
          status: outcome === 'completed' ? 'completed' : 'failed',
          error: error ?? null,
          finishedAt: now(),
          result: storeResult ?? { ok: outcome === 'completed', error: reason ?? null },
        });
      } catch {
        /* Store не обязателен для сигнала о завершении. */
      }
    }
    this.state = 'idle';
    if (this.current) this.current.attempt = null;
    emitEvent(this.onEvent, 'finished', { outcome, reason, error, at: now() });
  }

  currentTaskId() {
    return this.current && this.current.devId != null ? String(this.current.devId) : null;
  }

  /** Обращение к провайдеру — единственный метод инстанса (точка перехода на контракт #670).
   * Пока вызываются текущие функции model.mjs. Возвращает выбранную модель и metadata,
   * не хранит глобального this.model worker'а. */
  async chooseProviderModel({ tier, provider = PROVIDER_NVIDIA, catalog, key, model, source = 'auto' } = {}) {
    const config = this.config;
    const url = catalog ? null : config.modelCatalogUrl;
    const chatUrl = config.modelChatUrl;
    const timeoutCatalog = config.modelCatalogTimeoutMs;
    const timeoutControl = config.modelControlTimeoutMs;

    const available = catalog || (await fetchCatalog({ url, key, timeoutMs: timeoutCatalog }));
    const current = nvidiaCatalogId(model ?? config.model);
    const resolution = resolveModel({ catalog: available, model: current, source });
    let chosen = resolution.model || current || config.model;
    if (!chosen) chosen = available[0] || config.model;

    const full = nvidiaProviderModel(chosen);
    const control = await controlRequest({ url: chatUrl, key, model: full, timeoutMs: timeoutControl });

    // Применяем выбранную модель в конфиге и регистрируем в OpenCode.
    saveModelChoice(config, { model: full, source: resolution.action === 'keep' ? 'keep' : 'auto' });
    ensureOpencodeModel(config, full);

    return {
      model: full,
      id: chosen,
      provider,
      catalog: available,
      resolution,
      control,
      tier,
    };
  }

  /** Сессия дерева открыта. */
  sessionOpened(sessionId, { role, model, title } = {}) {
    emitEvent(this.onEvent, 'session', {
      kind: 'opened',
      sessionId,
      role,
      model,
      title,
      at: now(),
    });
  }

  /** Сессия дерева закрыта. */
  sessionClosed(sessionId, { outcome } = {}) {
    emitEvent(this.onEvent, 'session', {
      kind: 'closed',
      sessionId,
      outcome,
      at: now(),
    });
  }

  /** Токены и статус шага сессии. */
  step(sessionId, { tokens, status, at } = {}) {
    emitEvent(this.onEvent, 'step', {
      sessionId,
      tokens: tokens || null,
      status,
      at: at || now(),
    });
  }

  /** Исход попытки. */
  finished(outcome) {
    this.finalize(outcome);
  }
}
