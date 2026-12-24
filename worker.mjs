import { canonicalQueueObservation, canonicalQueueVisibility, supervisedExecutionPhase } from './src/common/index.mjs';
import { weeklySnapshotJob } from './weekly-workspace-audit.mjs';
import { workspaceTelemetry } from './workspace-telemetry.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { TrustedQuota } from './trusted-quota.mjs';
import { runReleaseChecks, safeReleaseFailure, releaseFailureReason } from './release-checks.mjs';
import { IsolatedControllerCanary } from './isolated-controller-canary.mjs';
import { TrustedUnitLifecycle } from './trusted-unit-lifecycle.mjs';
import { safeStreamRecovery } from './interruption-recovery.mjs';
import { createWorkspaceHygiene } from './workspace-hygiene.mjs';
import { TrustedScreenshot } from './trusted-screenshot.mjs';
import {
  ordinaryCandidate,
  BOUNDED_DOCS_PROFILE,
  isBoundedDocs,
  ordinaryProfileAssessment,
  qualifiesBoundedDocs,
  ordinaryScopeDigest,
  ordinaryRouteFingerprint,
  probeOrdinaryToolRoute,
  validatedOrdinaryProfile,
} from './ordinary-execution.mjs';
import { assignmentError, assertQueueAssignmentTask, queueAssignmentState } from './queue-assignment.mjs';
import { projectProfile, projectChecks } from './project-profiles.mjs';
import { modelTiers } from './model-tiers.mjs';
import {
  nvidiaRouteFault,
  planNvidiaSameTierRetry,
  planNvidiaUntouchedAdmission,
  sameTierRetryOverride,
} from './nvidia-failover.mjs';
import {
  AVAILABILITY_STATUS,
  catalogSummary,
  planAvailability,
  policyModels,
  probeAvailability,
} from './model-availability.mjs';
import {
  assessTask,
  assessPilotDocumentation,
  eligiblePairs,
  selectAssignment,
  FREE_LLM_QUOTA_RESERVE,
  planReadyDispatch,
} from './assessment.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Store, SLOT_NVIDIA, SLOT_FREELLM, SLOT_OLLAMA } from './store.mjs';
import { Executor, archiveAndRemove } from './executor.mjs';
import { classifyResources, memoryPolicy, readResources } from './resources.mjs';
import { retryDelay, retryAfter } from './retry.mjs';
import { commandVersion, git, run, runScoped } from './process.mjs';
import { OPENCODE_UPDATE_KIND, OPENCODE_UPDATE_STATUSES } from './scheduler.mjs';
import {
  isolateProviderEnvironment,
  readEnvironment,
  readOptionalEnvironment,
  resolveFreellmapiKey,
  resolveOllamaKey,
  saveModelChoice,
} from './config.mjs';
import { recoverAttempt, verifyRecovery, rootSessionForAttempt } from './recovery.mjs';
import { appendJournal, lastUsefulStep, readJournal, readTools } from './journal.mjs';
import { artifactList, diffSummary, exportAttempt, relatedWorktrees, restoreCancelledAttempt } from './artifacts.mjs';
import { detectLoop } from './loop.mjs';
import { failureText, probeNetwork, isNetworkFailure } from './net.mjs';
import {
  applyProxyEnv,
  chatUrl as nvidiaChatUrl,
  catalogId as nvidiaCatalogId,
  controlRequest,
  ensureOpencodeModel,
  fetchCatalog,
  nvidiaProviderAdapter,
  provider,
  providerModel as nvidiaProviderModel,
  readProviderKey,
  resolveModel,
} from './model.mjs';
import {
  controlRequest as freellmControlRequest,
  catalogId as freellmCatalogId,
  fetchCatalog as freellmFetchCatalog,
  providerModel as freellmProviderModel,
  candidates as freellmCandidates,
  createFreellmapiAdapter,
  freellmapiCooldownMs,
} from './freellmapi.mjs';
import {
  createOllamaAdapter,
  fetchCatalog as ollamaFetchCatalog,
  candidates as ollamaCandidates,
  controlRequest as ollamaControlRequest,
  providerModel as ollamaProviderModel,
} from './ollama.mjs';
import {
  PROVIDER_NVIDIA,
  PROVIDER_FREELLM,
  getProviderAdapter,
  pickBest,
  providerOfModel,
  tierCandidatesMulti,
} from './model-picker.mjs';
import { listProviders, modelKey, register, emitTelemetry } from './providers.mjs';
import { TrackerClient } from './tracker-client.mjs';
import { SessionChannel } from './session.mjs';
import { Instance, readProgress, REASONS } from './instance.mjs';
import { LATEST_VERSION, VERSION_PATTERN, compareVersions } from './version.mjs';
import { updaterRequest, updaterSocket } from './updater-client.mjs';
import { withMainCloneLock } from './workspaces.mjs';
import { passiveStats } from './passive-stats.mjs';
import { AnalysisClient } from './analytics.mjs';
import { Collector, attemptContext } from './collector.mjs';
import { SpeedProbe } from './speed-probe.mjs';

/** Кэш версии воркера: undefined — ещё не читали, null — прочитать не удалось. */
let versionCache;

/** Оговорка результата: явные поля, для старых отчётов — только явно вынесенный в #N остаток. */
export function completionCaveat(result) {
  if (result?.warning)
    return { warning: String(result.warning).slice(0, 500), completionKind: result.completionKind ?? 'warning' };
  if (['handoff', 'blocked', 'warning'].includes(result?.completionKind))
    return { completionKind: result.completionKind, warning: 'Завершено с оговоркой; подробности в отчёте.' };
  for (const paragraph of String(result?.result ?? '')
    .slice(-80000)
    .split(/\n\s*\n/)) {
    if (!/остат(?:ок|ки)|невыполненн[а-яё]*\s+част[ьи]|блокер/i.test(paragraph)) continue;
    if (/(?:нет|без)\s+остат|остат(?:ок|ки)\s+(?:нет|отсутств)/i.test(paragraph)) continue;
    if (/не\s+(?:передан|вынесен|перенес[её]н|оформлен)/i.test(paragraph)) continue;
    const handoff = /(?:передан|вынесен|перенес[её]н|оформлен)[а-яё]*[^.!?\n]{0,180}(#\d+)/i.exec(paragraph);
    if (handoff) return { completionKind: 'handoff', warning: `Остаток работы вынесен в ${handoff[1]}.` };
  }
  return {};
}
/** Прочитать версию из package.json рядом с этим файлом (null — файла нет или он битый). */
function readVersion() {
  try {
    const parsed = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    const version = typeof parsed.version === 'string' ? parsed.version.trim() : '';
    return version || null;
  } catch {
    return null;
  }
}
/**
 * Версия воркера: семвер из package.json рядом с кодом (например, 0.4.1), без SHA.
 * Читается в рантайме один раз и отдаётся в /status и в снимок.
 */
export function workerVersion() {
  if (versionCache === undefined) versionCache = readVersion();
  return versionCache;
}

/** Закреплённая ревизия выпуска (REVISION рядом с кодом, пишет update.sh); null — файла нет или он битый. */
export function readRevisionFile() {
  try {
    const value = fs.readFileSync(new URL('./REVISION', import.meta.url), 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

/** Файлы журналов попытки: поток — имя файла в каталоге попытки. */
const STREAMS = { output: 'output.log', journal: 'journal.jsonl', tools: 'tools.jsonl', system: 'system.log' };

/** Dev-задача, куда уходит отчёт об анализе после обновления Open Code CLI. */
export const OPENCODE_UPDATE_DEV_TASK = 611;

/** Цель обновления подходит для установки: версия или тег latest. */
function isUpdateTarget(value) {
  const target = String(value ?? '').trim();
  return target === LATEST_VERSION || VERSION_PATTERN.test(target);
}

const isolatedCanaries = new WeakMap();
export class Worker {
  constructor(
    config,
    executor = new Executor(config),
    sensor = () => readResources(config),
    tracker = null,
    { isolatedCanary, directChannel } = {},
  ) {
    if (
      isolatedCanary !== undefined &&
      (!(isolatedCanary instanceof IsolatedControllerCanary) || tracker || directChannel)
    )
      throw new Error('The isolated canary requires the dedicated tracker-free fixture');
    if (config.strictDirectPanel && !directChannel) throw Error('strictDirectPanel требует прямой канал OCW');
    // Прямой канал заменяет публикацию в трекер. Проверяем до открытия и восстановления queue.db.
    if (directChannel && tracker?.requiresAdmissionSnapshot?.(config))
      throw Error('Прямой канал OCW несовместим с запуском по снимку трекера');
    if (isolatedCanary) isolatedCanaries.set(this, isolatedCanary);
    this.shutdownController = new AbortController();
    this.config = config;
    this.executor = executor;
    this.sensor = sensor;
    this.tracker = tracker;
    this.directChannel = directChannel;
    this.store = new Store(path.join(config.stateDir, 'queue.db'), {
      observeOnly: config.ordinaryTaskService?.observeOnly || config.ordinaryTaskService?.engineering,
    });
    this.trustedQuota = new TrustedQuota(this.store.db, config.trustedQuotaSources);
    this.workspaceHygiene = createWorkspaceHygiene();
    this.trustedScreenshot = new TrustedScreenshot(this.store.db, config.trustedScreenshot, {
      access: config.trustedScreenshotAccess,
    });
    this.trustedUnits = new TrustedUnitLifecycle(this.store.db, (task, attempt) =>
      this.trustedScreenshot.approvalFor(task, attempt),
    );
    this.sample = { mode: 'unknown' };
    this.error = null;
    this.syncError = null;
    this.stopping = false;
    this.mutating = Promise.resolve();
    /** Очередь подготовки выпуска: оба слота готовят release-пакет по очереди, не одновременно. */
    this.releaseChain = Promise.resolve();
    this.normalSince = 0;
    this.criticalSince = 0;
    this.environmentCache = null;
    /** Инстансы исполнения по провайдерам (один на слот). Основной — NVIDIA. */
    this.instances = new Map();
    const mainInstance = new Instance({
      id: 'main',
      label: 'Основной инстанс NVIDIA',
      role: 'main',
      provider: SLOT_NVIDIA,
      harness: 'opencode',
      modelPolicy: { tiers: this.config.modelTier ? [this.config.modelTier] : [], allowed: [] },
      maxTasks: 1,
      config: this.config,
      store: this.store,
      executor: this.executor,
      workspaceHygiene: this.workspaceHygiene,
      onEvent: this._onInstanceEvent.bind(this),
    });
    this.instances.set(SLOT_NVIDIA, mainInstance);
    this.instance = mainInstance;
    // Один перечень провайдеров — в реестре контрактов. NVIDIA зарегистрирован здесь.
    register(nvidiaProviderAdapter);
    // FreeLLMAPI регистрируется как второй провайдер (задача #671): шлюз — подпровайдер.
    // Ключ читается лениво из окружения при первом вызове адаптера.
    const freellmReadKey = () => resolveFreellmapiKey(this.config, this.environment());
    register(
      createFreellmapiAdapter({
        url: this.config.freellmapiUrl,
        readKey: freellmReadKey,
        providersUrl: this.config.freellmapiProvidersUrl,
      }),
    );
    // Ollama регистрируется как третий провайдер (слот ollama). Ключ читается лениво
    // из окружения при первом вызове адаптера.
    const ollamaReadKey = () => resolveOllamaKey(this.config, this.environment());
    register(createOllamaAdapter({ url: this.config.ollamaUrl, readKey: ollamaReadKey }));
    this.model = {
      checkedAt: 0,
      failed: false,
      checking: false,
      progress: null,
      catalogCount: 0,
      candidates: [],
      error: null,
      replaced: null,
    };
    /** Состояние провайдера FreeLLMAPI (второй слот, по умолчанию выключен). */
    this.freellm = {
      checkedAt: 0,
      failed: false,
      checking: false,
      progress: null,
      catalogCount: 0,
      candidates: [],
      model: null,
      error: null,
      /** Шлюзы (подпровайдеры) FreeLLMAPI и их модели. */
      gateways: [],
      /** До этого момента контрольный запрос не повторяют: пауза после неудачной пробы. */
      cooldownUntil: null,
    };
    /** Состояние провайдера Ollama (третий слот, по умолчанию выключен). */
    this.ollama = {
      checkedAt: 0,
      failed: false,
      checking: false,
      progress: null,
      catalogCount: 0,
      candidates: [],
      model: null,
      error: null,
      cooldownUntil: null,
    };
    /**
     * Доступность моделей политики (тирлист × каталоги провайдеров + контрольные запросы).
     * Отдельно от подбора: показывает, что модель есть в каталоге и отвечает, а не «выбрана ли она».
     */
    this.availability = {
      checkedAt: 0,
      checking: false,
      error: null,
      records: [],
      catalog: [],
    };
    /** Ручная проверка живёт независимо от HTTP-запроса; активная всегда одна, история ограничена. */
    this._modelCheckJob = null;
    this._modelCheckJobs = new Map();
    /** Последняя оценка задачи целиком (assessment): тир, признаки, причина и бюджет. */
    this.lastEvaluation = null;
    this.snapshotFingerprint = null;
    this.snapshotPublishedAt = 0;
    /** Планировщик заданий: в нём worker ставит задание обновления Open Code CLI */
    this.scheduler = null;
    /** Состояние проверки версии Open Code CLI: до первой проверки — «неизвестно» */
    this.opencodeUpdate = {
      enabled: Boolean(config.openCodeAutoUpdate?.enabled),
      targetVersion: config.openCodeAutoUpdate?.targetVersion ?? null,
      intervalMs: Number(config.openCodeAutoUpdate?.intervalMs) || 0,
      checkedAt: null,
      installedVersion: null,
      status: 'unknown',
      error: null,
      noteError: null,
      jobId: null,
      checking: false,
    };
    /**
     * Проверка обновления самого воркера: сверка закреплённой ревизии (REVISION рядом с кодом)
     * с HEAD origin/main доверенного репозитория (git ls-remote). При autoApply доступное
     * обновление подаётся заданием в ocw-updater через сокет (см. README «Самообновление воркера»).
     */
    this.workerUpdate = {
      enabled: Boolean(config.workerUpdate?.enabled),
      targetVersion: config.workerUpdate?.targetVersion ?? null,
      repo:
        config.workerUpdate?.repo === undefined
          ? 'https://github.com/Jason1258t/opencode-worker.git'
          : config.workerUpdate?.repo,
      autoApply: config.workerUpdate?.autoApply ?? true,
      checkedAt: null,
      current: null,
      currentRevision: null,
      latestRevision: null,
      available: false,
      message: null,
      error: null,
      lastJobId: null,
      lastJobAt: null,
      lastJobStatus: null,
      checking: false,
    };
    /** Кэш проверки сети (networkUp): связь после сбоя проверяется не чаще раза в 20 секунд */
    this.networkCheckedAt = 0;
    this.networkAvailable = true;
    /** Канал сессий для сайта (session.mjs) — использует выбранный транспорт */
    this.sessions =
      (directChannel ?? tracker)
        ? new SessionChannel({
            tracker: directChannel ?? tracker,
            store: this.store,
            unsubscribeMs: config.sessionUnsubscribeMs,
            readLog: (id, number) => this.logs(id, number),
          })
        : null;
    // Аналитика генерации (#672): клиент доставки в Supabase + коллектор событий.
    // service-role ключ только на сервере ворка; без credentials — работа не блокируется.
    const env = this.environment();
    this.analytics = new AnalysisClient({
      baseUrl: this.config.ocwAnalyticsUrl,
      serviceRoleKey: this.config.ocwAnalyticsServiceRoleKey || env.OCW_ANALYTICS_SERVICE_ROLE_KEY || '',
      sendEnabled: this.config.ocwAnalyticsSendEnabled,
      approvedReceiver: this.config.ocwAnalyticsApprovedReceiver,
      outboxMax: this.config.ocwAnalyticsOutboxMax,
      store: this.store,
      producerId: `${this.config.agentName ?? 'ocw'}:${this.config.host ?? '127.0.0.1'}:${this.config.port}`,
      retryBaseMs: this.config.ocwAnalyticsRetryBaseMs,
      retryMaxMs: this.config.ocwAnalyticsRetryMaxMs,
    });
    this.collector = new Collector({
      store: this.store,
      producerId: this.analytics.producerId,
      outbound: (event) => this.analytics.queueOptions(event),
      log: (message) => console.error(`collector: ${message}`),
    });
    this.collector.subscribe();
    // Зонд скорости моделей (#673): стрим-бенч между задачами, не прерывает рабочую попытку.
    const canMeasure = () =>
      !this.stopping && this.store.paused() && !this.store.list().some((task) => task.status === 'running');
    const probeOptions = {
      config: this.config,
      emitter: emitTelemetry,
      persistSample: (sample) => this.store.recordProbeSample(sample),
      canMeasure,
      log: (message) => this.log(`speed-probe: ${message}`),
    };
    this.speedProbe = new SpeedProbe({
      ...probeOptions,
      providerId: SLOT_NVIDIA,
      selectModel: () =>
        providerOfModel(this.config.model) === SLOT_NVIDIA ? nvidiaCatalogId(this.config.model) : null,
      // NVIDIA always uses its fixed adapter endpoint, never the secondary key or URL.
      endpoint: nvidiaChatUrl,
      keyReader: (parameters) =>
        this.environment().NVIDIA_API_KEY ||
        readProviderKey({
          ...parameters,
          env: isolateProviderEnvironment(this.environment(), this.config, SLOT_NVIDIA),
        }),
    });
    this.freellmSpeedProbe = new SpeedProbe({
      ...probeOptions,
      executorId: 'freellmapi',
      providerId: SLOT_FREELLM,
      manualOptIn: () => this.config.speedProbeFreeLLMOptIn === true && this.config.freellmapiEnabled === true,
      // Only the already-selected exact route. This never refreshes readiness or scans the catalogue.
      selectModel: () =>
        !this.freellm.failed &&
        this.freellm.model &&
        providerOfModel(this.freellm.model) === SLOT_FREELLM &&
        !(this.freellm.cooldownUntil > Date.now()) &&
        (!this.freellmPilotActive() ||
          this.config.freellmapiModelAllowlist.includes(freellmCatalogId(this.freellm.model)))
          ? freellmCatalogId(this.freellm.model)
          : null,
      endpoint: `${String(this.config.freellmapiUrl ?? '').replace(/\/$/, '')}/v1/chat/completions`,
      keyReader: freellmReadKey,
    });
  }

  log(message) {
    console.error(`ocw: ${String(message).slice(0, 1000)}`);
  }
  serial(operation) {
    const result = this.mutating.then(operation);
    this.mutating = result.catch(() => {});
    return result;
  }
  /**
   * Последовательная подготовка выпуска: два слота не пишут в общую основную копию одновременно.
   * Своя очередь, а не serial(): тик уже идёт в serial() и ждал бы сам себя.
   */
  serialRelease(operation) {
    const result = this.releaseChain.then(operation);
    this.releaseChain = result.catch(() => {});
    return result;
  }
  resources() {
    return this.sample;
  }
  status() {
    const tasks = this.store.list();
    return {
      version: workerVersion(),
      update: this.workerUpdateState(),
      ...(this.config.strictDirectPanel && { updatePauseEpoch: this.directChannel.control.workerEpoch }),
      paused: this.store.paused() || Boolean(this.model.waiting),
      resources: this.sample,
      error: this.error,
      running: tasks.find((t) => t.status === 'running') ?? null,
      waiting: tasks.filter((t) => ['pending', 'blocked'].includes(t.status)).length,
      ...(this.config.ordinaryTaskService?.engineering && {
        canonicalQueueObservation: canonicalQueueVisibility(tasks, this.engineeringQueueObservation).summary,
      }),
      ...(this.engineeringMigration && { migrationQueue: this.engineeringMigration.inspect() }),
      stopping: this.stopping,
      model: this.modelState(),
      activeByProvider: this.activeByProvider(tasks),
      freellmapi: this.freellmapiQuotaState(),
      // Квотные пулы: полный снимок из store (этап 2) — для сайта/#763 (known/estimated/unknown,
      // общий пул, расход, резервы). Данные для маршрутизации не дублируются: providerQuotas()
      // читает тот же снимок и подаёт его в существующий taskPairs → eligiblePairs.
      quotaSnapshot: this.quotaSnapshot(),
      trustedQuota: this.trustedQuota?.snapshot() ?? { routingEnabled: false, slots: {} },
      // Решение владельца отделено от наблюдений провайдера; само не включает bounded runtime.
      nvidiaUnlimitedAdmission: this.config.nvidiaUnlimitedAdmission ?? null,
      ...(this.config.sybilFreeAdmission && { sybilFreeAdmission: this.config.sybilFreeAdmission }),
      freellmapiTaskBudgetAdmission: this.config.freellmapiTaskBudgetAdmission ?? null,
      opencode: this.opencodeUpdateState(),
      speedProbe: this.speedProbeStatus(),
    };
  }
  /**
   * Модели политики для сайта (виджет «Модели воркера»): тирлист с реальной доступностью
   * по каталогам провайдеров и контрольным запросам. `enabled` — короткий признак «доступна
   * сейчас» (совместимость со старым сайтом); `status` и `reason` — точнее.
   */
  modelsSnapshot() {
    const records = this.availability.records.length
      ? this.availability.records
      : policyModels().map(({ id, tier }) => ({
          id,
          tier,
          owner: id.split('/')[0] || '',
          offered: [],
          provider: null,
          status: AVAILABILITY_STATUS.unverified,
          reason: 'проверка ещё не выполнялась',
          detail: null,
          durationMs: null,
          checkedAt: null,
        }));
    // Модель → шлюз (подпровайдер), через который она идёт. Пусто — маршрут неизвестен.
    const gatewayByModel = new Map();
    for (const g of this.freellm.gateways ?? []) {
      for (const m of g.models ?? []) gatewayByModel.set(m, g.id);
    }
    const exact = this.freellmPilotActive() ? this.config.freellmapiModelAllowlist[0] : null;
    const pilotRecord = exact
      ? [
          {
            id: exact,
            tier: this.config.freellmapiModelTier,
            owner: PROVIDER_FREELLM,
            offered: (this.freellm.candidates ?? []).includes(exact) ? [PROVIDER_FREELLM] : [],
            provider: PROVIDER_FREELLM,
            checkedAt: this.freellm.checkedAt || null,
            status: this.freellm.failed
              ? AVAILABILITY_STATUS.unavailable
              : this.freellm.model
                ? AVAILABILITY_STATUS.available
                : AVAILABILITY_STATUS.unverified,
            reason: this.freellm.failed
              ? 'Проверка точного маршрута не пройдена'
              : this.freellm.model
                ? 'Точный маршрут проверен'
                : 'Проверка ещё не выполнялась',
          },
        ]
      : [];
    return [...records, ...pilotRecord].map((record) => {
      const subprovider = record.provider === PROVIDER_FREELLM ? (gatewayByModel.get(record.id) ?? '') : '';
      return {
        id: record.id,
        name: record.id,
        provider: record.owner,
        tier: record.tier,
        enabled: record.status === AVAILABILITY_STATUS.available,
        status: record.status,
        reason: record.reason,
        offered: record.offered,
        probeProvider: record.provider,
        key: record.provider ? modelKey(record.provider, subprovider || '', record.id) : '',
        subprovider,
        durationMs: record.durationMs ?? null,
        checkedAt: record.checkedAt ?? null,
      };
    });
  }
  /**
   * Проверка доступности моделей политики: каталоги провайдеров (NVIDIA, FreeLLMAPI) и
   * контрольные запросы. Результат кэшируется на modelAvailabilityTtlMs и публикуется
   * в снимке отдельно от подбора.
   */
  async ensureAvailability({ force = false, now = Date.now() } = {}) {
    if (this.stopping) return this.availability;
    // Ручной запрос ждёт уже идущий проход, а не возвращает промежуточное состояние и не запускает дубль.
    if (this._availabilityCheckPromise) return this._availabilityCheckPromise;
    if (!force && this.availability.checkedAt && now - this.availability.checkedAt < this.config.modelAvailabilityTtlMs)
      return this.availability;
    this.availability.checking = true;
    this.availability.error = null;
    const pending = Promise.resolve()
      .then(() => this._refreshAvailability({ now }))
      .finally(() => {
        this.availability.checking = false;
        this._availabilityCheckPromise = null;
      });
    this._availabilityCheckPromise = pending;
    return pending;
  }
  async _refreshAvailability({ now }) {
    try {
      const env = this.environment();
      const nvidiaKey = await readProviderKey({
        opencode: this.config.opencode,
        home: this.config.agentHome,
        env: isolateProviderEnvironment({ ...env }, this.config, SLOT_NVIDIA),
      });
      const freellmKey = resolveFreellmapiKey(this.config, env);
      const providers = [
        {
          name: PROVIDER_NVIDIA,
          enabled: Boolean(nvidiaKey),
          key: Boolean(nvidiaKey),
          ready: Boolean(nvidiaKey),
          url: this.config.modelChatUrl,
          controlTimeoutMs: this.config.modelControlTimeoutMs,
          catalog: null,
        },
      ];
      // FreeLLMAPI: каталог читается для показа «что предлагается» (даже когда слот выключен),
      // но только при наличии ключа. Подбор и проверки второго слота это не меняет.
      if (freellmKey && !this.freellmPilotActive()) {
        providers.push({
          name: PROVIDER_FREELLM,
          enabled: Boolean(this.config.freellmapiEnabled),
          key: true,
          ready: Boolean(this.config.freellmapiEnabled) && !this.freellm.failed && Boolean(this.freellm.model),
          url: this.config.freellmapiUrl,
          controlTimeoutMs: this.config.freellmapiControlTimeoutMs,
          catalog: null,
        });
      }
      // Каталоги: ошибка одного не мешает другому; недоступный каталог оставляет наличие неизвестным.
      await Promise.all(
        providers.map(async (prov) => {
          try {
            prov.catalog =
              prov.name === PROVIDER_FREELLM
                ? await freellmFetchCatalog({
                    signal: this.shutdownController?.signal,
                    url: this.config.freellmapiUrl,
                    key: freellmKey,
                    timeoutMs: this.config.freellmapiCatalogTimeoutMs,
                  })
                : await fetchCatalog({
                    signal: this.shutdownController?.signal,
                    url: this.config.modelCatalogUrl,
                    key: nvidiaKey,
                    timeoutMs: this.config.modelCatalogTimeoutMs,
                  });
          } catch {
            prov.catalog = null;
          }
        }),
      );
      // Шлюзы FreeLLMAPI (подпровайдеры): загружаются отдельным эндпоинтом;
      // при ошибке или отсутствии ключа — пусто, модели без шлюза.
      if (freellmKey) {
        try {
          this.freellm.gateways = await fetchGateways({
            signal: this.shutdownController?.signal,
            url: this.config.freellmapiUrl,
            key: freellmKey,
            timeoutMs: this.config.freellmapiCatalogTimeoutMs,
          });
        } catch {
          this.freellm.gateways = [];
        }
      } else {
        this.freellm.gateways = [];
      }
      const { records, toProbe } = planAvailability({
        models: policyModels(),
        providers,
        previous: this.availability.records,
        now,
        ttlMs: this.config.modelAvailabilityTtlMs,
      });
      const limited = toProbe.slice(0, this.config.modelAvailabilityProbeLimit);
      const byProvider = new Map(providers.map((p) => [p.name, p]));
      const done = await probeAvailability({
        toProbe: limited,
        concurrency: this.config.modelProbeConcurrency,
        deadlineAt: now + this.config.modelAvailabilityDeadlineMs,
        check: (record) => {
          const prov = byProvider.get(record.provider);
          if (!prov) return { ok: false, detail: 'провайдер пробы не найден' };
          const key = prov.name === PROVIDER_FREELLM ? freellmKey : nvidiaKey;
          return prov.name === PROVIDER_FREELLM
            ? freellmControlRequest({
                signal: this.shutdownController?.signal,
                url: prov.url,
                key,
                model: record.id,
                timeoutMs: prov.controlTimeoutMs,
              })
            : controlRequest({
                signal: this.shutdownController?.signal,
                url: prov.url,
                key,
                model: record.id,
                timeoutMs: prov.controlTimeoutMs,
              });
        },
      });
      const probed = new Map(done.map((r) => [r.id, r]));
      this.availability = {
        // Лимит проб исчерпан — остаток «непроверенных» добираем следующим проходом.
        checkedAt: toProbe.length > limited.length ? this.availability.checkedAt : now,
        checking: false,
        error: null,
        records: records.map((r) => probed.get(r.id) ?? r),
        catalog: catalogSummary(providers),
      };
      return this.availability;
    } catch (e) {
      this.availability = {
        ...this.availability,
        checking: false,
        error: e?.message || 'Проверка доступности моделей не удалась',
      };
      return this.availability;
    }
  }
  /** Доступность моделей для снимка и /model: статусы политики и сводка каталогов провайдеров. */
  availabilityState() {
    return {
      checkedAt: this.availability.checkedAt || null,
      checking: Boolean(this.availability.checking),
      error: this.availability.error ?? null,
      models: this.availability.records.map((r) => ({
        id: r.id,
        tier: r.tier,
        owner: r.owner,
        offered: r.offered,
        provider: r.provider,
        status: r.status,
        reason: r.reason,
        detail: r.detail ?? null,
        durationMs: r.durationMs ?? null,
        checkedAt: r.checkedAt ?? null,
      })),
      catalog: this.availability.catalog,
    };
  }
  /**
   * Снимок ручной проверки. В /model результат не вкладываем: там только ссылка на полный статус,
   * иначе terminal result с modelState рекурсивно содержал бы сам себя.
   */
  modelCheckState(jobId = null, { includeResult = true } = {}) {
    const job = jobId === null ? this._modelCheckJob : this._modelCheckJobs.get(String(jobId));
    if (!job) return null;
    return {
      jobId: job.jobId,
      status: job.status,
      statusUrl: `/model/check/${job.jobId}`,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      // Общий бюджет двух последовательных серверных проверок; CLI прекращает ожидание по deadlineAt.
      deadlineMs: job.deadlineMs,
      deadlineAt: job.deadlineAt,
      pollIntervalMs: job.pollIntervalMs,
      progress: { ...job.progress },
      error: job.error,
      ...(includeResult ? { result: job.result } : {}),
    };
  }
  /** Начать или присоединиться к ручной проверке; HTTP transport в жизненный цикл job не входит. */
  startModelCheck() {
    if (this.stopping) throw Object.assign(new Error('Контроллер останавливается'), { statusCode: 503 });
    if (this._modelCheckJob?.status === 'running') return this.modelCheckState();
    const startedAt = Date.now();
    const deadlineMs = this.config.modelCheckDeadlineMs + this.config.modelAvailabilityDeadlineMs;
    const job = {
      jobId: randomBytes(16).toString('hex'),
      status: 'running',
      startedAt,
      finishedAt: null,
      deadlineMs,
      deadlineAt: startedAt + deadlineMs,
      pollIntervalMs: 1000,
      progress: { phase: 'model', percent: 0 },
      error: null,
      result: null,
    };
    this._modelCheckJob = job;
    this._modelCheckJobs.set(job.jobId, job);
    while (this._modelCheckJobs.size > 20) this._modelCheckJobs.delete(this._modelCheckJobs.keys().next().value);
    // Работа начинается после ответа маршрута и не привязана к req/res: обрыв клиента её не отменяет.
    this._modelCheckJobPromise = Promise.resolve().then(async () => {
      try {
        const model = await this.ensureModel({ force: true });
        job.progress = { phase: 'availability', percent: 50 };
        const availability = await this.ensureAvailability({ force: true });
        const errors = [];
        if (!model?.ok) errors.push(model?.error || 'Доступность выбранной модели не подтверждена');
        if (availability?.error) errors.push(availability.error);
        if (errors.length) throw new Error(errors.join('; '));
        job.status = 'succeeded';
        job.progress = { phase: 'done', percent: 100 };
      } catch (e) {
        job.status = 'failed';
        job.error = e?.message || String(e);
        job.progress = { phase: 'failed', percent: 100 };
      } finally {
        job.finishedAt = Date.now();
        job.result = this.modelState();
      }
    });
    return this.modelCheckState();
  }
  /** Ручной запуск зонда скорости моделей (POST /model/probe). Не прерывает рабочую попытку. */
  async runSpeedProbe(executorId = 'main') {
    const running = this.store.list().find((t) => t.status === 'running');
    if (running) {
      return {
        skipped: true,
        reason: 'рабочая попытка выполняется',
        running: { devId: running.devId, id: running.id },
      };
    }
    if (this._speedProbeRunning) return { skipped: true, reason: 'probe-busy' };
    const probe = executorId === 'main' ? this.speedProbe : executorId === 'freellmapi' ? this.freellmSpeedProbe : null;
    if (!probe) return { skipped: true, reason: 'unknown-executor' };
    this._speedProbeRunning = true;
    try {
      return await probe.run({ force: true });
    } finally {
      this._speedProbeRunning = false;
    }
  }
  cancelSpeedProbe() {
    this.speedProbe.cancel();
    this.freellmSpeedProbe.cancel();
  }
  speedProbeStatus() {
    const main = this.speedProbe.status();
    return {
      ...main,
      byExecutor: { main, freellmapi: this.freellmSpeedProbe.status() },
      latestByExecutor: {
        main: this.store.probeSamples('main', 1)[0] ?? null,
        freellmapi: this.store.probeSamples('freellmapi', 1)[0] ?? null,
      },
    };
  }
  modelState() {
    return {
      requestedTier: this.config.modelTier || null,
      selection: this.model.selection ?? null,
      delegation: this.model.delegation ?? null,
      waiting: Boolean(this.model.waiting),
      checking: Boolean(this.model.checking),
      progress: this.model.progress,
      model: this.config.model,
      provider: providerOfModel(this.config.model),
      source: this.config.modelSource,
      checkedAt: this.model.checkedAt || null,
      catalogCount: this.model.catalogCount,
      candidates: this.model.candidates.slice(0, 12),
      error: this.model.error,
      replaced: this.model.replaced,
      freellmapi: this.freellmapiState(),
      availability: this.availabilityState(),
      checkJob: this.modelCheckState(null, { includeResult: false }),
    };
  }
  /** Состояние второго провайдера: своя модель, своя готовность, своя пауза после сбоя. */
  freellmapiState() {
    return {
      enabled: Boolean(this.config.freellmapiEnabled),
      model: this.freellm.model ?? null,
      ready: Boolean(this.config.freellmapiEnabled) && !this.freellm.failed && Boolean(this.freellm.model),
      failed: Boolean(this.freellm.failed),
      checkedAt: this.freellm.checkedAt || null,
      catalogCount: this.freellm.catalogCount || 0,
      candidates: (this.freellm.candidates ?? []).slice(0, 12),
      error: this.freellm.error ?? null,
      cooldownUntil: this.freellm.cooldownUntil ?? null,
      /** URL безопасной проекции метаданных провайдеров (шлюзов) из конфига (пусто — без проекции). */
      providersUrl: this.config.freellmapiProvidersUrl || null,
      /** Источник шлюзов: 'projection' — безопасная проекция, 'endpoint' — /v1/gateways, 'none' — без источника. */
      gatewaysSource: this.config.freellmapiProvidersUrl
        ? 'projection'
        : this.config.freellmapiEnabled
          ? 'endpoint'
          : 'none',
      /** Шлюзы (подпровайдеры) с доступностью, причиной, моделями и квотами. */
      gateways: (this.freellm.gateways ?? []).map((g) => ({
        id: g.id,
        label: g.label || g.id,
        available: g.available,
        reason: g.reason,
        models: g.models ?? [],
        quotaPoolId: g.quotaPoolId ?? null,
        limits: g.limits ?? null,
      })),
    };
  }
  /** Квота FreeLLMAPI: резерв в локальном учёте, лимит из конфига, остаток — при известном лимите. */
  freellmapiQuotaState() {
    const limit = Number.isFinite(this.config.freellmapiQuotaLimit) ? this.config.freellmapiQuotaLimit : null;
    const reservedTokens = this.store.freellmapiReservedTokens?.() ?? 0;
    const remaining = limit === null ? null : Math.max(0, limit - reservedTokens);
    return {
      enabled: Boolean(this.config.freellmapiEnabled),
      reservedTokens,
      limit,
      remaining,
      unknownRemaining: remaining === null,
      cooldownUntil: this.freellm.cooldownUntil ?? null,
    };
  }
  /** Снимок всех квотных пулов из store (этап 2: долговечный учёт пулов/резервов).
   * Каждый пул: id, provider, account, endpoint, scope, unit, limit, used, remaining, source, trust,
   * observedAt, ttlMs, expired, activeReservations, unknown. Единственный источник данных о квотах
   * для status() и providerQuotas() — не дублирует логику store и не создаёт второго планировщика. */
  quotaSnapshot() {
    return this.store.quotaSnapshot?.() ?? [];
  }
  /** Состояние FreeLLMAPI для снимка сайта: модель, готовность, тир слота и квота. */
  freellmapiSnapshotState() {
    const state = this.freellmapiState();
    const quota = this.freellmapiQuotaState();
    return {
      enabled: state.enabled,
      model: state.model,
      ready: state.ready,
      failed: state.failed,
      checkedAt: state.checkedAt,
      catalogCount: state.catalogCount,
      candidates: state.candidates,
      error: state.error,
      cooldownUntil: state.cooldownUntil,
      providersUrl: state.providersUrl,
      gatewaysSource: state.gatewaysSource,
      tier: this.config.freellmapiModelTier ?? null,
      quota: {
        limit: quota.limit,
        reservedTokens: quota.reservedTokens,
        remaining: quota.remaining,
        unknownRemaining: quota.unknownRemaining,
      },
    };
  }
  /** Провайдер задачи: провайдер запущенной попытки, иначе слот из стора, иначе NVIDIA. */
  taskProvider(task) {
    const attempt = task?.attempts?.at(-1);
    if (attempt?.supervisedId && attempt.provider === 'sybil') return 'sybil';
    if (attempt?.provider === SLOT_FREELLM || task?.slot === SLOT_FREELLM) return SLOT_FREELLM;
    if (attempt?.provider === SLOT_OLLAMA || task?.slot === SLOT_OLLAMA) return SLOT_OLLAMA;
    if (attempt?.provider === SLOT_NVIDIA || task?.slot === SLOT_NVIDIA) return SLOT_NVIDIA;
    return SLOT_NVIDIA;
  }
  executorId(provider) {
    return provider === SLOT_NVIDIA
      ? 'main'
      : provider === SLOT_FREELLM
        ? 'freellmapi'
        : provider === SLOT_OLLAMA
          ? 'ollama'
          : null;
  }
  executorEnabled(id) {
    if (this.supervisedRuntime) return this.supervisedRuntime.has(id);
    return (
      id === 'main' ||
      (id === 'freellmapi' && Boolean(this.config.freellmapiEnabled)) ||
      (id === 'ollama' && Boolean(this.config.ollamaEnabled))
    );
  }
  executorPaused(id) {
    return this.executorEnabled(id) && this.store.executorPaused(id);
  }
  setExecutorPaused(id, paused) {
    if (!this.executorEnabled(id)) throw Object.assign(new Error('Исполнитель не найден'), { statusCode: 404 });
    this.store.pauseExecutor(id, paused);
    return { ok: true, executorId: id, paused };
  }
  attemptExecutorId(attempt) {
    if (attempt?.executorId === 'main' || attempt?.executorId === 'freellmapi') return attempt.executorId;
    // История: модель или текущий слот задачи не являются доказательством прошлой попытки.
    return this.executorId(attempt?.provider);
  }
  /** Модель задачи: модель запущенной попытки, иначе модель её провайдера. */
  taskModel(task) {
    const attempt = task?.attempts?.at(-1);
    if (attempt?.model) return attempt.model;
    if (this.taskProvider(task) === SLOT_FREELLM) return this.freellm.model ?? null;
    return this.config.model ?? null;
  }
  /** Инстанс исполнения для провайдера (создаётся при первом обращении, один на слот). */
  instanceFor(provider) {
    let inst = this.instances.get(provider);
    if (!inst) {
      inst = new Instance({
        id: provider,
        label: `Инстанс ${provider}`,
        role: provider === SLOT_NVIDIA ? 'main' : 'test',
        provider,
        harness: 'opencode',
        modelPolicy: this.instance.modelPolicy,
        maxTasks: 1,
        config: this.config,
        store: this.store,
        executor: this.executor,
        workspaceHygiene: this.workspaceHygiene,
        onEvent: this._onInstanceEvent.bind(this),
      });
      this.instances.set(provider, inst);
    }
    return inst;
  }
  /** События потока от инстанса исполнения (accepted, started, session, step, finished).
   * Подключаются к каналу сессий, снимку и телеметрии (#672). Токены считаются по сессиям
   * дерева отдельно, без atribution gesamten расхода ведущей модели. */
  _onInstanceEvent(event, payload) {
    switch (event) {
      case 'accepted':
      case 'started':
        break;
      case 'session': {
        const { kind, sessionId, role, model, outcome: _outcome } = payload ?? {};
        if (kind === 'opened') {
          this.sessionUsage ??= new Map();
          this.sessionUsage.set(sessionId, { role, model, tokens: null, steps: 0 });
        } else if (kind === 'closed') {
          this.sessionUsage?.delete(sessionId);
        }
        break;
      }
      case 'step': {
        const { sessionId, tokens, status } = payload ?? {};
        if (!sessionId) break;
        this.sessionUsage ??= new Map();
        const row = this.sessionUsage.get(sessionId) ?? { role: null, model: null, tokens: null, steps: 0 };
        if (tokens) {
          const t = row.tokens ?? {};
          for (const [field, value] of Object.entries(tokens)) {
            if (typeof value === 'number' && value >= 0) t[field] = (t[field] ?? 0) + value;
          }
          row.tokens = t;
        }
        if (typeof status === 'string') row.status = status;
        row.steps += 1;
        this.sessionUsage.set(sessionId, row);
        break;
      }
      case 'finished': {
        this.sessionUsage?.clear();
        break;
      }
    }
  }
  /**
   * Оценка задачи целиком: тир, бюджет, признаки. Оценщик кэширует результат по тексту задачи,
   * поэтому повторный показ статуса не пересчитывает оценку заново.
   */
  evaluateTask(task) {
    if (!task) return null;
    const evaluation = this.freellmPilotTask(task)
      ? this.freellmPilotAssessment(task)
      : assessTask({
          task,
          // Ревизия — текст задачи: смена требований инвалидирует оценку.
          revision: `${task.devId ?? task.id ?? ''}:${task.text ?? ''}`,
        });
    if (!evaluation) return null;
    return {
      ok: evaluation.ok,
      devId: task.devId ?? null,
      queueId: task.id ?? null,
      tier: evaluation.tier ?? null,
      requiresS: Boolean(evaluation.requiresS),
      noCloseWatch: Boolean(evaluation.noCloseWatch),
      reason: evaluation.reason ?? null,
      confidence: evaluation.confidence ?? null,
      budget: evaluation.budget ?? null,
      components: evaluation.components ?? [],
      complexity: evaluation.complexity ?? null,
      assessedAt: evaluation.assessedAt ?? null,
      cached: Boolean(evaluation.cached),
      error: evaluation.error ?? null,
    };
  }
  /** Последняя оценка задачи целиком — в снимок для сайта. */
  rememberEvaluation(task) {
    const evaluation = this.evaluateTask(task);
    if (evaluation) this.lastEvaluation = evaluation;
    return evaluation;
  }
  /** Провайдеры для подбора пар: каталог моделей, наличие ключа и готовность по последним проверкам. */
  providerProfiles() {
    const catalog = new Set();
    // Идентификаторы каталога NVIDIA — как их отдаёт провайдер: с ними сравниваются тиры моделей.
    for (const id of this.model.candidates ?? []) if (id) catalog.add(id);
    if (this.config.model) catalog.add(nvidiaCatalogId(this.config.model));
    for (const selection of Object.values(this.model.delegation ?? {}))
      if (selection?.id) catalog.add(nvidiaCatalogId(selection.id));
    // Доступные по последней проверке модели политики: подбор видит их все, а не только настроенную.
    for (const record of this.availability.records)
      if (record.provider === PROVIDER_NVIDIA && record.status === AVAILABILITY_STATUS.available)
        catalog.add(record.id);
    const providers = [];
    // Провайдеры из реестра контрактов: NVIDIA и остальные. FreeLLMAPI добавляется ниже со своими полями.
    for (const prov of listProviders()) {
      if (prov.id === SLOT_FREELLM) continue;
      providers.push({
        name: prov.id,
        enabled: true,
        key: true,
        ready: this.providerAvailable ?? true,
        slot: prov.id === SLOT_NVIDIA ? 0 : providers.length,
        tier: null,
        catalog: [...catalog],
        adapter: getProviderAdapter(prov.id),
      });
    }
    if (this.config.freellmapiEnabled) {
      // FreeLLMAPI получает только модели своего тира слота (A/B/C) — обязательный S остаётся у NVIDIA.
      const exact = this.freellmPilotActive() ? this.config.freellmapiModelAllowlist : null;
      const flCatalog = exact ? this.freellm.candidates.filter((id) => exact.includes(id)) : [];
      const flTier = this.config.freellmapiModelTier;
      for (const id of this.freellm.candidates ?? []) {
        if (!exact && modelTiers[flTier]?.includes(id)) flCatalog.push(id);
      }
      // Шлюзы (подпровайдеры): подборщик учитывает доступность и квоту шлюза при выборе модели.
      providers.push({
        name: SLOT_FREELLM,
        enabled: true,
        key: Boolean(resolveFreellmapiKey(this.config, this.environment())),
        ready: Boolean(this.freellm.model) && !this.freellm.failed,
        slot: 1,
        tier: flTier,
        catalog: flCatalog,
        ...(exact && { exactModels: exact, pilotDevIds: this.config.freellmapiPilotDevIds }),
        gateways: this.freellm.gateways ?? [],
      });
    }
    return providers;
  }
  /** Готовность провайдеров по последним проверкам. */
  providerReadiness() {
    return {
      nvidia: this.providerAvailable ?? true,
      freellmapi: Boolean(this.config.freellmapiEnabled) && !this.freellm.failed && Boolean(this.freellm.model),
      ollama: Boolean(this.config.ollamaEnabled) && !this.ollama.failed && Boolean(this.ollama.model),
    };
  }
  /** Квоты для подбора пар: актуальные данные из store.quotaSnapshot() (этап 2), без второго планировщика.
   * providerQuotas() — только входные данные для существующей маршрутизации #763:
   * taskPairs() → eligiblePairs() → selectAssignment() (через store.next). Не дублирует scheduler
   * и не дублирует логику store: все лимиты, расход и резервы живут в store, worker лишь читает снимок.
   *
   * Выбор такого подключения (а не отдельного планировщика):
   *   - этапы 2-3 уже построили store.quotaSnapshot(), резервы (reserveQuota/settleQuota) и
   *     freellmapiQuotaState(); eligibility уже ждёт quotas из providerQuotas() (assessment.mjs);
   *   - отдельный scheduler означал бы два источника истины для квот и риск расхождения между
   *     тем, что показано на сайте, и тем, по которому запускается задача;
   *   - quotaSnapshot — это данные для принятия решений, а не scheduler: решение принимает
   *     существующий selectAssignment на основе пар из eligiblePairs.
   *
   * Оценка бюджета этапа 5: минимальная — несколько строк в worker.mjs (quotaSnapshot(),
   * статус-поле, переделка providerQuotas() под store), без изменений store.mjs/assessment.mjs/
   * scheduler.mjs и без нового кода маршрутизации.
   *
   * Семантика: unknown — когда пулов FreeLLMAPI нет или хоть один пул с неизвестным/недоверенным
   * лимитом (не 0, не бесконечность); при исчерпании (remaining <= 0) estimatedRemainingTokens = 0,
   * и eligiblePairs отсекает такую пару.
   */
  providerQuotas() {
    const pools = this.store.quotaSnapshot?.() ?? [];
    const flPools = pools.filter((p) => p.provider === SLOT_FREELLM);
    const unknown = flPools.length === 0 || flPools.some((p) => p.unknown);
    const estimatedRemainingTokens = unknown
      ? undefined
      : flPools.reduce((sum, p) => sum + Math.max(0, Number(p.remaining) || 0), 0);
    return {
      freellmapi: {
        estimatedRemainingTokens,
        unknown,
      },
    };
  }
  /** Допустимые пары задача–провайдер–модель: пусто, если подбор упал. */
  taskPairs(task, assessment) {
    try {
      return eligiblePairs({
        task,
        assessment: ordinaryProfileAssessment(this.ordinaryFreeCandidate(task), assessment),
        providers: this.ordinaryProviders(task, this.providerProfiles()).filter(
          (p) =>
            this.queueAssignmentAllowsProvider(task, p.name) &&
            (!this.freellmPilotActive() ||
              this.freellmPilotTask(task) === (p.name === SLOT_FREELLM) ||
              (p.name === SLOT_FREELLM && this.ordinaryFreeCandidate(task))),
        ),
        quotas: this.providerQuotas(),
        readiness: this.providerReadiness(),
      });
    } catch {
      return [];
    }
  }
  /** Подходящий провайдер ждущей задачи: null, если ни один провайдер не подходит. */
  waitingFit(task) {
    if (this.supervisedRuntime) return this.supervisedRuntime.waitingFit(task);
    if (this.config?.ordinaryTaskService?.observeOnly || this.config?.ordinaryTaskService?.engineering)
      return {
        provider: null,
        model: null,
        reason: 'Режим наблюдения: требуется отдельный допуск supervisor',
        eligibleExecutorIds: [],
      };
    const evaluation = this.evaluateTask(task);
    const pairs = this.taskPairs(task, evaluation);
    const { assignment, reason } = selectAssignment({ pairs });
    return {
      provider: assignment?.provider ?? null,
      model: assignment?.model ?? null,
      reason: reason ?? null,
      eligibleExecutorIds: [
        ...new Set(
          pairs
            .filter((pair) => pair.eligible && pair.quotaOk !== false)
            .map((pair) => this.executorId(pair.provider))
            .filter(Boolean),
        ),
      ].sort(),
    };
  }
  // В каждом представлении один слот может обозначать только одну выполняемую задачу.
  conflictingSlots(tasks) {
    const slots = new Set();
    for (const task of tasks) {
      if (task.status !== 'running') continue;
      const attempt = task.attempts.at(-1);
      if (attempt?.supervisedId) {
        const id = attempt.executorId;
        if (
          !['main', 'freellmapi'].includes(id) ||
          slots.has(id) ||
          attempt.ordinaryAdmission?.executorId !== id ||
          task.slot !== attempt.provider ||
          !['nvidia', 'freellmapi', 'sybil'].includes(attempt.provider) ||
          (attempt.provider === 'sybil' && (id !== 'freellmapi' || attempt.transport !== 'opencode')) ||
          !attempt.model?.startsWith(attempt.provider + '/')
        )
          return true;
        slots.add(id);
        continue;
      }
      const identities = new Set([
        this.attemptExecutorId(attempt),
        this.executorId(this.taskProvider(task)),
        this.executorId(attempt?.provider),
        this.executorId(task.slot),
        attempt?.ordinaryAdmission?.executorId,
      ]);
      for (const id of identities) {
        if (!id) continue;
        if (slots.has(id)) return true;
        slots.add(id);
      }
    }
    return false;
  }
  invalidateAdmission(snapshot) {
    snapshot.admissionConflict = 'ambiguous_running';
    snapshot.current = null;
    for (const group of [snapshot.currentByExecutor, snapshot.activeByProvider, snapshot.activeByExecutor ?? {}]) {
      for (const id of Object.keys(group)) group[id] = null;
    }
    for (const instance of snapshot.instances) instance.current = null;
    return snapshot;
  }
  /** Для старой панели показываем только однозначную задачу провайдера. */
  activeByProvider(tasks = this.store.list()) {
    const byProvider = { [SLOT_NVIDIA]: null, [SLOT_FREELLM]: null };
    const seen = new Set();
    for (const task of tasks.filter((t) => t.status === 'running')) {
      const provider = this.taskProvider(task);
      if (seen.has(provider)) {
        byProvider[provider] = null;
        continue;
      }
      seen.add(provider);
      const attempt = task.attempts.at(-1) ?? null;
      const evaluation = this.evaluateTask(task);
      const model = this.taskModel(task);
      const pairs = this.taskPairs(task, evaluation);
      const pair =
        pairs.find((p) => p.provider === provider && p.model === model) ??
        pairs.find((p) => p.provider === provider) ??
        null;
      const parts = [];
      if (attempt?.assignmentReason) parts.push(attempt.assignmentReason);
      else if (pair?.reason) parts.push(pair.reason);
      if (evaluation?.reason) parts.push(evaluation.reason);
      const executionPhase = attempt?.supervisedId
        ? (this.supervisedRuntime?.executionPhase?.(task) ?? supervisedExecutionPhase(task, null))
        : null;
      byProvider[provider] = {
        ...(executionPhase && { executionPhase }),
        devId: task.devId,
        queueId: task.id,
        provider,
        slot: this.attemptExecutorId(attempt) === 'freellmapi' ? 1 : 0,
        status: task.status,
        ...(attempt?.systemdObservation && { systemdObservation: attempt.systemdObservation }),
        startedAt: task.startedAt ?? null,
        attempt: attempt
          ? { number: attempt.number, startedAt: attempt.startedAt ?? null, branch: attempt.branch ?? null }
          : null,
        model,
        ...(attempt?.provider === 'sybil' && { transport: attempt.transport }),
        tier: evaluation?.tier ?? null,
        reason: parts.length ? parts.join(' — ') : null,
      };
    }
    return byProvider;
  }
  /** Окружение worker из worker.env: прокси нужен и собственным запросам к каталогу NVIDIA. */
  environment() {
    if (this.environmentCache) return this.environmentCache;
    let env = {};
    try {
      env = readEnvironment(this.config.environmentFile);
    } catch {
      env = {};
    }
    applyProxyEnv(env);
    this.environmentCache = env;
    return env;
  }
  /**
   * Живой снимок для сайта (dev #491): текущая задача с прогрессом попытки, ждущие записи, недавние попытки,
   * ресурсы и пауза. Публикует publishSnapshot; канал публикации выбирается при запуске.
   */
  async readWorkerUpdateJob(id) {
    return updaterRequest(`/jobs/${encodeURIComponent(id)}`);
  }
  /** Только текущие операции; историю проверок и неподтверждённое обновление за активность не выдаём. */
  async backgroundActivity() {
    const update = this.workerUpdate;
    if (update.lastJobId && ['accepted', 'running'].includes(update.lastJobStatus)) {
      try {
        const job = await this.readWorkerUpdateJob(update.lastJobId);
        if (job.jobId === update.lastJobId) {
          this.workerUpdate.lastJobStatus = job.status;
          if (['accepted', 'running'].includes(job.status))
            return { kind: 'updating-worker', detail: 'Выполняется обновление воркера' };
        }
      } catch {
        this.workerUpdate.error = 'Не удалось уточнить состояние задания обновления';
      }
    }
    if (this.model.checking) {
      const source = this.model.progress ?? {};
      const progress = {};
      for (const key of ['checked', 'total', 'percent'])
        if (Number.isFinite(source[key]) && source[key] >= 0)
          progress[key] = key === 'percent' ? Math.min(100, source[key]) : source[key];
      return {
        kind: 'checking-models',
        detail: 'Проверяются модели',
        ...(Object.keys(progress).length ? { progress } : {}),
      };
    }
    if (this.availability.checking)
      return { kind: 'checking-providers', detail: 'Проверяется доступность провайдеров' };
    if (this.workerUpdate.checking) return { kind: 'checking-updates', detail: 'Проверяется обновление воркера' };
    if (this.opencodeUpdate.checking) return { kind: 'checking-cli', detail: 'Проверяется версия OpenCode' };
    return null;
  }
  async snapshot(statisticsProtocol) {
    const workspaceJob = weeklySnapshotJob(this.config, this.scheduler);
    const tasks = this.store.list();
    const workspaceResults = new Map(
      this.store.recentWorkspaceReports(40).map((row) => [`${row.taskId}:${row.number}`, row]),
    );
    const entry = (t) => ({ devId: t.devId, queueId: t.id, createdAt: t.createdAt, attempts: t.attempts.length });
    const running = tasks.find((t) => t.status === 'running');
    const describeCurrent = (task) => {
      const attempt = task?.attempts.at(-1);
      if (!attempt) return null;
      const useful = lastUsefulStep(readJournal(attempt.dir, { limit: 60 }));
      const executionPhase = attempt.supervisedId
        ? (this.supervisedRuntime?.executionPhase?.(task) ?? supervisedExecutionPhase(task, null))
        : null;
      return {
        ...(executionPhase && { executionPhase }),
        ...entry(task),
        ...(attempt.ordinaryAdmission && {
          project: task.project,
          queueGeneration: task.queueGeneration,
          executorId: attempt.ordinaryAdmission.executorId,
          executionProfileId: attempt.ordinaryAdmission.profileId,
          trackerRev: attempt.ordinaryAdmission.trackerRev,
        }),
        status: task.status,
        startedAt: task.startedAt,
        provider: this.taskProvider(task),
        model: this.taskModel(task),
        ...(attempt.provider === 'sybil' && { transport: attempt.transport }),
        attempt: {
          number: attempt.number,
          startedAt: attempt.startedAt,
          activeMs: Math.round(attempt.activeMs),
          branch: attempt.branch,
        },
        lastUsefulStep: useful
          ? { at: useful.at, stage: useful.stage, event: useful.event, detail: useful.detail }
          : null,
        progress: readProgress(attempt.dir),
        ...(attempt.systemdObservation && { systemdObservation: attempt.systemdObservation }),
      };
    };
    const current = describeCurrent(running);
    const descriptors = [
      { id: 'main', name: 'Основной исполнитель', role: 'primary', provider: SLOT_NVIDIA },
      { id: 'freellmapi', name: 'FreeLLMAPI', role: 'test', provider: SLOT_FREELLM },
    ].filter(({ id }) => this.executorEnabled(id));
    const currentByExecutor = Object.fromEntries(descriptors.map(({ id }) => [id, null]));
    for (const task of tasks.filter((candidate) => candidate.status === 'running')) {
      const id = this.attemptExecutorId(task.attempts.at(-1));
      if (id && Object.hasOwn(currentByExecutor, id) && !currentByExecutor[id])
        currentByExecutor[id] = task === running ? current : describeCurrent(task);
    }
    const visibility = this.config.ordinaryTaskService?.engineering
      ? canonicalQueueVisibility(tasks, this.engineeringQueueObservation)
      : null;
    const visibleWaiting = visibility?.waiting ?? tasks.filter((task) => ['pending', 'blocked'].includes(task.status));
    const waiting = visibleWaiting.map((task) => {
      const fit = this.waitingFit(task);
      const assignment = queueAssignmentState(task);
      return {
        requestedExecutorId: assignment.executorId,
        queueAssignmentRev: assignment.revision,
        queueGeneration: task.queueGeneration ?? null,
        ...entry(task),
        project: task.project,
        status: task.status,
        reason: task.blockedReason ?? task.error ?? null,
        provider: fit.provider,
        providerReason: fit.reason,
        executorId: null,
        eligibleExecutorIds: fit.eligibleExecutorIds,
      };
    });
    const instances = descriptors.map((descriptor) => {
      const paused = this.executorPaused(descriptor.id);
      const active = currentByExecutor[descriptor.id];
      const route = this.supervisedRuntime?.provider(descriptor.id);
      if (route) {
        descriptor.provider = route;
        if (descriptor.id === 'freellmapi') descriptor.name = 'Второй исполнитель';
      }
      return {
        ...descriptor,
        ...(active && {
          provider: active.provider,
          ...(descriptor.id === 'freellmapi' && active.provider !== SLOT_FREELLM && { name: 'Второй исполнитель' }),
        }),
        paused,
        status: active ? 'busy' : paused || this.store.paused() ? 'paused' : 'idle',
        current: active ? { devId: active.devId, queueId: active.queueId } : null,
        queueLen: waiting.filter((task) => task.eligibleExecutorIds.includes(descriptor.id)).length,
      };
    });
    const recentAttempts = tasks
      .flatMap((t) =>
        t.attempts
          .filter((a) => a.outcome)
          .map((a) => ({
            devId: t.devId,
            queueId: t.id,
            number: a.number,
            executorId: this.attemptExecutorId(a),
            startedAt: a.startedAt,
            finishedAt: a.finishedAt ?? null,
            durationMs: a.finishedAt ? a.finishedAt - a.startedAt : null,
            outcome: a.outcome,
            reason: a.reason ?? null,
            warning: a.warning ?? null,
            completionKind: a.completionKind ?? null,
            error: a.outcome === 'completed' ? null : (a.error ?? t.error ?? '').slice(0, 300) || null,
          })),
      )
      .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));

    const executorHistory = new Map(descriptors.map(({ id }) => [id, 0]));
    const seenAttempts = new Map();
    const history = [];
    let globalCount = 0;
    for (const attempt of recentAttempts) {
      const known = seenAttempts.get(attempt.queueId) ?? new Set();
      if (known.has(attempt.number)) continue;
      seenAttempts.set(attempt.queueId, known);
      known.add(attempt.number);
      const count = executorHistory.get(attempt.executorId);
      if (count !== undefined) executorHistory.set(attempt.executorId, count + 1);
      const globalNewest = globalCount++ < 30;
      if (!globalNewest && !(count !== undefined && count < 15)) continue;
      const result =
        attempt.outcome === 'completed' ? this.store.attemptResult(attempt.queueId, attempt.number)?.result : null;
      const row = { ...attempt, ...(result ? completionCaveat(result) : {}) };
      if (attempt.outcome === 'completed') {
        const release = this.store.attemptRelease(attempt.queueId, attempt.number);
        if (release) {
          const failure = safeReleaseFailure(release.failure);
          row.release = { checks: release.checks, delivery: release.delivery, ...(failure && { failure }) };
          // Акт доставки хранится отдельно от фактического результата модели.
          // Не читаем произвольные поля/сырой reason из штатной квитанции в публичный снимок.
          if (!release.ready && release.delivery !== 'pilot-hold')
            row.release.warning =
              releaseFailureReason(failure) ??
              (release.delivery === 'git-confirmed'
                ? 'Коммиты в origin/main; проверки выпуска и деплой не подтверждены.'
                : 'Доставка не подтверждена.');
        }
      }
      if (!globalNewest) {
        // Additional rows are compact; full supplemental details stay in the per-attempt report.
        for (const field of ['reason', 'warning', 'completionKind', 'error'])
          if (typeof row[field] === 'string') row[field] = row[field].slice(0, 100);
      }
      history.push(row);
      if (globalCount >= 30 && [...executorHistory.values()].every((count) => count >= 15)) break;
    }
    // Оценка целиком — для текущей задачи, иначе для первой ждущей: её тир и бюджет видны сразу.
    const evaluated = running ?? visibleWaiting[0] ?? null;
    if (evaluated) this.rememberEvaluation(evaluated);
    const activeByProvider = this.activeByProvider(tasks);
    const activeByExecutor = tasks.some((t) => t.status === 'running' && t.attempts.at(-1)?.supervisedId)
      ? Object.fromEntries(
          descriptors.map(({ id }) => {
            const task = tasks.find((t) => t.status === 'running' && this.attemptExecutorId(t.attempts.at(-1)) === id);
            return [id, task ? this.activeByProvider([task])[this.taskProvider(task)] : null];
          }),
        )
      : null;
    const activity = await this.backgroundActivity();
    const snapshot = {
      host: os.hostname(),
      version: workerVersion(),
      update: this.workerUpdateState(),
      model: this.config.model || null,
      provider: providerOfModel(this.config.model) || null,
      modelReady: (await this.providerReady()) || false,
      models: this.modelsSnapshot(),
      activity,
      availability: this.availabilityState(),
      paused: this.store.paused() || Boolean(this.model.waiting),
      error: this.error,
      syncError: this.syncError,
      resources: {
        reason: this.sample.reason,
        memoryHighMiB: this.sample.memoryHighMiB,
        memoryUsedMiB: this.sample.memoryUsedMiB,
        mode: this.sample.mode,
        availableMiB: this.sample.availableMiB,
        swapFreeMiB: this.sample.swapFreeMiB,
        memoryPsi: this.sample.memoryPsi,
        minecraft: this.sample.minecraft,
        checkedAt: this.sample.checkedAt,
      },
      current,
      currentByExecutor,
      instances,
      activeByProvider,
      ...(activeByExecutor && { activeByExecutor }),
      freellmapi: this.freellmapiSnapshotState(),
      analytics: this.analytics ? this.analytics.status() : { configured: false },
      speedProbe: this.speedProbeStatus(),
      evaluation: this.lastEvaluation ?? null,
      waiting,
      ...(visibility && { canonicalQueueObservation: visibility.summary }),
      ...(this.engineeringMigration && { migrationQueue: this.engineeringMigration.inspect() }),
      opencode: this.opencodeUpdateState(),
      ...(statisticsProtocol
        ? { statisticsProtocol }
        : {
            stats: this.store.modelStats(),
            passiveStats: this.passiveStatsSnapshot(),
            qualityCases: this.store.qualitySummary(),
          }),
      history,
      workspace: workspaceTelemetry({
        tasks,
        result: (id, number) => workspaceResults.get(`${id}:${number}`),
        jobId: this.config.weeklyWorkspaceAuditJobId,
        job: workspaceJob,
      }),
      updatedAt: Date.now(),
    };
    return this.conflictingSlots(tasks) ? this.invalidateAdmission(snapshot) : snapshot;
  }
  /**
   * Публикация снимка: цикл serve.mjs зовёт раз в snapshotPollMs; при смене состояния уходит сразу,
   * без изменения — раз в snapshotHeartbeatMs, чтобы сайт видел, что воркер жив.
   */
  passiveStatsSnapshot() {
    const asOf = Math.floor(Date.now() / 60000) * 60000;
    if (this._passiveStats?.asOf !== asOf) this._passiveStats = passiveStats(this.store.db, { asOf });
    return this._passiveStats;
  }
  publishSnapshot() {
    const result = (this.snapshotPublication ?? Promise.resolve()).catch(() => {}).then(() => this._publishSnapshot());
    this.snapshotPublication = result;
    return result;
  }
  async _publishSnapshot() {
    const publisher = this.directChannel ?? this.tracker;
    if (!publisher || this.stopping) return false;
    const stateVersion = this.directChannel?.control.version();
    const snapshot = await this.snapshot(this.directChannel?.statisticsProtocol);
    if (this.directChannel) Object.assign(snapshot, { stateVersion, manualPaused: this.store.paused() });
    // Проверяем заново после асинхронного сбора и после подтверждения публикации.
    const conflict = () => this.conflictingSlots(this.store.runningTasks());
    if (conflict()) this.invalidateAdmission(snapshot);
    // Отпечаток без updatedAt: меняется только состояние, а не момент публикации
    const fingerprint = JSON.stringify(snapshot, (key, value) => (key === 'updatedAt' ? undefined : value));
    const heartbeat = Date.now() - this.snapshotPublishedAt > this.config.snapshotHeartbeatMs;
    if (!heartbeat && fingerprint === this.snapshotFingerprint) return !snapshot.admissionConflict;
    try {
      await publisher.publish(snapshot);
      if (!snapshot.admissionConflict && conflict()) {
        this.snapshotFingerprint = null;
        await publisher.publish(this.invalidateAdmission(structuredClone(snapshot)));
        return false;
      }
      this.syncError = this.observationQueueError ?? null;
      this.snapshotFingerprint = fingerprint;
      this.snapshotPublishedAt = Date.now();
      return !snapshot.admissionConflict;
    } catch (e) {
      // Ошибка сети видна по адресу, статусу и коду причины — иначе «fetch failed» ничего не говорит
      const failure = e.network ?? {
        operation: 'publish',
        endpoint: '',
        status: null,
        cause: { code: null, message: e.message },
      };
      this.syncError = `Публикация снимка воркера: ${failureText(failure)}`;
      console.error(this.syncError);
      return false;
    }
  }
  /**
   * Журнал потока с курсором: offset — байт, с которого читать, limit — сколько байт отдать.
   * Строки не режутся: курсор всегда на границе строки, длинная строка добирается целиком.
   */
  logs(id, { attempt = null, offset = 0, limit = 262144, filter = null, stream = 'output' } = {}) {
    const task = this.store.get(id);
    const index = attempt === null || attempt === undefined ? task.attempts.length - 1 : Number(attempt) - 1;
    const current = task.attempts[index];
    const name = STREAMS[stream] ?? STREAMS.output;
    const empty = {
      text: '',
      offset: 0,
      next: null,
      size: 0,
      complete: true,
      stream,
      attempt: current?.number ?? null,
    };
    if (!current) return empty;
    const file = path.join(current.dir, name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return empty;
    }
    const size = stat.size;
    let start = Math.max(0, Math.min(Number(offset) || 0, size));
    if (start > 0 && start < size) {
      // Курсор всегда на границе строки: начало с середины строки не читаем
      const head = this.readBytes(file, start - 1, 1);
      if (head !== '\n') {
        const next = this.readBytes(file, start, 65536);
        const nl = next.indexOf('\n');
        start += nl >= 0 ? nl + 1 : next.length;
        if (start >= size) return { ...empty, size, offset: Number(offset) || 0, next: size, complete: true };
      }
    }
    const want = Math.max(1024, Math.min(Number(limit) || 262144, 8 * 1024 * 1024));
    let chunk = this.readBytes(file, start, want);
    let consumed = Buffer.byteLength(chunk, 'utf8');
    let complete = start + consumed >= size;
    if (!complete && !chunk.includes('\n')) {
      // Строка длиннее лимита — дочитываем её целиком, чтобы не разрезать JSON пополам
      const extra = this.readBytes(file, start + consumed, Math.min(4 * 1024 * 1024, size - start - consumed));
      chunk += extra;
      consumed = Buffer.byteLength(chunk, 'utf8');
      complete = start + consumed >= size || chunk.includes('\n');
    } else if (!complete) {
      const cut = chunk.lastIndexOf('\n');
      if (cut >= 0) {
        chunk = chunk.slice(0, cut + 1);
        consumed = Buffer.byteLength(chunk, 'utf8');
      }
    }
    let text = chunk;
    if (filter) {
      const pattern =
        filter.startsWith('/') && filter.endsWith('/') && filter.length > 2
          ? new RegExp(filter.slice(1, -1), 'i')
          : null;
      text = text
        .split('\n')
        .filter((line) => (pattern ? pattern.test(line) : line.toLowerCase().includes(filter.toLowerCase())))
        .join('\n');
    }
    return {
      text,
      offset: start,
      next: start + consumed,
      size,
      complete,
      stream,
      attempt: current.number,
      lines: text ? text.split('\n').filter(Boolean).length : 0,
    };
  }
  /** Чтение куска файла как текст: границы многобайтовых символов не рвут строку. */
  readBytes(file, position, length) {
    if (length <= 0) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, position);
      return buf.subarray(0, read).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }
  cancel(id) {
    return this.serial(() => this.cancelTask(id));
  }
  /** Задача дошла до агента OpenCode: по файлу, который runner пишет перед запуском модели */
  agentStarted(attempt, result = null) {
    if (result && result.agentStarted !== undefined) return result.agentStarted === true;
    const dir = attempt?.dir;
    return !!dir && fs.existsSync(path.join(dir, 'agent-started'));
  }
  /**
   * Единая финализация попытки: результат каждой попытки хранится один раз и больше не меняется,
   * итог задачи ссылается на актуальную попытку. Причина — timeout, OOM, отмена, сбой запуска.
   */
  finalizeAttempt(task, attempt, { outcome, reason, result = null, error = null }) {
    const previous = this.store.attemptResult(task.id, attempt.number);
    const stored = previous ?? this.store.finalizeAttempt(task.id, attempt.number, { outcome, reason, result });
    const finalized = stored ?? {
      outcome,
      reason,
      result,
      finalizedAt: Date.now(),
    };
    attempt.outcome = finalized.outcome;
    attempt.reason = finalized.reason ?? reason;
    attempt.finishedAt = finalized.finalizedAt;
    attempt.error = previous ? (finalized.result?.error ?? null) : (error ?? finalized.result?.error ?? null);
    attempt.warning = finalized.result?.warning ?? null;
    attempt.completionKind = finalized.result?.completionKind ?? null;
    const summary = {
      attempt: attempt.number,
      outcome: finalized.outcome,
      reason: finalized.reason ?? reason,
      ok: finalized.outcome === 'completed',
      error: attempt.error,
      finishedAt: finalized.finalizedAt,
      ...(attempt.warning ? { warning: attempt.warning, completionKind: attempt.completionKind ?? 'warning' } : {}),
      ...(finalized.result?.commits ? { commits: finalized.result.commits } : {}),
      ...(finalized.result?.branch ? { branch: finalized.result.branch } : {}),
    };
    task.result = summary;
    task.error = summary.ok ? null : (attempt.error ?? summary.reason ?? null);
    if (!previous)
      appendJournal(attempt.dir, {
        stage: 'worker',
        event: 'finalize',
        status: outcome === 'completed' ? 'ok' : 'error',
        detail: `${reason}`,
        attempt: attempt.number,
        ...(attempt.error ? { error: { message: attempt.error } } : {}),
      });
    return summary;
  }
  async cancelTask(id) {
    let task = this.store.get(id);
    if (task.status === 'cancelled' && !task.cleanupError) return task;
    if (task.status === 'completed') throw new Error('Выполненная задача уже завершена; отмена не откатывает выпуск');
    task = this.store.update(id, { cancelRequested: true });
    const attempt = task.attempts.at(-1);
    if (attempt?.supervisedId) {
      if (!this.supervisedRuntime) throw Error('Для остановки требуется supervisor');
      await this.supervisedRuntime.stop(task);
      return this.store.get(id);
    }
    let stopped = !attempt;
    try {
      if (attempt) {
        const state = await this.executor.inspect(attempt.unit);
        if (this.trustedUnits.owns(task, attempt) && !this.trustedUnits.matches(task, attempt, state, true)) {
          this.trustedUnits.unresolved(task, attempt, 'cancel-requires-operator');
          throw new Error('Идентичность unit не подтверждена; остановка требует оператора');
        }
        if (state.LoadState !== 'not-found') await this.executor.stop(attempt.unit);
        stopped = true;
        const cleanup =
          attempt.pilot || attempt.ordinaryAdmission
            ? null
            : await archiveAndRemove(this.config.projects[task.project], attempt);
        task.attempts[task.attempts.length - 1] = { ...attempt, cleanup, finishedAt: Date.now(), outcome: 'cancelled' };
        // Итог задачи — отменённая попытка, а не результат прошлой
        this.finalizeAttempt(task, task.attempts[task.attempts.length - 1], {
          outcome: 'cancelled',
          reason: REASONS.cancelled,
          error: 'Отменено владельцем',
        });
      }
      const updated = this.store.update(id, {
        status: 'cancelled',
        finishedAt: Date.now(),
        attempts: task.attempts,
        cleanupError: null,
        error: task.error ?? null,
        result: task.result ?? null,
      });
      this.trackOutcome(updated, this.agentStarted(attempt));
      if (attempt) this.sessions?.finished(id, attempt.number);
      return updated;
    } catch (e) {
      this.store.update(id, {
        status: stopped ? 'failed' : 'running',
        error: 'Отмена не завершена',
        cleanupError: e.message,
      });
      throw e;
    }
  }
  retry(id, { resume = false, force = false } = {}) {
    return this.serial(async () => {
      const task = this.store.get(id);
      if (
        this.freellmPilotTask(task) ||
        task.attempts.at(-1)?.pilot === true ||
        task.attempts.at(-1)?.ordinaryAdmission
      )
        throw new Error(
          'Пилот: новая постановка через трекер разрешена только после доказанного сбоя до запуска модели',
        );
      if (!['failed', 'cancelled'].includes(task.status) || task.cleanupError)
        throw new Error('Повтор доступен после завершённой ошибки или отмены');
      const memoryPrevious = task.attempts.at(-1);
      if (memoryPrevious && this.store.attemptResult(id, memoryPrevious.number)?.reason === REASONS.memoryIdle)
        throw new Error('Ручной повтор после memory-idle требует отдельной приёмки (#1021); трекер не изменён');
      if (task.loop?.detected && !force)
        throw new Error(
          `Обнаружен повтор одного шага без прогресса (${task.loop.reason ?? task.loop.signature ?? 'подробности в ocw diagnose'}). ` +
            'Повтор без --force запрещён: неизвестные побочные эффекты повторять нельзя.',
        );
      let recovery = null;
      if (resume) {
        const attempt = task.attempts.at(-1);
        const project = this.config.projects[task.project];
        // Отменённая попытка: worktree снят, но архив есть — восстанавливаем до продолжения
        if (attempt && !fs.existsSync(attempt.worktree) && attempt.cleanup?.archive) {
          const restored = await restoreCancelledAttempt(project, attempt);
          appendJournal(attempt.dir, {
            stage: 'resume',
            event: 'restore',
            status: 'ok',
            detail: `worktree восстановлен из архива отмены: ${restored.worktree}`,
          });
        }
        recovery = await recoverAttempt(project, attempt, this.config);
      }
      let queuedCard = null;
      if (this.tracker) {
        // Повтор возможен, только если задача снова в очереди трекера; чужую в работе он не отдаст
        const note = resume ? 'Повтор с продолжением сессии' : 'Повтор задачи';
        try {
          queuedCard = await this.tracker.queue(task.devId, note);
        } catch (e) {
          // Трекер ставит в очередь только todo/queued; своя задача в doing — вернуть её в todo и повторить.
          // Чужую (другого исполнителя) и закрытую не трогаем.
          const dev = await this.devState(task.devId).catch(() => null);
          const own =
            dev?.status === 'doing' &&
            String(dev.assignee ?? '').toLowerCase() === String(this.config.agentName).toLowerCase();
          if (!own)
            throw Object.assign(new Error(`Трекер не вернул задачу в очередь: ${e.message}`), { statusCode: 409 });
          await this.tracker.request('PATCH', `tasks/${task.devId}`, {
            status: 'todo',
            note: 'Возврат в «Надо» для повтора очереди воркера',
          });
          queuedCard = await this.tracker.queue(task.devId, note);
        }
      }
      const previous = task.attempts.at(-1);
      if (previous)
        appendJournal(previous.dir, {
          stage: 'retry',
          event: 'schedule',
          status: 'info',
          detail: resume ? 'повтор с продолжением сессии' : 'повтор задачи',
        });
      return this.store.update(id, {
        ...(queuedCard?.task && {
          queueGeneration: queuedCard.task.queueGeneration,
        }),
        recovery,
        automaticResumeFrom: null,
        status: 'pending',
        error: null,
        cancelRequested: false,
        trackerOutcome: null,
        finishedAt: null,
        notBefore: 0,
        retryCount: 0,
        waitNetwork: false,
      });
    });
  }
  /** Проект, в который попадают задачи, забранные из очереди трекера */
  pullProjectName() {
    const names = Object.keys(this.config.projects);
    const want = this.config.pullProject;
    if (want && this.config.projects[want]) return want;
    let workflow = this.config.workflowRepo;
    try {
      if (workflow) workflow = fs.realpathSync(workflow);
    } catch {
      /* workflowRepo может ещё не существовать */
    }
    return names.find((n) => this.config.projects[n].repo === workflow) ?? names[0];
  }
  /**
   * Записать на задаче, что сообщить трекеру: release — задача возвращается в «Надо» (запуск не состоялся
   * или дроп после ошибки, независимо от того, начал ли агент), note — запись в журнале без смены статуса
   * (отмена владельцем после старта агента).
   */
  trackOutcome(task, started, { dropped = false } = {}) {
    if (this.config.ordinaryTaskService && !task.attempts.length) return;
    if (!this.tracker || task.status === 'completed' || task.attempts.at(-1)?.ordinaryAdmission) return;
    this.store.update(task.id, {
      trackerOutcome: !started || dropped ? 'release' : 'note',
      trackerOutcomeId: randomUUID(),
    });
  }
  /** Локальный исход и решение о возврате фиксируются вместе до сверки очереди. */
  finishNetworkWait(task) {
    this.store.update(task.id, {
      status: 'failed',
      finishedAt: Date.now(),
      waitNetwork: false,
      notBefore: 0,
      ...(this.tracker &&
        !task.attempts.at(-1)?.ordinaryAdmission && { trackerOutcome: 'release', trackerOutcomeId: randomUUID() }),
    });
  }
  /** Отдельное уведомление: повтор шага, восстановление, диагностика — уходит в трекер один раз. */
  notice(task, text) {
    this.store.update(task.id, { notice: text, noticeId: randomUUID() });
  }
  /** Неизвестный исход допускает только чтение, в том числе после аварийного выхода. */
  async flushTracker() {
    if (!this.tracker) return;
    for (const field of ['trackerOutcome', 'notice']) {
      const key = field + 'Hold';
      for (const task of this.store.list()) {
        const pending = field === 'notice' ? !!task.notice : ['release', 'note'].includes(task.trackerOutcome);
        if (!pending && !task[key]) continue;
        try {
          await this.flushTrackerItem(task, field, key);
        } catch (e) {
          this.error = `Доставка в трекер (#${task.devId}): ${e.message}`;
          if (this.stopping || e.network) return;
        }
      }
    }
  }
  async flushTrackerItem(task, field, key) {
    const notice = field === 'notice';
    const release = !notice && task.trackerOutcome === 'release';
    const cleared = notice ? null : 'done';
    const fingerprint = (t) =>
      createHash('sha256')
        .update(JSON.stringify([t.devId, t[field + 'Id'], t[field]]))
        .digest('hex');
    const digest = (text) => createHash('sha256').update(text.trim()).digest('hex');
    let hold = task[key];
    if (hold) {
      const { task: remote, notes } = await this.tracker.request('GET', `tasks/${hold.devId}`);
      if (
        remote?.id !== hold.devId ||
        !hold.author ||
        !Array.isArray(notes) ||
        !notes.some(
          (n) =>
            n?.task === hold.devId &&
            n.kind === 'note' &&
            n.author === hold.author &&
            typeof n.text === 'string' &&
            digest(n.text) === hold.hash,
        )
      )
        throw new Error(`Нет подтверждения записи ${hold.id}, повтор запрещён`);
    } else {
      const deliveryId = task[field + 'Id'];
      if (
        typeof deliveryId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(deliveryId)
      )
        throw new Error('Старая запись без UUID требует сверки, отправка запрещена');
      const reason = task.error ?? 'причина не указана';
      const attempts = task.attempts.length;
      const text = notice
        ? task.notice
        : release
          ? `Очередь воркера: ${attempts ? `попытка ${attempts} остановлена, задача возвращена в «Надо»` : 'запуск не состоялся, задача возвращена в «Надо»'} — ${reason}`
          : `Очередь воркера: попытка ${attempts} остановлена — ${reason}`;
      if (!notice) {
        const state = await this.devState(task.devId);
        if (!state?.status) throw new Error('Статус трекера не подтверждён, отчёт отложен');
        if (['done', 'review'].includes(state.status)) {
          this.store.compareTrackerDelivery(task, { [field]: cleared, [field + 'Id']: null });
          return;
        }
      }
      if (this.stopping) return;
      const id = randomUUID();
      const message = text.trim() + '\n\n[ocw:' + id + ']';
      hold = {
        id,
        devId: task.devId,
        author: this.tracker.agentName,
        hash: digest(message),
        pending: fingerprint(task),
      };
      if (!this.store.compareTrackerDelivery(task, { [key]: hold })) return;
      if (release) {
        try {
          await this.tracker.release(task.devId, message, { unlessQueuedAfter: task.updatedAt ?? 0 });
        } catch (error) {
          // Только подтверждённая ошибка предварительного GET исключает мутацию.
          if (error.delivery === 'not-sent') {
            const latest = this.store.get(task.id);
            if (latest[key]?.id === id) this.store.compareTrackerDelivery(latest, { [key]: null });
          }
          throw error;
        }
      } else await this.tracker.note(task.devId, message);
    }
    const current = this.store.get(task.id);
    if (current[key]?.id !== hold.id) return;
    this.store.compareTrackerDelivery(current, {
      [key]: null,
      ...(fingerprint(current) === hold.pending && { [field]: cleared, [field + 'Id']: null }),
    });
  }
  /**
   * Сверка с очередью трекера: он — источник правды (задача в queued ждёт воркер).
   * Новые queued забираем, исчезнувшие из queued снимаем, пока по ним не началась работа агента.
   * Порядок трекера применяется ко всем ждущим записям: пересортировка на сайте доходит и до уже забранных.
   * Активные записи и записи с недоставленным итогом (release/note) заново не берём. Запись, отработанную
   * по текущей постановке (в очереди нет ничего свежее записи о задаче), тоже не берём. Постановка, сделанная
   * позже записи (повтор с сайта после завершения или дропа), берётся снова: иначе она навсегда висит
   * в очереди сайта и рассинхронизирует статус на /dev (#557).
   */
  syncTracker() {
    return this.serial(async () => {
      if (!this.tracker || this.stopping) return;
      let queued;
      try {
        queued = await this.tracker.queued();
      } catch (e) {
        this.syncError = `Очередь трекера недоступна: ${e.message}`;
        if (this.config?.ordinaryTaskService?.observeOnly || this.config?.ordinaryTaskService?.engineering)
          this.observationQueueError = this.syncError;
        if (this.config?.ordinaryTaskService?.engineering) {
          this.engineeringQueueObservation = null;
          this.engineeringQueueCheckedAt = null;
        }
        this.engineeringMigration?.invalidate();
        return;
      }
      if (this.config?.ordinaryTaskService?.observeOnly || this.config?.ordinaryTaskService?.engineering) {
        try {
          await this.adoptTrackerQueue(queued);
          this.observationQueueError = this.syncError;
        } catch (e) {
          this.syncError = `Очередь трекера не подтверждена: ${e.message}`;
          this.observationQueueError = this.syncError;
          if (this.config.ordinaryTaskService.engineering) {
            this.engineeringQueueObservation = null;
            this.engineeringQueueCheckedAt = null;
            this.engineeringMigration?.invalidate();
          }
        }
      } else await this.adoptTrackerQueue(queued);
    });
  }
  /** Применяет полный серверный порядок, включая добавленные зависимости, без повторного входа в serial. */
  async adoptTrackerQueue(queued) {
    // Engineering visibility must reflect the complete validated canonical
    // response, not a filtered list that could falsely look empty.
    const canonicalRows = queued;
    queued = queued.filter((t) => t.workerMayTake !== false);
    const trackerRows = new Map(queued.map((t) => [t.id, t]));
    if (this.config?.ordinaryTaskService?.observeOnly) {
      // The newest canonical generation replaces only a never-started
      // local observation. It is not a tracker requeue or retry.
      const locals = this.store.list();
      if (
        locals.some(
          (task) =>
            task.status === 'running' ||
            task.attempts.length ||
            (trackerRows.has(task.devId) && trackerRows.get(task.devId).queueGeneration < task.queueGeneration),
        )
      )
        throw Error('Каталог наблюдения содержит попытку или устаревшее поколение');
      for (const task of locals) {
        const generation = trackerRows.get(task.devId)?.queueGeneration;
        if (
          ['pending', 'blocked'].includes(task.status) &&
          Number.isSafeInteger(generation) &&
          generation > task.queueGeneration
        )
          this.store.update(task.id, { status: 'cancelled', error: 'В трекере появилась новая постановка' });
      }
    }
    if (this.config?.ordinaryTaskService?.engineering) {
      // Only a root-approved, fresh migration cut may supply engineering
      // identities. Never recreate a held historical generation with a new UUID.
      // Separate a fresh complete queue read from authorization. Neither
      // empty nor held is a network error, and neither grants admission.
      this.engineeringQueueObservation = null;
      this.engineeringQueueCheckedAt = null;
      const observation = canonicalQueueObservation(canonicalRows, false);
      const permitted = this.engineeringMigration?.observe(queued, this.store.list()) === true;
      if (permitted && observation.state !== 'empty') observation.state = 'ready';
      if (permitted) {
        const candidates = this.engineeringMigration.adoptable?.() ?? [];
        // Ledger-created queue IDs are immutable and transactionally bound to their proof.
        if (candidates.length) {
          try {
            this.store.adoptPostAuditOrigins(candidates);
          } catch (e) {
            this.engineeringMigration.invalidate();
            throw e;
          }
        }
      }
      this.engineeringQueueObservation = observation;
      this.syncError = null;
      if (permitted) this.engineeringQueueCheckedAt = observation.updatedAt;
      return;
    }
    this.syncError = null;
    for (const task of this.store.list()) {
      const row = trackerRows.get(task.devId);
      const generation = row?.queueGeneration;
      if (
        ['pending', 'blocked'].includes(task.status) &&
        task.attempts.length &&
        task.trackerQueueHold &&
        row?.project === task.project
      ) {
        if ((generation ?? null) === (task.queueGeneration ?? null)) {
          this.store.setTrackerQueueHold(task.id, false);
        } else if (Number.isSafeInteger(generation) && generation > (task.queueGeneration ?? 0)) {
          // A fresh incarnation is not permission to re-run the old one. Preserve all old attempts and files.
          this.store.update(task.id, {
            status: 'cancelled',
            error: null,
            trackerOutcome: 'done',
            trackerDisposition: 'superseded',
          });
          continue;
        }
      }
      // The tracker can release and requeue between two polls. Retire only the superseded,
      // never-started assigned record; do not deliver a release for the new incarnation.
      if (
        ['pending', 'blocked'].includes(task.status) &&
        !task.attempts.length &&
        task.queueAssignment?.queueGeneration === task.queueGeneration &&
        Number.isSafeInteger(generation) &&
        generation > task.queueGeneration
      ) {
        this.store.update(task.id, { status: 'cancelled', error: 'В трекере появилась новая постановка' });
      }
    }
    this.refreshQueueOrder(queued);
    const ids = new Set(queued.map((t) => t.id));
    for (const task of this.store
      .list()
      .filter((t) => ['pending', 'blocked'].includes(t.status) && !ids.has(t.devId))) {
      try {
        if (task.attempts.length) {
          // A direct status may explain a missing row, but only a fresh matching full queue corroborates a retry.
          this.store.setTrackerQueueHold(task.id, true);
          const state = await this.devState(task.devId);
          // Неполный список queued сам по себе не доказывает отмену уже запущенной ранее работы.
          if (!state?.status) continue;
          if (state.status === 'done' || state.status === 'review') {
            this.store.update(task.id, {
              status: 'cancelled',
              finishedAt: Date.now(),
              error: null,
              trackerOutcome: 'done',
              trackerDisposition: state.status,
            });
            continue;
          }
          if (state.status === 'queued' || state.status === 'doing') continue;
        }
        const cancelled = await this.cancelTask(task.id);
        this.store.update(task.id, { error: 'Снята из очереди: задачи нет в статусе queued' });
        this.trackOutcome(cancelled, this.agentStarted(task.attempts.at(-1)));
      } catch (e) {
        this.syncError = `Снятие ${task.id}: ${e.message}`;
        return;
      }
    }
    for (const t of queued) {
      const mine = this.store.list().filter((x) => x.devId === t.id);
      const pending = mine.find((x) => ['pending', 'blocked'].includes(x.status));
      const targetProject = t.project || 'unassigned';
      if (pending && pending.project !== targetProject && !pending.attempts.length) {
        this.store.update(pending.id, { project: targetProject });
      }
      if (mine.some((x) => ['pending', 'blocked', 'running'].includes(x.status))) continue;
      const lastGeneration = Math.max(0, ...mine.map((x) => x.queueGeneration ?? 0));
      // Повторная постановка с сайта (вырос queueGeneration) важнее отложенного итога прошлой попытки:
      // даже если release/note ещё не доставлен в трекер, такую задачу берём снова (#557).
      const requeued = mine.length && (t.queueGeneration ?? 0) > lastGeneration;
      if (mine.some((x) => x.trackerOutcome === 'release' || x.trackerOutcome === 'note') && !requeued) continue;
      if (mine.length && (t.queueGeneration ?? 0) <= lastGeneration) continue;
      try {
        // Проект берётся точно из карточки; неизвестный или пропущенный project не заменяется сайтом.
        const projectForTask = t.project || 'unassigned';
        const created = this.store.add(
          projectForTask,
          TrackerClient.taskText(t, this.tracker.siteUrl),
          t.queuedAt ?? null,
          t.queueGeneration ?? null,
        );
        this.store.update(created.id, { trackerKind: t.kind ?? null, trackerArea: t.area ?? null });
        if (!t.project || !Object.hasOwn(this.config.projects, t.project))
          this.store.update(created.id, { blockedReason: `Проект ${t.project || '(не задан)'} недоступен воркеру` });
        else if (t.blockedReason) this.store.update(created.id, { blockedReason: t.blockedReason });
        if (!this.config.ordinaryTaskService)
          await this.tracker.note(t.id, `Забрано в очередь воркера: запись ${created.id.slice(0, 8)}`);
      } catch (e) {
        this.syncError = `Очередь трекера (#${t.id}): ${e.message}`;
        return;
      }
    }
  }

  /**
   * Следующая готовая задача из очереди. Задача с незавершённым предшественником (связи blocks)
   * сначала просит трекер атомарно подготовить разрешённую цепочку. Затем перечитывает очередь и выбирает
   * корень. Если цепочка недоступна, цель откладывается без попытки; причина видна на сайте.
   */
  freellmPilotActive() {
    return Boolean(this.config.freellmapiEnabled && this.config.freellmapiPilotDevIds?.length);
  }
  freellmPilotTask(task) {
    return this.freellmPilotActive() && this.config.freellmapiPilotDevIds.includes(task.devId);
  }
  freellmPilotAssessment(task) {
    if (!this.freellmPilotTask(task) || !this.boundedReviewHistoryClear(task)) return null;
    return assessPilotDocumentation(task, this.config.freellmapiPilotFiles?.[task.devId]);
  }
  boundedReviewHistoryClear(task) {
    for (const row of this.store.list()) {
      if (row.devId !== task.devId) continue;
      for (const attempt of row.attempts ?? []) {
        if (attempt.pilot !== true && !attempt.ordinaryAdmission) continue;
        if (this.engineeringMigration?.retiredAttemptAllows?.(task, row, attempt) === true) continue;
        const saved = this.store.attemptResult(row.id, attempt.number);
        const preRecorded =
          saved?.result?.pre === true ||
          (attempt.dir &&
            readJournal(attempt.dir, { limit: 0 }).some(
              (entry) => entry.stage === 'worker' && entry.event === 'error' && entry.pre === true,
            ));
        // Only a new explicit tracker generation may recover a proven pre-model failure.
        if (
          row.id === task.id ||
          !Number.isSafeInteger(task.queueGeneration) ||
          !Number.isSafeInteger(row.queueGeneration) ||
          !(task.queueGeneration > row.queueGeneration && row.queueGeneration > 0) ||
          saved?.outcome !== 'failed' ||
          saved.result?.stageEvidence?.claimOutcomeUncertain ||
          saved.result?.agentStarted !== false ||
          !preRecorded ||
          this.agentStarted(attempt)
        )
          return false;
      }
    }
    return true;
  }
  ordinaryFreePool() {
    return Object.values(this.config.projects ?? {}).some((project) => project.ordinaryFree);
  }
  boundedReviewRequested(task) {
    return (
      isBoundedDocs(this.config.projects?.[task.project]?.ordinaryFree) &&
      qualifiesBoundedDocs({ kind: task.trackerKind, area: task.trackerArea })
    );
  }
  ordinaryFreeCandidate(task, assignment = queueAssignmentState(task)) {
    const profile = validatedOrdinaryProfile(task.project, this.config.projects?.[task.project], this.config);
    if (profile?.route === null || !ordinaryCandidate(profile, task, assignment, this.queueAssignmentNeedsPilot(task)))
      return null;
    return (!this.config.ordinaryTaskService && !isBoundedDocs(profile)) || this.boundedReviewHistoryClear(task)
      ? profile
      : null;
  }
  ordinaryRouteState(profile) {
    const key = readOptionalEnvironment(this.config.environmentFile).FREELLMAPI_API_KEY;
    if (!key || !profile) return null;
    const fingerprint = ordinaryRouteFingerprint(profile.route, key);
    const cacheKey = `ordinary-free:${profile.route}:${fingerprint}`;
    return { key, cacheKey, fingerprint };
  }
  ordinaryRouteAutoProbeAllowed(profile) {
    // Новые bounded-маршруты ждут отдельного допуска, а не фоновых генераций readiness.
    return !(isBoundedDocs(profile) && this.config.boundedFreellmapiRoutes?.includes(profile.route));
  }
  ordinaryRouteReady(profile) {
    if (!this.ordinaryRouteAutoProbeAllowed(profile)) return false;
    const state = this.ordinaryRouteState(profile);
    const cached = state && this.dispatchProbes?.get(state.cacheKey);
    return Boolean(cached?.value === true && Date.now() - cached.at < 30000);
  }
  ordinaryProviders(task, providers) {
    const profile = this.ordinaryFreeCandidate(task);
    if (!profile || !this.ordinaryRouteReady(profile)) return providers;
    return providers.map((provider) =>
      provider.name === SLOT_FREELLM
        ? {
            ...provider,
            ready: true,
            tier: this.config.freellmapiModelTier,
            exactModels: [profile.route],
            catalog: [profile.route],
            pilotDevIds: null,
          }
        : provider,
    );
  }
  queueAssignmentNeedsPilot(task) {
    return queueAssignmentState(task).requiresPilot || this.config.freellmapiPilotDevIds?.includes(task.devId);
  }
  queueAssignmentAllowsProvider(task, provider) {
    if (this.nvidiaRetryPending(task) && provider !== SLOT_NVIDIA) return false;
    const { executorId } = queueAssignmentState(task);
    if (
      provider === SLOT_FREELLM &&
      executorId !== 'freellmapi' &&
      this.nvidiaAdmissionDecision(task) &&
      !this.freellmPilotTask(task) &&
      !this.ordinaryFreeCandidate(task)
    )
      return false;
    if (executorId !== 'shared' && executorId !== this.executorId(provider)) return false;
    if (provider === SLOT_NVIDIA && this.boundedReviewRequested(task)) return false;
    if (this.queueAssignmentNeedsPilot(task)) return provider === SLOT_FREELLM && this.freellmPilotTask(task);
    if (provider === SLOT_FREELLM && this.ordinaryFreePool()) {
      return this.ordinaryRouteReady(this.ordinaryFreeCandidate(task));
    }
    return true;
  }
  async requireQueueAssignmentTracker(task) {
    if (!this.tracker) throw assignmentError(503, 'Трекер очереди недоступен');
    let row;
    try {
      ({ task: row } = await this.tracker.request('GET', `tasks/${task.devId}`));
    } catch (e) {
      if (e.network?.status === 404) throw assignmentError(409, 'Постановка в трекере больше недоступна');
      throw assignmentError(503, 'Трекер очереди недоступен');
    }
    if (!row || typeof row !== 'object') throw assignmentError(503, 'Трекер очереди недоступен');
    if (
      row.id !== task.devId ||
      row.status !== 'queued' ||
      row.workerMayTake !== true ||
      row.queueGeneration !== task.queueGeneration ||
      row.project !== task.project ||
      !Object.hasOwn(this.config.projects, task.project)
    )
      throw assignmentError(409, 'Постановка в трекере больше недоступна');
    return row;
  }
  assignExecutor(queueId, request) {
    return this.serial(async () => {
      const receipt = this.store.queueAssignmentReceipt(queueId, request);
      if (receipt) return receipt;
      const task = this.store.get(queueId);
      assertQueueAssignmentTask(task, request);
      const requiresPilot = Boolean(this.queueAssignmentNeedsPilot(task));
      if (
        (request.executorId === 'main' && (requiresPilot || this.boundedReviewRequested(task))) ||
        (request.executorId === 'freellmapi' &&
          !this.ordinaryFreeCandidate(task, { executorId: 'freellmapi', requiresPilot }) &&
          (!requiresPilot ||
            this.config.freellmapiPilotContractVersion !== 2 ||
            !this.config.freellmapiPilotFiles?.[task.devId]?.expectedFile ||
            !this.freellmPilotAssessment({ ...task, blockedReason: null })))
      )
        throw assignmentError(409, 'Задача несовместима с исполнителем');
      await this.requireQueueAssignmentTracker(task);
      return this.store.assignQueueExecutor(queueId, request, requiresPilot);
    });
  }
  async nextReady(options = {}) {
    const { taskFilter: priorFilter, dispatchOnly, networkReady, legacyFreeReady } = options;
    const provider = options.provider ?? SLOT_NVIDIA;
    options = {
      ...options,
      taskFilter: (task) =>
        !(provider === SLOT_FREELLM && this.freellmPilotTask(task) && legacyFreeReady === false) &&
        !task.trackerQueueHold &&
        (!dispatchOnly ||
          (!task.blockedReason &&
            !task.cancelRequested &&
            (!task.waitNetwork || networkReady) &&
            Object.hasOwn(this.config.projects, task.project))) &&
        (!priorFilter || priorFilter(task)) &&
        this.queueAssignmentAllowsProvider(task, provider),
    };
    const pilotNvidia = this.freellmPilotActive() && options.provider === SLOT_NVIDIA;
    if (options.provider === SLOT_FREELLM && this.ordinaryFreePool()) {
      options.providersForTask = (task, providers) => this.ordinaryProviders(task, providers);
      options.assessmentForTask = (task, assessment) =>
        ordinaryProfileAssessment(this.ordinaryFreeCandidate(task), assessment);
    }
    if (this.freellmPilotActive() && options.provider) {
      const previousFilter = options.taskFilter;
      const isPilotSlot = options.provider === SLOT_FREELLM;
      options = {
        ...options,
        ...(isPilotSlot && {
          pilotAssessment: (task) =>
            this.freellmPilotTask(task) ? this.freellmPilotAssessment(task) : this.evaluateTask(task),
        }),
        taskFilter: (task) =>
          (!previousFilter || previousFilter(task)) &&
          (isPilotSlot
            ? this.freellmPilotTask(task) || Boolean(this.ordinaryFreeCandidate(task))
            : !this.freellmPilotTask(task)),
      };
    }
    const preparedTargets = new Set();
    // Защита от длинного хвоста зависимых задач: за один тик больше двухсот не откладываем.
    for (let guard = 0; guard < 200; guard++) {
      const picked = this.store.next(pilotNvidia ? { ...options, provider: undefined } : options);
      if (!picked) return null;
      const task = options.provider && !pilotNvidia ? picked.task : picked;
      let blockedReason = task?.blockedReason;
      if (!task?.blockedReason) return pilotNvidia ? { task, pair: null } : picked;
      if (this.tracker && !preparedTargets.has(task.devId)) {
        preparedTargets.add(task.devId);
        try {
          const prepare = this.tracker.prepareDependencies;
          if (typeof prepare !== 'function') throw new Error('Трекер не поддерживает подготовку зависимостей');
          await prepare.call(this.tracker, task.devId, {
            projects: Object.keys(this.config.projects),
          });
          await this.adoptTrackerQueue(await this.tracker.queued());
          if (this.syncError) return null;
          // Новые queue-id должны попасть в подписанный снимок до обычного queueClaim на старте.
          await this.publishSnapshot();
          if (this.syncError) return null;
          continue;
        } catch (e) {
          if (e.network && ![404, 409].includes(e.network.status)) {
            this.syncError = `Подготовка зависимостей: ${e.message}`;
            return null;
          }
          blockedReason = e.message;
          this.store.update(task.id, { blockedReason });
        }
      }
      this.store.update(task.id, {
        status: 'blocked',
        error: blockedReason,
        notBefore: Date.now() + this.config.blockedDeferMs,
      });
    }
    return null;
  }
  /** Порядок трекера (queued_at) — ждущим записям очереди; запоминаем момент, чтобы запуск брал свежий */
  refreshQueueOrder(queued) {
    for (const t of queued) this.store.setQueueAt(t.id, t.queuedAt ?? null);
    const current = new Map(queued.map((t) => [t.id, t]));
    for (const local of this.store.list()) {
      const row = current.get(local.devId);
      if (
        !row ||
        !['pending', 'blocked'].includes(local.status) ||
        row.project !== local.project ||
        row.queueGeneration !== local.queueGeneration
      )
        continue;
      const trackerKind = row.kind ?? null,
        trackerArea = row.area ?? null;
      if (local.trackerKind !== trackerKind || local.trackerArea !== trackerArea)
        this.store.setQueueObservation(local.id, { trackerKind, trackerArea });
    }
    // Незавершённый предшественник (связи blocks) приходит в списке очереди: отдельный запрос не нужен.
    this.store.setBlockedReasons(
      queued.map((t) => [
        t.id,
        t.workerMayTake === false
          ? 'Воркеру запрещено брать задачу'
          : !t.project || !Object.hasOwn(this.config.projects, t.project)
            ? `Проект ${t.project || '(не задан)'} недоступен воркеру`
            : this.store
                  .list()
                  .some(
                    (x) =>
                      x.devId === t.id &&
                      ['pending', 'blocked'].includes(x.status) &&
                      x.project !== t.project &&
                      x.attempts.length,
                  )
              ? 'Смена project требует явной миграции попыток'
              : (t.blockedReason ?? null),
      ]),
    );
    // Начало наблюдаемой логической готовности, а не возраст записи очереди.
    const observedAt = Date.now();
    const currentRows = new Map(queued.map((row) => [row.id, row]));
    for (const local of this.store.list()) {
      if (!['pending', 'blocked'].includes(local.status)) continue;
      const row = currentRows.get(local.devId);
      const ready = Boolean(
        row &&
        row.workerMayTake !== false &&
        row.project === local.project &&
        Object.hasOwn(this.config.projects, local.project) &&
        Number.isSafeInteger(local.queueGeneration) &&
        local.queueGeneration > 0 &&
        row.queueGeneration === local.queueGeneration &&
        !local.blockedReason &&
        !local.trackerQueueHold &&
        !local.cancelRequested &&
        !local.waitNetwork &&
        (local.notBefore ?? 0) <= observedAt,
      );
      const readyAt = ready
        ? local.readyGeneration === local.queueGeneration && Number.isSafeInteger(local.readyAt)
          ? local.readyAt
          : observedAt
        : null;
      if (local.readyAt !== readyAt || local.readyGeneration !== local.queueGeneration)
        this.store.setQueueObservation(local.id, { readyAt, readyGeneration: local.queueGeneration });
    }
    this.queueOrderAt = observedAt;
  }
  /**
   * Доступность сети: короткий запрос к адресу проверки (пустой networkProbeUrl — адрес трекера).
   * Сеть на стенде пропадает и возвращается: по сетевому сбою задача ждёт её возврата, попытки не сгорая.
   * Проверять нечем (нет трекера и networkProbeUrl) — сеть считается доступной, ожидание не включается.
   */
  async networkUp() {
    const now = Date.now();
    if (now - this.networkCheckedAt < 20000) return this.networkAvailable;
    const url = this.config.networkProbeUrl || this.tracker?.url || '';
    this.networkAvailable = await probeNetwork(url, { timeoutMs: this.config.networkProbeTimeoutMs });
    this.networkCheckedAt = now;
    return this.networkAvailable;
  }
  /**
   * Готовность провайдера: NVIDIA — ключ в окружении или в OpenCode; FreeLLMAPI — своя проверка
   * (второй слот). Без аргумента — NVIDIA, как раньше.
   */
  async providerReady(name = SLOT_NVIDIA) {
    if (this.config?.ordinaryTaskService?.observeOnly) return false;
    if (name === SLOT_FREELLM) {
      if (!this.config.freellmapiEnabled) return false;
      return this.freellmapiReady();
    }
    if (Date.now() - (this.providerCheckedAt ?? 0) < 30000) return this.providerAvailable;
    this.providerCheckedAt = Date.now();
    try {
      const extra = this.environment();
      if (extra.NVIDIA_API_KEY) return (this.providerAvailable = true);
      const { stdout } = await runScoped(this.config.opencode, ['auth', 'list', '--standalone', '--format', 'json'], {
        cwd: this.config.agentHome,
        timeout: 20000,
        env: isolateProviderEnvironment(
          {
            ...process.env,
            HOME: this.config.agentHome,
            XDG_CONFIG_HOME: path.join(this.config.agentHome, '.config'),
            XDG_DATA_HOME: path.join(this.config.agentHome, '.local/share'),
          },
          this.config,
          SLOT_NVIDIA,
        ),
      });
      const entries = JSON.parse(stdout);
      this.providerAvailable = entries.some(
        (e) => e.id === provider && e.connections?.some((c) => c.type === 'credential'),
      );
    } catch {
      this.providerAvailable = false;
    }
    return this.providerAvailable;
  }
  /** Готовность провайдера FreeLLMAPI: ключ + каталог + контрольный запрос. Кэшируется 30 с. */
  async freellmapiReady() {
    if (!this.config.freellmapiEnabled) return false;

    // Пауза после неудачного контрольного запроса: не тратить бюджет повторными пробами.
    if (this.freellm.cooldownUntil && Date.now() < this.freellm.cooldownUntil) return false;
    if (
      Date.now() - (this.freellm.checkedAt ?? 0) <
      (this.freellmPilotActive() ? this.config.freellmapiCheckMs : 30000)
    )
      return !this.freellm.failed && Boolean(this.freellm.model);
    this.freellm.checkedAt = Date.now();
    try {
      const env = this.environment();
      const key = resolveFreellmapiKey(this.config, env);
      if (!key) {
        this.freellm = {
          ...this.freellm,
          checkedAt: Date.now(),
          failed: true,
          error: 'Нет ключа FreeLLMAPI (FREELLMAPI_API_KEY)',
        };
        return false;
      }
      const catalog = await freellmFetchCatalog({
        signal: this.shutdownController?.signal,
        url: this.config.freellmapiUrl,
        key,
        timeoutMs: this.config.freellmapiCatalogTimeoutMs,
      });
      const exact = this.freellmPilotActive() ? this.config.freellmapiModelAllowlist : null;
      const ordered = exact ? exact.filter((id) => catalog.includes(id)) : freellmCandidates(catalog).ordered;
      if (!ordered.length) {
        this.freellm = {
          ...this.freellm,
          checkedAt: Date.now(),
          failed: true,
          error: 'В каталоге FreeLLMAPI нет подходящих моделей',
          catalogCount: catalog.length,
          ...(exact && { candidates: [], model: null }),
        };
        return false;
      }
      const model = freellmProviderModel(ordered[0]);
      const control = await freellmControlRequest({
        signal: this.shutdownController?.signal,
        url: this.config.freellmapiUrl,
        key,
        model,
        timeoutMs: this.config.freellmapiControlTimeoutMs,
      });
      if (!control.ok) {
        this.freellm = {
          ...this.freellm,
          checkedAt: Date.now(),
          failed: true,
          error: control.detail,
          catalogCount: catalog.length,
          ...(exact && { candidates: ordered, model: null }),
          // Контрольный запрос потратил бюджет: следующая проба не раньше паузы.
          cooldownUntil:
            Date.now() +
            Math.max(
              freellmapiCooldownMs,
              this.config.freellmapiCooldownMs ?? 0,
              retryAfter(control.headers?.get('retry-after')) ?? 0,
            ),
        };
        return false;
      }
      this.freellm = {
        ...this.freellm,
        checkedAt: Date.now(),
        checking: false,
        failed: false,
        catalogCount: catalog.length,
        candidates: exact ? ordered : [...catalog],
        model,
        error: null,
        cooldownUntil: null,
      };
      return true;
    } catch (e) {
      this.freellm = {
        ...this.freellm,
        checkedAt: Date.now(),
        failed: true,
        error: e.message || 'FreeLLMAPI недоступен',
      };
      return false;
    }
  }
  /** Готовность Ollama: ключ + каталог + модель. Пробует не чаще раза в 30 с, уважает cooldown. */
  async ollamaReady() {
    if (!this.config.ollamaEnabled) return false;
    if (Date.now() - (this.ollama.checkedAt ?? 0) < 30000) return !this.ollama.failed && Boolean(this.ollama.model);
    if (this.ollama.cooldownUntil && Date.now() < this.ollama.cooldownUntil) return false;
    this.ollama.checkedAt = Date.now();
    try {
      const env = this.environment();
      const key = resolveOllamaKey(this.config, env);
      const catalog = await ollamaFetchCatalog({
        signal: this.shutdownController?.signal,
        url: this.config.ollamaUrl,
        key,
        timeoutMs: this.config.modelCatalogTimeoutMs,
      });
      const ordered = ollamaCandidates(catalog).ordered;
      if (!ordered.length) {
        this.ollama = {
          ...this.ollama,
          checkedAt: Date.now(),
          failed: true,
          error: 'В каталоге Ollama нет подходящих моделей',
          catalogCount: catalog.length,
        };
        return false;
      }
      const model = ollamaProviderModel(ordered[0]);
      const control = await ollamaControlRequest({
        signal: this.shutdownController?.signal,
        url: this.config.ollamaUrl,
        key,
        model,
        timeoutMs: this.config.modelControlTimeoutMs,
      });
      if (!control.ok) {
        this.ollama = {
          ...this.ollama,
          checkedAt: Date.now(),
          failed: true,
          error: control.detail,
          catalogCount: catalog.length,
          cooldownUntil: Date.now() + (this.config.freellmapiCooldownMs ?? 60000),
        };
        return false;
      }
      this.ollama = {
        ...this.ollama,
        checkedAt: Date.now(),
        checking: false,
        failed: false,
        catalogCount: catalog.length,
        candidates: [...catalog],
        model,
        error: null,
        cooldownUntil: null,
      };
      return true;
    } catch (e) {
      this.ollama = {
        ...this.ollama,
        checkedAt: Date.now(),
        failed: true,
        error: e.message || 'Ollama недоступен',
      };
      return false;
    }
  }
  /**
   * Модель NVIDIA по актуальному каталогу провайдера: настроенная модель сохраняется, отсутствующая
   * в каталоге заменяется доступной (auto) или требует решения владельца (manual). Каталог недоступен —
   * настройка не трогается.
   */
  modelReadiness() {
    const selection = this.model.selection;
    const confirmed = this.config.modelTier
      ? Boolean(
          selection?.fullModel &&
          Object.values(this.model.delegation ?? {})
            .flat()
            .some(
              (candidate) =>
                candidate?.ok === true &&
                candidate.fullModel === selection.fullModel &&
                candidate.provider === selection.provider,
            ),
        )
      : this.model.confirmedModel === this.config.model;
    return confirmed
      ? {
          ok: true,
          model: selection?.fullModel ?? this.config.model,
          checking: Boolean(this.model.checking),
          progress: this.model.progress,
        }
      : {
          ok: false,
          checking: Boolean(this.model.checking),
          error: this.model.error ?? 'Ожидание подтверждения доступности модели',
        };
  }
  async ensureModel({ force = false, background = false } = {}) {
    if (this.stopping) return this.modelReadiness();
    if (this._modelCheckPromise) return background ? this.modelReadiness() : this._modelCheckPromise;
    const now = Date.now();
    const wait = this.model.failed ? 60000 : this.config.modelCheckMs;
    if (!force && this.model.checkedAt && now - this.model.checkedAt < wait) return this.modelReadiness();
    this.model = { ...this.model, checking: true, progress: { phase: 'catalog', percent: 0 } };
    const pending = Promise.resolve()
      .then(() => this.refreshModel({ now, deadlineAt: now + this.config.modelCheckDeadlineMs }))
      .then((result) => {
        if (result.ok && !this.config.modelTier && !this.stopping) this.model.confirmedModel = result.model;
        return result;
      })
      .catch((e) => {
        this.model = { ...this.model, error: e.message, failed: !this.modelReadiness().ok, checkedAt: Date.now() };
        return this.modelReadiness();
      })
      .finally(() => {
        this.model.checking = false;
        this._modelCheckPromise = null;
      });
    this._modelCheckPromise = pending;
    return background ? this.modelReadiness() : pending;
  }
  async refreshModel({ now, deadlineAt }) {
    const budget = (limit) => {
      if (this.stopping) throw new Error('Воркер останавливается');
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) throw new Error('Истёк общий срок проверки моделей');
      return Math.max(1, Math.min(limit, remaining));
    };
    const fresh = () => budget(Infinity);
    const env = this.environment();
    const nvidiaKey = await readProviderKey({
      opencode: this.config.opencode,
      home: this.config.agentHome,
      env: isolateProviderEnvironment({ ...env }, this.config, SLOT_NVIDIA),
      timeoutMs: budget(20000),
    });
    const freellmKey =
      this.config.freellmapiEnabled && !this.freellmPilotActive() ? resolveFreellmapiKey(this.config, env) : null;
    fresh();
    this.model = {
      ...this.model,
      checkedAt: now,
      checking: true,
      failed: false,
      waiting: false,
      progress: { phase: 'catalog', percent: 0 },
      error: null,
    };
    let nvidiaCatalog;
    let freellmCatalog;
    try {
      nvidiaCatalog = await fetchCatalog({
        signal: this.shutdownController?.signal,
        url: this.config.modelCatalogUrl,
        key: nvidiaKey,
        timeoutMs: budget(this.config.modelCatalogTimeoutMs),
      });
    } catch (e) {
      // Каталог NVIDIA недоступен: работающую настройку не меняем, ошибку показываем в состоянии.
      const error = e.message || failureText(e.network ?? { operation: 'catalog', cause: { message: 'неизвестно' } });
      this.model = { ...this.model, checkedAt: now, checking: false, failed: true, catalogCount: 0, error };
      if (this.config.modelTier) {
        this.model.waiting = true;
        if (this.modelReadiness().ok) {
          this.model.waiting = false;
          return { ...this.modelReadiness(), warning: error };
        }
        this.model.selection = null;
        this.model.delegation = null;
        // Фолбэк NVIDIA → FreeLLMAPI: каталог NVIDIA недоступен — пробуем второго провайдера.
        if (this.config.freellmapiEnabled && freellmKey && freellmCatalog) {
          const fallback = await this.tryFallback({
            fromProvider: PROVIDER_NVIDIA,
            modelTier: this.config.modelTier,
            nvidiaKey: null,
            nvidiaCatalog: null,
            freellmKey,
            freellmCatalog,
            now,
            deadlineAt,
          });
          if (fallback) return fallback;
        }
        return { ok: false, error };
      }
      if (this.config.model) return { ok: true, model: this.config.model, warning: error, unavailable: true };
      // Фолбэк NVIDIA → FreeLLMAPI: каталог NVIDIA недоступен, нет своей модели — пробуем второго провайдера.
      if (this.config.freellmapiEnabled && freellmKey) {
        try {
          freellmCatalog = await freellmFetchCatalog({
            signal: this.shutdownController?.signal,
            url: this.config.freellmapiUrl,
            key: freellmKey,
            timeoutMs: budget(this.config.freellmapiCatalogTimeoutMs),
          });
        } catch {
          freellmCatalog = null;
        }
        const fallback = await this.tryFallback({
          fromProvider: PROVIDER_NVIDIA,
          modelTier: null,
          nvidiaKey: null,
          nvidiaCatalog: null,
          freellmKey,
          freellmCatalog,
          now,
          deadlineAt,
        });
        if (fallback) return fallback;
      }
      return { ok: false, error: `${error}. Укажите model в config.json — выбрать модель без каталога нельзя.` };
    }
    fresh();
    if (this.config.freellmapiEnabled && freellmKey) {
      try {
        freellmCatalog = await freellmFetchCatalog({
          signal: this.shutdownController?.signal,
          url: this.config.freellmapiUrl,
          key: freellmKey,
          timeoutMs: budget(this.config.freellmapiCatalogTimeoutMs),
        });
      } catch (e) {
        freellmCatalog = null;
        this.freellm = {
          ...this.freellm,
          checkedAt: now,
          failed: true,
          error: e.message || 'Каталог FreeLLMAPI недоступен',
        };
      }
    }
    fresh();
    if (this.config.modelTier) {
      // Контрольные запросы candidates: ключ, URL и таймаут específicas провайдера.
      const checks = new Map();
      const checkFor = ({ providerName, model, key, controlTimeoutMs, chatUrl }) => {
        const ck = `${providerName}:${model}`;
        if (!checks.has(ck)) {
          const started = Date.now();
          checks.set(
            ck,
            (async () => {
              const result = await (providerName === PROVIDER_FREELLM
                ? freellmControlRequest({
                    signal: this.shutdownController?.signal,
                    url: chatUrl,
                    key,
                    model,
                    timeoutMs: budget(controlTimeoutMs),
                  })
                : controlRequest({
                    signal: this.shutdownController?.signal,
                    url: chatUrl,
                    key,
                    model,
                    timeoutMs: budget(controlTimeoutMs),
                  }));
              return { ...result, durationMs: result.durationMs ?? Date.now() - started };
            })(),
          );
        }
        return checks.get(ck);
      };

      // Кандидаты от обоих провайдеров: NVIDIA — все тиры S/A/B/C; FreeLLMAPI — только свой тир слота A/B/C.
      const providers = [
        {
          name: PROVIDER_NVIDIA,
          catalog: nvidiaCatalog,
          key: nvidiaKey,
          ready: Boolean(nvidiaKey),
          tier: null,
          chatUrl: this.config.modelChatUrl,
          controlTimeoutMs: this.config.modelControlTimeoutMs,
        },
      ];
      if (this.config.freellmapiEnabled && freellmCatalog) {
        providers.push({
          name: PROVIDER_FREELLM,
          catalog: freellmCatalog,
          key: freellmKey,
          ready: Boolean(freellmKey),
          tier: this.config.freellmapiModelTier,
          chatUrl: this.config.freellmapiUrl,
          controlTimeoutMs: this.config.freellmapiControlTimeoutMs,
        });
      }

      const tierCandidates = tierCandidatesMulti({
        requested: this.config.modelTier,
        providers: providers.map((p) => ({
          name: p.name,
          catalog: p.catalog,
          tier: p.tier,
        })),
      });
      const delegation = {};
      const failures = [];
      let checked = 0;
      const total = tierCandidates.length;
      const publish = (finished = false) => {
        fresh();
        const quotaState = this.freellmapiQuotaState();
        const quotaOk = quotaState.enabled && quotaState.remaining !== null ? quotaState.remaining > 0 : true;
        const best = pickBest(
          Object.values(delegation)
            .flat()
            .filter((candidate) => candidate.ok)
            .map((candidate) => ({
              ...candidate,
              quotaOk: candidate.provider === PROVIDER_FREELLM ? quotaOk : true,
            })),
        );
        const selection = best
          ? {
              ...best,
              detail: `Тир ${best.tier}: ${best.fullModel} (${best.provider}, ${best.durationMs ?? 0} мс)`,
              failures,
              checked: delegation,
            }
          : {
              id: null,
              tier: this.config.modelTier,
              detail: 'Нет доступных моделей для тира',
              failures,
              checked: delegation,
            };
        if (best) {
          const previous = this.config.model;
          ensureOpencodeModel(this.config, best.fullModel);
          if (previous !== best.fullModel) saveModelChoice(this.config, { model: best.fullModel, source: 'auto' });
          this.model.replaced =
            previous !== best.fullModel
              ? { from: previous, to: best.fullModel, at: Date.now(), reason: selection.detail }
              : this.model.replaced;
        }
        this.model = {
          ...this.model,
          checkedAt: now,
          checking: !finished,
          failed: !best,
          waiting: !best,
          catalogCount: nvidiaCatalog.length + (freellmCatalog?.length ?? 0),
          candidates: best ? [best.fullModel] : [],
          selection,
          delegation,
          progress: {
            phase: finished ? 'done' : 'tiers',
            checked,
            total,
            percent: finished ? 100 : Math.round((checked / total) * 100),
          },
          error: best ? null : `${selection.detail}. ${failures.filter((f) => !f.includes(': ok')).join('; ')}`,
        };
        return best ? { ok: true, model: best.fullModel } : { ok: false, error: this.model.error };
      };
      for (let i = 0; i < total; i++) {
        fresh();
        const cand = tierCandidates[i];
        const prov = providers.find((p) => p.name === cand.provider);
        this.model.progress = {
          phase: 'tiers',
          tier: this.config.modelTier,
          checked,
          total,
          percent: Math.round((i / total) * 100),
        };
        const result = await checkFor({
          providerName: prov.name,
          model: cand.id,
          key: prov.key,
          controlTimeoutMs: prov.controlTimeoutMs,
          chatUrl: prov.chatUrl,
        });
        fresh();
        checked++;
        const entry = {
          id: cand.id,
          tier: cand.tier,
          ok: Boolean(result.ok),
          detail: result.detail || '',
          durationMs: result.durationMs ?? 0,
        };
        if (entry.ok) failures.push(`${cand.id}: ok`);
        else failures.push(`${cand.id}: ${entry.detail}`);
        delegation[cand.tier] = delegation[cand.tier] || [];
        delegation[cand.tier].push({ ...entry, provider: prov.name, fullModel: cand.fullModel });
        if (entry.ok) publish();
        else if (this.model.selection?.fullModel === cand.fullModel) {
          // Новая неудачная проба отменяет прежнее подтверждение; известную недоступную модель не запускаем.
          this.model = { ...this.model, selection: null, delegation, waiting: true, failed: true, error: entry.detail };
          if (
            Object.values(delegation)
              .flat()
              .some((candidate) => candidate.ok)
          )
            publish();
        }
      }

      return publish(true);
    }
    fresh();
    const decision = resolveModel({
      catalog: nvidiaCatalog,
      model: this.config.model,
      source: this.config.modelSource,
    });
    if (decision.action === 'keep') {
      this.model = {
        ...this.model,
        checkedAt: now,
        checking: false,
        failed: false,
        catalogCount: nvidiaCatalog.length,
        candidates: decision.candidates,
        error: null,
        progress: { phase: 'done', percent: 100 },
      };
      ensureOpencodeModel(this.config, this.config.model);
      return { ok: true, model: this.config.model, changed: false };
    }
    if (decision.action === 'require') {
      const list = decision.candidates.slice(0, 5).join(', ');
      const error = `${decision.reason}. Доступные модели: ${list || 'нет'}. Укажите model в config.json.`;
      // Фолбэк NVIDIA → FreeLLMAPI: настроенная модель отсутствует в каталоге NVIDIA — пробуем второго провайдера.
      if (this.config.freellmapiEnabled && freellmKey && freellmCatalog) {
        const fallback = await this.tryFallback({
          fromProvider: PROVIDER_NVIDIA,
          modelTier: null,
          nvidiaKey,
          nvidiaCatalog,
          freellmKey,
          freellmCatalog,
          now,
          deadlineAt,
        });
        if (fallback) return fallback;
      }
      this.model = {
        ...this.model,
        checkedAt: now,
        checking: false,
        failed: true,
        catalogCount: nvidiaCatalog.length,
        candidates: decision.candidates,
        error,
        progress: { phase: 'done', percent: 100 },
      };
      return { ok: false, error };
    }
    // Модель выбирается или заменяется: сначала контрольный запрос, молчаливая замена не годится.
    const failures = [];
    let chosen = '';
    for (const id of decision.candidates.slice(0, 3)) {
      const control = await controlRequest({
        signal: this.shutdownController?.signal,
        url: this.config.modelChatUrl,
        key: nvidiaKey,
        model: id,
        timeoutMs: budget(this.config.modelControlTimeoutMs),
      });
      fresh();
      if (control.ok) {
        chosen = id;
        break;
      }
      failures.push(`${id}: ${control.detail}`);
    }
    if (!chosen) {
      // Фолбэк NVIDIA → FreeLLMAPI: все модели NVIDIA не прошли контрольный запрос — пробуем второго провайдера.
      if (this.config.freellmapiEnabled && freellmKey && freellmCatalog) {
        const fallback = await this.tryFallback({
          fromProvider: PROVIDER_NVIDIA,
          modelTier: null,
          nvidiaKey,
          nvidiaCatalog,
          freellmKey,
          freellmCatalog,
          now,
          deadlineAt,
        });
        if (fallback) return fallback;
      }
      const error = `Ни одна доступная модель не ответила. ${failures.join('; ')}`;
      this.model = {
        ...this.model,
        checkedAt: now,
        checking: false,
        failed: true,
        catalogCount: nvidiaCatalog.length,
        candidates: decision.candidates,
        error,
        progress: { phase: 'done', percent: 100 },
      };
      return { ok: false, error };
    }
    const previous = this.config.model;
    const model = nvidiaProviderModel(chosen);
    saveModelChoice(this.config, { model, source: this.config.modelSource });
    ensureOpencodeModel(this.config, model);
    this.model = {
      ...this.model,
      checkedAt: now,
      checking: false,
      failed: false,
      catalogCount: nvidiaCatalog.length,
      candidates: decision.candidates,
      error: null,
      progress: { phase: 'done', percent: 100 },
      replaced: previous ? { from: previous, to: model, at: now, reason: decision.reason } : null,
    };
    console.log(`Модель worker: ${previous ? `${previous} → ` : ''}${model} (${decision.reason})`);
    return { ok: true, model, changed: true };
  }
  /**
   * Записать выбор модели после автосмены провайдера: сохранить в config (source: 'auto'),
   * зафиксировать replaced и сообщить в консоль. Молчаливая смена без kontrol'nogo zaprosa
   * недопустима — вызывается только после успешного controlRequest кандидата.
   */
  applyModelChoice(model, provider, fromProvider, now, reason) {
    if (this.stopping) throw new Error('Воркер останавливается');
    const previous = this.config.model;
    saveModelChoice(this.config, { model, source: 'auto' });
    ensureOpencodeModel(this.config, model);
    this.model.replaced = {
      from: previous,
      to: model,
      at: now,
      reason: `Автосмены провайдера ${fromProvider} → ${provider}: ${reason}`,
    };
    console.log(
      `Модель worker: ${previous} → ${model} (автосмены провайдера ${fromProvider} → ${provider}: ${reason})`,
    );
    return { ok: true, model, changed: true, provider, replaced: this.model.replaced };
  }
  /**
   * Автосмены провайдера с fallback: если основной провайдер недоступен (нет ключа,
   * каталог недоступен, все его модели не прошли контрольный запрос), пробует второго
   * провайдера с kontrol'nym zaprosom. Возвращает результат выбора или null.
   */
  async tryFallback({
    fromProvider,
    modelTier,
    nvidiaKey,
    nvidiaCatalog,
    freellmKey,
    freellmCatalog,
    now,
    deadlineAt = Infinity,
  }) {
    const budget = (limit) => {
      if (this.stopping || Date.now() >= deadlineAt) throw new Error('Проверка моделей остановлена или истёк её срок');
      return Math.max(1, Math.min(limit, deadlineAt - Date.now()));
    };
    const toProvider = fromProvider === PROVIDER_NVIDIA ? PROVIDER_FREELLM : PROVIDER_NVIDIA;
    if (this.freellmPilotActive()) return null;
    if (toProvider === PROVIDER_FREELLM) {
      if (!this.config.freellmapiEnabled || !freellmKey || !freellmCatalog) return null;
      let flCandidates;
      if (modelTier) {
        flCandidates = tierCandidatesMulti({
          requested: modelTier,
          providers: [
            {
              name: PROVIDER_FREELLM,
              catalog: freellmCatalog,
              tier: this.config.freellmapiModelTier,
              enabled: true,
              ready: true,
              key: freellmKey,
            },
          ],
        });
      } else {
        flCandidates = freellmCandidates(freellmCatalog).ordered.map((id) => ({
          id,
          provider: PROVIDER_FREELLM,
          fullModel: freellmProviderModel(id),
        }));
      }
      if (!flCandidates.length) return null;
      const cand = flCandidates[0];
      const model = cand.fullModel;
      const control = await freellmControlRequest({
        signal: this.shutdownController?.signal,
        url: this.config.freellmapiUrl,
        key: freellmKey,
        model,
        timeoutMs: budget(this.config.freellmapiControlTimeoutMs),
      });
      budget(Infinity);
      if (!control.ok) return null;
      return this.applyModelChoice(model, toProvider, fromProvider, now, 'контрольный запрос пройден');
    }
    // toProvider === PROVIDER_NVIDIA
    if (!nvidiaKey || !nvidiaCatalog) return null;
    const decision = resolveModel({ catalog: nvidiaCatalog, model: this.config.model, source: 'auto' });
    if (decision.action !== 'replace' && decision.action !== 'select') return null;
    const failures = [];
    let chosen = '';
    for (const id of decision.candidates.slice(0, 3)) {
      const control = await controlRequest({
        signal: this.shutdownController?.signal,
        url: this.config.modelChatUrl,
        key: nvidiaKey,
        model: id,
        timeoutMs: budget(this.config.modelControlTimeoutMs),
      });
      budget(Infinity);
      if (control.ok) {
        chosen = id;
        break;
      }
      failures.push(`${id}: ${control.detail}`);
    }
    if (!chosen) return null;
    const model = nvidiaProviderModel(chosen);
    return this.applyModelChoice(model, toProvider, fromProvider, now, 'контрольный запрос пройден');
  }
  /**
   * Планировщик заданий: worker ставит в него задание обновления Open Code CLI.
   * Подключается при создании HTTP API — там же, где планировщик уже создан.
   */
  attachScheduler(scheduler) {
    this.scheduler = scheduler ?? null;
    return this.scheduler;
  }

  /** Состояние проверки версии Open Code CLI — для /status и снимка воркера. */
  opencodeUpdateState() {
    const state = this.opencodeUpdate;
    return {
      enabled: state.enabled,
      targetVersion: state.targetVersion,
      intervalMs: state.intervalMs,
      checkedAt: state.checkedAt,
      installedVersion: state.installedVersion,
      status: state.status,
      error: state.error,
      noteError: state.noteError,
      jobId: state.jobId,
      checking: state.checking,
      pending: this.scheduler ? this.scheduler.opencodeUpdates(OPENCODE_UPDATE_STATUSES.queued).length : 0,
    };
  }
  /**
   * Состояние проверки обновления самого воркера — для /status и снимка.
   * Показывает отставание закреплённой ревизии от origin/main; применение — задание
   * в ocw-updater через сокет: автоматически при autoApply, иначе командой selfUpdateHint.
   */
  workerUpdateState() {
    const state = this.workerUpdate;
    return {
      enabled: state.enabled,
      checking: Boolean(state.checking),
      autoApply: state.autoApply,
      targetVersion: state.targetVersion,
      checkedAt: state.checkedAt,
      current: state.current,
      currentRevision: state.currentRevision,
      latestRevision: state.latestRevision,
      available: state.available,
      message: state.message,
      error: state.error,
      lastJobId: state.lastJobId,
      lastJobAt: state.lastJobAt,
      lastJobStatus: state.lastJobStatus,
      selfUpdateHint: `ocw admin self-update --revision <SHA> --socket ${updaterSocket} --json`,
    };
  }
  /**
   * Проверка обновления самого воркера: сверка закреплённой ревизии (REVISION рядом с кодом)
   * с HEAD origin/main доверенного репозитория (git ls-remote); если ревизии недоступны
   * (нет сети или файла REVISION) — откат на сравнение семвера с legacy-целью
   * workerUpdate.targetVersion. При autoApply доступное обновление подаётся заданием
   * в ocw-updater (сокет, без sudo) и не ждёт завершения: updater сам проверит SHA
   * по свежему origin/main, сделает бэкап и перезапустит только API. Ошибка не роняет
   * воркер — попадает в состояние (error), доступность обновления — false.
   */
  async checkWorkerUpdate() {
    const state = this.workerUpdate;
    if (this.stopping) return { skipped: 'stopping' };
    if (!state.enabled) return { skipped: 'disabled' };
    if (state.checking) return { skipped: 'checking' };
    const now = Date.now();
    this.workerUpdate.checking = true;
    try {
      const current = workerVersion();
      if (!current) throw new Error('Не удалось прочитать версию воркера');
      const currentRevision = readRevisionFile();
      let latestRevision = null;
      let lsRemoteError = null;
      if (state.repo !== null && state.repo !== undefined) {
        try {
          const listed = await run('git', ['ls-remote', state.repo, 'refs/heads/main'], { timeout: 20000 });
          const match = String(listed.stdout).match(/^([0-9a-f]{40})\s+refs\/heads\/main$/m);
          if (match) latestRevision = match[1];
          else lsRemoteError = 'ls-remote: в ответе нет refs/heads/main';
        } catch (e) {
          lsRemoteError = `ls-remote: ${e.message}`;
        }
      }
      let available = false;
      if (currentRevision && latestRevision) {
        available = latestRevision !== currentRevision;
      } else {
        const target = state.targetVersion ?? null;
        const latest = target ? String(target).trim() : null;
        available = latest ? compareVersions(latest, current) > 0 : false;
      }
      const message = available
        ? currentRevision && latestRevision
          ? `Доступно обновление: origin/main ${latestRevision.slice(0, 12)} (установлена ${currentRevision.slice(0, 12)})${
              state.autoApply
                ? ''
                : `; задание: ocw admin self-update --revision ${latestRevision} --socket ${updaterSocket}`
            }`
          : `Доступно обновление до ${state.targetVersion}`
        : null;
      this.workerUpdate = {
        ...state,
        checkedAt: now,
        current,
        currentRevision,
        latestRevision,
        available,
        message,
        error: lsRemoteError,
      };
      if (!this.stopping && available && state.autoApply && latestRevision)
        await this.submitWorkerUpdate(latestRevision);
      return { ok: true, available, current, currentRevision, latestRevision };
    } catch (e) {
      this.workerUpdate = {
        ...this.workerUpdate,
        checkedAt: now,
        available: false,
        message: null,
        error: e.message,
      };
      return { ok: false, error: e.message };
    } finally {
      this.workerUpdate.checking = false;
    }
  }
  /**
   * Подать задание на обновление в привилегированную службу ocw-updater через сокет:
   * без sudo и без ключа API; служба принимает только ревизию и таймаут, проверяет SHA
   * по свежему origin/main, делает бэкап и откат. Результат не ждём: во время обновления
   * перезапускается этот же API, статус задания остаётся доступным через updater.
   */
  async submitWorkerUpdate(revision) {
    if (this.stopping) return { skipped: 'stopping' };
    const state = this.workerUpdate;
    try {
      const job = await updaterRequest('/jobs', {
        signal: this.shutdownController?.signal,
        method: 'POST',
        body: { revision, timeout: 120 },
      });
      this.workerUpdate = {
        ...state,
        lastJobId: job.jobId ?? null,
        lastJobAt: Date.now(),
        lastJobStatus: job.status ?? 'accepted',
        message: `Задание на обновление ${revision.slice(0, 12)} принято (${job.jobId})`,
      };
      return { ok: true, jobId: job.jobId ?? null };
    } catch (e) {
      this.workerUpdate = {
        ...state,
        lastJobStatus: e.statusCode === 409 ? 'busy' : 'rejected',
        error: e.statusCode === 409 ? null : `Задание на обновление не принято: ${e.message}`,
      };
      return { ok: false, error: e.message };
    }
  }
  /** Каталог журнала и снимка обновления CLI: отдельный от каталогов попыток очереди. */
  opencodeUpdateDir() {
    const dir = path.join(this.config.stateDir, 'opencode-update');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  /**
   * Запись в журнал и снимок обновления CLI: что увидели, что поставили в очередь,
   * что требует анализа. Журнал и снимок — наблюдение: их отсутствие не мешает работе.
   */
  recordOpencodeUpdate(entry) {
    const dir = this.opencodeUpdateDir();
    const at = Date.now();
    appendJournal(dir, { stage: 'worker', event: 'opencode-update', at, ...entry });
    const file = path.join(dir, 'state.json');
    let history = [];
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      history = Array.isArray(raw?.history) ? raw.history : [];
    } catch {
      history = [];
    }
    const snapshot = {
      ...this.opencodeUpdateState(),
      updatedAt: at,
      history: [...history, { at, ...entry }].slice(-50),
    };
    try {
      fs.writeFileSync(file, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    } catch {
      /* Снимок — наблюдение: его отсутствие не меняет исход проверки. */
    }
    return file;
  }
  /** Версия установленного Open Code CLI: запуск `--version` и разбор семвера. */
  async installedOpencodeVersion() {
    const home = this.config.agentHome;
    const env = home
      ? {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, '.config'),
          XDG_DATA_HOME: path.join(home, '.local/share'),
        }
      : undefined;
    // Версия CLI поднимает фоновый сервис opencode — во временном scope, не в cgroup API (dev #751).
    return commandVersion(this.config.opencode, { cwd: home, env, timeout: 20000, scoped: true });
  }
  /** Заметка в dev-задачу обновления CLI: туда уходит отчёт об анализе. */
  async noteOpencodeUpdate(text) {
    if (!this.tracker) return false;
    try {
      await this.tracker.note(OPENCODE_UPDATE_DEV_TASK, text);
      this.opencodeUpdate = { ...this.opencodeUpdate, noteError: null };
      return true;
    } catch (e) {
      this.opencodeUpdate = { ...this.opencodeUpdate, noteError: e.message };
      this.recordOpencodeUpdate({
        status: 'error',
        detail: `Заметка в dev-задачу #${OPENCODE_UPDATE_DEV_TASK} не доставлена: ${e.message}`,
      });
      return false;
    }
  }
  /**
   * Задание обновления Open Code CLI в планировщике. Worker от имени ocworker не может
   * поставить пакет в /opt/ocw-tools (нужен root) — поэтому задание ждёт владельца установки.
   * Дубль не создаётся: то же задание уже в очереди — возвращаем его.
   */
  async queueOpencodeUpdate({ targetVersion, installedVersion = null, reason = 'auto', requestedBy = 'worker' }) {
    if (!this.scheduler) {
      this.recordOpencodeUpdate({
        status: 'error',
        detail: `Обновление Open Code CLI до ${targetVersion} не поставлено: планировщик не настроен`,
        targetVersion,
        installedVersion,
      });
      return null;
    }
    const existing = this.scheduler.findOpencodeUpdate(targetVersion);
    if (existing) return existing;
    const job = this.scheduler.addOpencodeUpdate({ targetVersion, installedVersion, reason, requestedBy });
    this.recordOpencodeUpdate({
      status: 'info',
      detail: `Задание обновления Open Code CLI в очереди: ${job.ownerCommand}`,
      jobId: job.id,
      targetVersion: job.targetVersion,
      installedVersion,
      requiresRoot: true,
    });
    await this.noteOpencodeUpdate(
      `Open Code CLI: установлена ${installedVersion ?? 'версия неизвестна'}, цель ${job.targetVersion}. ` +
        `Задание обновления в очереди владельцу (${job.id}): ${job.ownerCommand}. Worker сам npm не запускает — нужен root. ` +
        `После установки нужен анализ совместимости OCW и инфраструктуры: ${(job.analysis?.steps ?? []).join(' ')} ` +
        `Отчёт — здесь, в #${OPENCODE_UPDATE_DEV_TASK}.`,
    );
    return job;
  }
  /**
   * Задание обновления применено: версия изменилась — помечаем задание выполненным
   * и просим в dev-задаче анализ совместимости (шаги задания).
   */
  async reconcileOpencodeUpdates(installedVersion) {
    if (!this.scheduler || !installedVersion) return [];
    const applied = [];
    for (const job of this.scheduler.opencodeUpdates(OPENCODE_UPDATE_STATUSES.queued)) {
      const target = String(job.targetVersion ?? '').trim();
      const satisfied =
        target && target !== LATEST_VERSION
          ? compareVersions(installedVersion, target) >= 0
          : !job.installedVersion || installedVersion !== job.installedVersion;
      if (!satisfied) continue;
      this.scheduler.markOpencodeUpdateApplied(job.id, { version: installedVersion });
      applied.push(job);
      this.recordOpencodeUpdate({
        status: 'info',
        detail: `Open Code CLI обновлён до ${installedVersion} — задание ${job.id} применено, требуется анализ совместимости`,
        jobId: job.id,
        targetVersion: job.targetVersion,
        installedVersion,
      });
      await this.noteOpencodeUpdate(
        `Open Code CLI обновлён до ${installedVersion} (задание ${job.id}). Нужен анализ агента: ` +
          `${(job.analysis?.steps ?? []).join(' ')} Отчёт — здесь, в #${OPENCODE_UPDATE_DEV_TASK}.`,
      );
    }
    return applied;
  }
  /**
   * Проверка версии Open Code CLI: не чаще интервала из openCodeAutoUpdate.
   * Устаревшая версия → задание обновления в планировщике (выполняет владелец установки).
   * targetVersion null — «latest»: установленная версия считается актуальной.
   */
  async checkOpencodeVersion({ force = false } = {}) {
    if (this.stopping) return { skipped: 'stopping' };
    const auto = this.config.openCodeAutoUpdate ?? {};
    if (!auto.enabled && !force) return { skipped: 'disabled' };
    const interval = Math.max(60000, Number(auto.intervalMs) || 86400000);
    const now = Date.now();
    if (!force && this.opencodeUpdate.checkedAt && now - this.opencodeUpdate.checkedAt < interval)
      return { skipped: 'interval' };
    if (this.opencodeUpdate.checking) return { skipped: 'checking' };
    this.opencodeUpdate = {
      ...this.opencodeUpdate,
      enabled: Boolean(auto.enabled),
      targetVersion: auto.targetVersion ?? null,
      intervalMs: interval,
      checking: true,
      error: null,
    };
    try {
      const installed = await this.installedOpencodeVersion();
      if (this.stopping) return { skipped: 'stopping' };
      const target = String(auto.targetVersion ?? '').trim();
      const goal = target || LATEST_VERSION;
      if (!installed.version) {
        // Версию прочитать не удалось — актуальной считать нечего: задание на установку цели.
        const error = installed.error ?? installed.output ?? 'версия не определена';
        const job = await this.queueOpencodeUpdate({
          targetVersion: goal,
          installedVersion: null,
          reason: 'auto',
          requestedBy: 'worker',
        });
        this.opencodeUpdate = {
          ...this.opencodeUpdate,
          checkedAt: Date.now(),
          installedVersion: null,
          status: job ? job.status : 'error',
          error,
          jobId: job?.id ?? null,
          checking: false,
        };
        this.recordOpencodeUpdate({
          status: 'error',
          detail: `Версия Open Code CLI не определена (${error}) — задание на установку ${goal}`,
          targetVersion: goal,
          jobId: job?.id ?? null,
        });
        return { ok: false, error, status: 'outdated', jobId: job?.id ?? null };
      }
      this.opencodeUpdate = {
        ...this.opencodeUpdate,
        checkedAt: Date.now(),
        installedVersion: installed.version,
        checking: false,
      };
      // Применённое задание отмечается раньше сравнения: версия могла обновиться до целевой.
      await this.reconcileOpencodeUpdates(installed.version);
      if (!target) {
        this.opencodeUpdate = { ...this.opencodeUpdate, status: 'current' };
        this.recordOpencodeUpdate({
          status: 'info',
          detail: `Open Code CLI ${installed.version}: целевая версия не задана (latest) — установленная считается актуальной`,
          installedVersion: installed.version,
        });
        return { ok: true, installedVersion: installed.version, status: 'current' };
      }
      if (compareVersions(installed.version, target) >= 0) {
        this.opencodeUpdate = { ...this.opencodeUpdate, status: 'current' };
        this.recordOpencodeUpdate({
          status: 'info',
          detail: `Open Code CLI ${installed.version}: цель ${target} — установленная версия актуальна`,
          installedVersion: installed.version,
          targetVersion: target,
        });
        return { ok: true, installedVersion: installed.version, status: 'current' };
      }
      const job = await this.queueOpencodeUpdate({
        targetVersion: target,
        installedVersion: installed.version,
        reason: 'auto',
        requestedBy: 'worker',
      });
      this.opencodeUpdate = { ...this.opencodeUpdate, status: job ? job.status : 'error', jobId: job?.id ?? null };
      return { ok: true, installedVersion: installed.version, status: 'outdated', jobId: job?.id ?? null };
    } catch (e) {
      this.opencodeUpdate = { ...this.opencodeUpdate, status: 'error', error: e.message, checking: false };
      this.recordOpencodeUpdate({ status: 'error', detail: `Проверка версии Open Code CLI не удалась: ${e.message}` });
      return { ok: false, error: e.message };
    }
  }
  /**
   * Ручная постановка задания обновления Open Code CLI (HTTP POST /admin/opencode-update).
   * Цель: версия из запроса, иначе целевая из openCodeAutoUpdate, иначе тег latest.
   */
  async requestOpencodeUpdate({ version = null, force = false } = {}) {
    if (!this.scheduler) throw Object.assign(new Error('Планировщик не настроен'), { statusCode: 503 });
    const auto = this.config.openCodeAutoUpdate ?? {};
    const target = String(version ?? auto.targetVersion ?? '').trim() || LATEST_VERSION;
    if (!isUpdateTarget(target))
      throw Object.assign(new Error('version: нужна версия (например, 2.1.4) или тег latest'), { statusCode: 400 });
    const installed = await this.installedOpencodeVersion();
    const installedVersion = installed.version ?? null;
    if (!force && target !== LATEST_VERSION && installedVersion && compareVersions(installedVersion, target) >= 0) {
      this.opencodeUpdate = {
        ...this.opencodeUpdate,
        checkedAt: Date.now(),
        installedVersion,
        status: 'current',
      };
      this.recordOpencodeUpdate({
        status: 'info',
        detail: `Open Code CLI ${installedVersion}: обновление до ${target} не требуется`,
        installedVersion,
        targetVersion: target,
      });
      return {
        status: 'current',
        jobId: null,
        kind: OPENCODE_UPDATE_KIND,
        targetVersion: target,
        installedVersion,
        message: `Open Code CLI ${installedVersion} — обновление до ${target} не требуется`,
      };
    }
    const job = await this.queueOpencodeUpdate({
      targetVersion: target,
      installedVersion,
      reason: force ? 'manual-force' : 'manual',
      requestedBy: 'api',
    });
    this.opencodeUpdate = {
      ...this.opencodeUpdate,
      checkedAt: Date.now(),
      installedVersion,
      status: job?.status ?? OPENCODE_UPDATE_STATUSES.queued,
      jobId: job?.id ?? null,
    };
    return {
      status: job?.status ?? OPENCODE_UPDATE_STATUSES.queued,
      jobId: job?.id ?? null,
      kind: OPENCODE_UPDATE_KIND,
      targetVersion: target,
      installedVersion,
      requiresRoot: true,
      ownerCommand: job?.ownerCommand ?? null,
      devTaskId: OPENCODE_UPDATE_DEV_TASK,
      message: 'Задание обновления в очереди: выполняет владелец установки (нужен root)',
    };
  }
  /** Запуск попытки перенесён в инстанс исполнения (instance.mjs, Instance#start). Этот метод
   * остаётся публичной точкой входа для API и контрактов, но не дублирует логику запуска. */
  /** Квотный пул провайдера для резерва: NVIDIA — default/unknown пул; FreeLLMAPI — пул шлюза по quotaPoolId. */
  quotaPoolForProvider(provider) {
    if (provider === SLOT_FREELLM) {
      const gateway = (this.freellm.gateways ?? []).find((g) => g.available && g.quotaPoolId);
      if (gateway) {
        const pool = (this.store.listQuotaPools?.() ?? []).find((p) => String(p.id) === gateway.quotaPoolId);
        if (pool) return pool;
      }
      const limit = Number.isFinite(this.config.freellmapiQuotaLimit) ? this.config.freellmapiQuotaLimit : 0;
      return (
        this.store.getQuotaPool(SLOT_FREELLM, 'default', this.config.freellmapiUrl, 'default') ??
        this.store.setQuotaPool({
          provider: SLOT_FREELLM,
          account: 'default',
          endpoint: this.config.freellmapiUrl,
          scope: 'default',
          limit,
          trust: limit > 0 ? 'known' : 'unknown',
        })
      );
    }
    // NVIDIA: default/unknown pool — резерв отслеживается для видимости, но не блокирует запуск при неизвестном лимите.
    const endpoint = this.config.modelChatUrl;
    let pool = this.store.getQuotaPool(SLOT_NVIDIA, 'default', endpoint, 'default');
    if (!pool) {
      pool = this.store.setQuotaPool({
        provider: SLOT_NVIDIA,
        account: 'default',
        endpoint,
        scope: 'default',
        limit: 0,
        trust: 'unknown',
        ttlMs: 0,
      });
    }
    return pool;
  }

  /** Зарезервировать квоту пула на оценочный бюджет задачи. null — резерв не применим (неизвестный лимит). */
  async reserveTaskQuota(task, provider) {
    const assessment = ordinaryProfileAssessment(
      provider === SLOT_FREELLM ? this.ordinaryFreeCandidate(task) : null,
      this.evaluateTask(task),
    );
    const budget = (assessment && assessment.budget) || { tokens: [10000, 40000] };
    const tokens = Math.max(1, Math.round(Number(budget.tokens?.[0] ?? 0) * FREE_LLM_QUOTA_RESERVE));
    const pool = this.quotaPoolForProvider(provider);
    if (!pool) return null;
    // Неизвестный/нулевой лимит — не резервируем и не блокируем запуск (conservative unknown, не 0 и не бесконечность).
    if (!Number.isFinite(pool.limit) || pool.limit <= 0) return null;
    const attemptId = String((task.attempts?.length ?? 0) + 1);
    return this.store.reserveQuota({
      poolId: pool.id,
      taskId: task.id,
      attemptId,
      tokens,
      ttlMs: Number.isFinite(this.config.quotaReservationTtlMs) ? this.config.quotaReservationTtlMs : 30 * 60 * 1000,
    });
  }

  nvidiaRetryPending(task) {
    return Boolean(task.nvidiaFailover && task.nvidiaFailover.generation === task.queueGeneration);
  }
  nvidiaRetryDecision(task) {
    const marker = this.nvidiaRetryPending(task) ? task.nvidiaFailover : null;
    if (!marker) return null;
    const attempt = task.attempts.at(-1);
    const hold = { action: 'hold', reason: 'no-fresh-same-tier-reserve' };
    if (
      marker.generation !== task.queueGeneration ||
      marker.attempt !== attempt?.number ||
      marker.fromModel !== attempt?.model ||
      !Number.isSafeInteger(marker.retries) ||
      this.config.modelSource !== 'auto' ||
      marker.tier !== this.config.modelTier
    )
      return hold;
    const native = this.store.attemptResult(task.id, attempt.number);
    if (native?.outcome !== 'failed') return hold;
    const plan = planNvidiaSameTierRetry({
      task: { ...task, retryCount: marker.retries },
      attempt,
      result: native.result,
      disposition: 'fresh-retry',
      modelSource: this.config.modelSource,
      requestedTier: marker.tier,
      availability: this.availability.records,
      retryConfig: this.config,
      random: () => 0,
    });
    if (plan.action !== 'retry') return plan.action === 'hold' ? plan : hold;
    return sameTierRetryOverride(plan, { task, provider: SLOT_NVIDIA }) ? plan : hold;
  }
  nvidiaAdmissionDecision(task) {
    const retry = this.nvidiaRetryDecision(task);
    if (retry || task.attempts?.length !== 0 || !this.config.modelTier || this.config.modelSource !== 'auto')
      return retry;
    return planNvidiaUntouchedAdmission({
      task,
      modelSource: this.config.modelSource,
      requestedTier: this.config.modelTier,
      selectedModel: this.model.selection?.fullModel ?? this.config.model,
      faults: this.store.nvidiaRouteFaults?.(),
      availability: this.availability.records,
    });
  }
  // Проверка по первому зафиксированному результату, а не по изменяемому result.json.
  automaticRecoveryIdentity(task, attempt) {
    const record = this.store.attemptResult(task.id, attempt.number);
    const result = record?.result;
    const source = result?.provenance;
    const generation = task.queueGeneration;
    const local = !this.tracker && generation == null && source?.queueGeneration == null;
    if (
      record?.outcome !== 'failed' ||
      !safeStreamRecovery(task, attempt, result) ||
      (!local && (!Number.isSafeInteger(generation) || generation < 1 || source.queueGeneration !== generation)) ||
      completionCaveat(result).completionKind ||
      result.stageEvidence?.claimOutcomeUncertain ||
      this.store.hasReleaseEvidence(task.id)
    )
      throw new Error('Не доказана безопасность продолжения исходной попытки');
    return {
      queueId: task.id,
      generation: generation ?? null,
      sessionId: source.rootSessionId,
      provider: attempt.provider,
    };
  }

  stopRecovery(task) {
    this.store.update(task.id, {
      status: 'failed',
      error: 'Продолжение остановлено: требуется сверка исходной попытки и доставки',
      finishedAt: Date.now(),
      waitNetwork: false,
      recovery: null,
    });
  }

  // Маркер продолжения после освобождения памяти нельзя потерять или подменить сетевым.
  memoryRecoveryBound(task, previous, record) {
    if (!previous) return !task.recovery?.memoryIdle;
    const saved = task.recovery;
    const memory = record?.reason === REASONS.memoryIdle;
    if (!memory && !previous.memoryIdle && !saved?.memoryIdle) return true;
    const result = record?.result;
    return (
      this.config.memoryIdleAutoResume === true &&
      memory &&
      record.outcome === 'failed' &&
      previous.memoryIdle?.kind === 'controller-idle' &&
      previous.memoryIdle.shortenedByMemoryPressure === true &&
      saved?.memoryIdle === true &&
      saved.note === 'verified-stream' &&
      task.automaticResumeFrom === previous.number &&
      saved.from === previous.number &&
      typeof result?.memoryStop === 'string' &&
      /^[a-f0-9]{32}$/.test(result.memoryStop) &&
      isDeepStrictEqual(result.interruption, {
        ...previous.memoryIdle,
        nextAction: 'resume-after-memory',
        unitReleased: true,
      })
    );
  }

  // После запуска recovery переносится в попытку. Потеря её флага не разрешает release.
  runningMemoryResume(task, attempt) {
    if (attempt.recovery?.memoryIdle === true) return true;
    const previous = task.attempts.at(-2);
    if (!previous || (task.automaticResumeFrom !== previous.number && attempt.recovery?.from !== previous.number))
      return false;
    return (
      Boolean(previous.memoryIdle) || this.store.attemptResult(task.id, previous.number)?.reason === REASONS.memoryIdle
    );
  }

  lostScheduledRecovery(task) {
    const last = task.attempts.at(-1);
    const scheduled = task.automaticResumeFrom != null && task.automaticResumeFrom === last?.number;
    const record = last && this.store.attemptResult(task.id, last.number);
    const automatic =
      record?.reason === REASONS.memoryIdle ||
      scheduled ||
      task.recovery?.note === 'verified-stream' ||
      task.recovery?.memoryIdle ||
      (task.status === 'blocked' && last?.memoryIdle && task.retryCount > 0);
    if (!automatic && !task.waitNetwork) return false;
    if (automatic && !this.memoryRecoveryBound(task, last, record)) {
      if (isDeepStrictEqual(task, this.store.get(task.id))) this.stopRecovery(task);
      return true;
    }
    if (!scheduled && !task.waitNetwork) return false;
    const result = record?.result;
    if (!scheduled && (!result?.resumeable || !this.agentStarted(last, result))) return false;
    if (
      ['verified-stream', 'false-blocker'].includes(task.recovery?.note) &&
      result?.sessionId &&
      task.recovery.sessionId === result.sessionId
    )
      return false;
    if (isDeepStrictEqual(task, this.store.get(task.id))) this.stopRecovery(task);
    return true;
  }

  async verifyScheduledRecovery(task) {
    const saved = task.recovery;
    const previous = task.attempts.at(-1);
    const identity = this.automaticRecoveryIdentity(task, previous);
    if (
      !this.memoryRecoveryBound(task, previous, this.store.attemptResult(task.id, previous.number)) ||
      saved.from !== previous.number ||
      saved.queueId !== identity.queueId ||
      saved.generation !== identity.generation ||
      saved.provider !== identity.provider ||
      saved.expectedModel !== previous.model ||
      saved.worktree !== previous.worktree ||
      saved.branch !== previous.branch ||
      saved.sessionId !== identity.sessionId ||
      (await rootSessionForAttempt(previous)) !== identity.sessionId
    )
      throw new Error('Сохранённое продолжение относится к другой попытке');
    await verifyRecovery(this.config.projects[task.project], saved, identity.provider);
  }

  async launch(task, provider = SLOT_NVIDIA, { reason = null } = {}) {
    if (this.config?.ordinaryTaskService?.observeOnly) throw Error('Режим наблюдения не допускает запуск');
    if (this.config?.ordinaryTaskService?.engineering)
      throw Error('Инженерный запуск доступен только через supervisor');
    if (this.supervisedRuntime) throw Error('Запуск доступен только через supervisor');
    const id = this.executorId(provider);
    const paused = () => this.store.paused() || this.executorPaused(id);
    if (paused()) return;
    const current = this.store.get(task.id);
    if (
      current.trackerQueueHold ||
      !['pending', 'blocked'].includes(current.status) ||
      !this.queueAssignmentAllowsProvider(current, provider)
    )
      return;
    task = current;
    if (this.lostScheduledRecovery(task)) return;
    const idleAttempt = task.attempts.at(-1);
    if (idleAttempt?.memoryIdle && task.automaticResumeFrom === idleAttempt.number) {
      if (
        this.sample.mode !== 'normal' ||
        !this.normalSince ||
        Date.now() - this.normalSince < this.config.settleMs ||
        Date.now() < task.notBefore
      )
        return;
      if (!(await this.memoryUnitFree(idleAttempt))) {
        if (isDeepStrictEqual(task, this.store.get(task.id))) this.stopRecovery(task);
        return;
      }
    }
    const scheduled = ['verified-stream', 'false-blocker'].includes(task.recovery?.note);
    if (scheduled) {
      try {
        await this.verifyScheduledRecovery(task);
      } catch {
        if (!isDeepStrictEqual(this.store.get(task.id), task)) return;
        this.stopRecovery(task);
        return;
      }
      if (!isDeepStrictEqual(this.store.get(task.id), task) || paused()) return;
    }
    const nvidiaPlan = provider === SLOT_NVIDIA ? this.nvidiaAdmissionDecision(task) : null;
    if (nvidiaPlan && (provider !== SLOT_NVIDIA || nvidiaPlan.action !== 'retry')) {
      if (provider === SLOT_NVIDIA && task.error !== 'Ожидание свежей проверки резерва NVIDIA того же тира')
        this.store.update(task.id, {
          status: 'blocked',
          error: 'Ожидание свежей проверки резерва NVIDIA того же тира',
        });
      return;
    }
    const ordinary = provider === SLOT_FREELLM ? this.ordinaryFreeCandidate(task) : null;
    if (
      this.config.ordinaryTaskService &&
      (!ordinary ||
        !this.tracker?.taskService ||
        !this.directChannel ||
        // A multi-project source requires the separately enrolled supervisor;
        // it must not fall through to the legacy local runner.
        task.project !== this.config.ordinaryTaskService.project)
    )
      return;
    let ordinaryAdmission = null;
    if (ordinary || task.queueAssignment?.queueGeneration === task.queueGeneration) {
      try {
        const row = await this.requireQueueAssignmentTracker(task);
        if (ordinary) {
          if (!Number.isSafeInteger(row?.rev) || row.rev < 1 || !this.ordinaryRouteReady(ordinary)) return;
          if (isBoundedDocs(ordinary) && !qualifiesBoundedDocs(row)) return;
          const assessment = ordinaryProfileAssessment(ordinary, this.evaluateTask(task));
          const quotas = this.providerQuotas();
          const providers = this.ordinaryProviders(task, this.providerProfiles());
          if (
            !eligiblePairs({ task, assessment, providers, quotas }).some(
              (pair) => pair.provider === SLOT_FREELLM && pair.eligible && pair.quotaOk !== false,
            )
          )
            return;
          const route = this.ordinaryRouteState(ordinary);
          if (!route?.fingerprint) return;
          ordinaryAdmission = {
            ...(this.config.ordinaryTaskService && { claimIdentity: randomUUID() }),
            queueId: task.id,
            devId: task.devId,
            project: task.project,
            generation: task.queueGeneration,
            trackerRev: row.rev,
            ...(isBoundedDocs(ordinary) && { trackerKind: row.kind, trackerArea: row.area }),
            executorId: 'freellmapi',
            profileId: ordinary.profile,
            digest: ordinaryScopeDigest(task.project, ordinary),
            routeFingerprint: route.fingerprint,
          };
        }
      } catch {
        // The signed tracker queueClaim remains the final barrier in the runner.
        // Do not change status, attempt count or ordering on a stale/unreachable tracker.
        return;
      }
    }
    const pilot = this.freellmPilotActive();
    if (!ordinaryAdmission && pilot && (provider === SLOT_FREELLM) !== this.freellmPilotTask(task)) return;
    if (
      !ordinaryAdmission &&
      pilot &&
      provider === SLOT_FREELLM &&
      (!this.freellmPilotAssessment(task) ||
        this.freellm.failed ||
        this.freellm.model !== freellmProviderModel(this.config.freellmapiModelAllowlist[0]))
    )
      return;
    if (!this.config.projects[task.project]) {
      this.store.update(task.id, { blockedReason: `Неизвестный project ${task.project}` });
      return;
    }
    const nvidiaSelection = nvidiaPlan && {
      ok: true,
      provider: SLOT_NVIDIA,
      tier: nvidiaPlan.tier,
      id: nvidiaCatalogId(nvidiaPlan.model),
      fullModel: nvidiaPlan.model,
      detail: 'Резерв NVIDIA того же тира после временного отказа',
    };
    if (nvidiaSelection) {
      const detail = `Резерв NVIDIA того же тира ${nvidiaPlan.tier}: ${nvidiaPlan.fromModel} → ${nvidiaPlan.model}`;
      if (task.modelNotice !== detail) {
        try {
          if (this.tracker && task.devId) await this.tracker.note(task.devId, detail);
          this.store.update(task.id, { modelNotice: detail });
        } catch {
          return;
        }
      }
      const refreshed = this.store.get(task.id);
      if (
        paused() ||
        refreshed.status !== task.status ||
        !this.queueAssignmentAllowsProvider(refreshed, provider) ||
        this.nvidiaAdmissionDecision(refreshed)?.model !== nvidiaSelection.fullModel
      )
        return;
      task = refreshed;
      if (task.attempts.length)
        appendJournal(task.attempts.at(-1).dir, { stage: 'model', event: 'same-tier-retry', status: 'info', detail });
    }
    // Резерв квоты пула перед запуском: при 409 (недостаточно квоты / неизвестный лимит с консервативной политикой)
    // — не запускать, задача в blocked. Низкий/неизвестный лимит NVIDIA не блокирует (reserveTaskQuota вернёт null).
    let reservation = null;
    try {
      reservation = await this.reserveTaskQuota(task, provider);
    } catch (e) {
      if (e?.statusCode === 409) {
        this.store.update(task.id, {
          status: 'blocked',
          error: `Недостаточно квоты пула: ${e.message}`,
          blockedReason: `Недостаточно квоты пула: ${e.message}`,
        });
        return;
      }
      throw e;
    }
    if (
      paused() ||
      (nvidiaSelection && this.nvidiaAdmissionDecision(this.store.get(task.id))?.model !== nvidiaSelection.fullModel)
    ) {
      if (reservation) this.store.releaseQuota(reservation.id);
      return;
    }
    if (scheduled) {
      if (!isDeepStrictEqual(current, this.store.get(task.id))) {
        if (reservation) this.store.releaseQuota(reservation.id);
        return;
      }
      try {
        this.automaticRecoveryIdentity(current, current.attempts.at(-1));
      } catch {
        if (reservation) this.store.releaseQuota(reservation.id);
        this.stopRecovery(current);
        return;
      }
    }
    const started = await this.instanceFor(provider).start(task, {
      trustedUnits: this.trustedUnits,
      reason,
      ...(nvidiaSelection && {
        nvidiaAdmission: nvidiaPlan.reason === 'future-untouched-admission' ? 'future' : 'retry',
      }),
      ...(pilot && provider === SLOT_FREELLM && { exactModel: this.freellm.model }),
      ...(ordinaryAdmission && {
        ordinaryAdmission,
        exactModel: freellmProviderModel(ordinary.route),
        beforeStart: async () => {
          if (paused() || !this.ordinaryRouteReady(ordinary) || !(await this.publishSnapshot()))
            throw new Error('ordinaryFree: подписанный запуск не подтверждён');
        },
      }),
      delegation: nvidiaSelection ? { [nvidiaPlan.tier]: nvidiaSelection } : (this.model.delegation ?? {}),
      selection: nvidiaSelection ?? this.model.selection ?? null,
    });
    if ((ordinaryAdmission || task.recovery?.memoryIdle) && !started.ok && reservation)
      this.store.releaseQuota(reservation.id);
    if (!started.ok && !started.blocked) {
      const failed = this.store.get(task.id);
      this.finalizeAttempt(failed, failed.attempts.at(-1), {
        outcome: 'failed',
        reason: REASONS.start,
        error: `Запуск не состоялся: ${started.error}`,
      });
      this.store.update(task.id, { attempts: failed.attempts, result: failed.result, error: failed.error });
      if (!task.recovery?.memoryIdle) this.trackOutcome(failed, false);
    }
    if (started.ok && reservation) {
      const t = this.store.get(task.id);
      const attempt = t.attempts.at(-1);
      if (attempt) attempt.quotaReservationId = reservation.id;
      this.store.update(task.id, { attempts: t.attempts });
    }
  }
  /** Суммарные токены попытки по usage.json (пишет runner при завершении): null — файла нет. */
  sumAttemptUsageTokens(dir) {
    try {
      const rows = JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'), 'utf8'));
      if (!Array.isArray(rows)) return null;
      let total = 0;
      for (const row of rows) {
        const tokens = row && typeof row === 'object' && !Array.isArray(row) ? row.tokens : null;
        if (!tokens) continue;
        for (const key of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite']) {
          const v = Number(tokens[key]) || 0;
          if (v > 0) total += v;
        }
      }
      return total;
    } catch {
      return null;
    }
  }
  /**
   * Повтор одного проваленного шага без прогресса: снимок сохраняется, владельцу уходит уведомление,
   * автоматический повтор запрещён — неизвестные побочные эффекты повторять нельзя.
   */
  detectLoop(task) {
    const attempts = task.attempts.map((attempt) => ({
      number: attempt.number,
      journal: readJournal(attempt.dir, { limit: 0 }),
      commits:
        attempt.result?.commits?.length ??
        this.store.attemptResult(task.id, attempt.number)?.result?.commits?.length ??
        0,
    }));
    return detectLoop(attempts, { threshold: this.config.loopThreshold ?? 2 });
  }
  saveLoopSnapshot(task, attempt, loop) {
    const snapshot = {
      detectedAt: Date.now(),
      task: { id: task.id, devId: task.devId, project: task.project },
      loop,
      journal: readJournal(attempt.dir, { limit: 100 }),
      tools: readTools(attempt.dir, { limit: 50 }),
      artifacts: artifactList(attempt.dir),
    };
    try {
      fs.writeFileSync(path.join(attempt.dir, 'loop.json'), JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    } catch {
      /* Снимок — наблюдение: его отсутствие не меняет исход попытки. */
    }
    return path.join(attempt.dir, 'loop.json');
  }
  async memoryUnitFree(attempt) {
    try {
      const state = await this.executor.inspect(attempt.unit);
      return (
        ['loaded', 'not-found'].includes(state.LoadState) &&
        ['inactive', 'failed'].includes(state.ActiveState) &&
        ['dead', 'failed'].includes(state.SubState) &&
        [0, '0'].includes(state.MainPID) &&
        (await this.executor.runnerPresence(attempt, state)) === false
      );
    } catch {
      return false;
    }
  }

  async requestMemoryStop(attempt) {
    const nonce = randomBytes(16).toString('hex');
    const resultFile = path.join(attempt.dir, 'result.json');
    try {
      if (fs.existsSync(resultFile)) return null;
      fs.writeFileSync(path.join(attempt.dir, 'memory-stop.request'), nonce, { flag: 'wx', mode: 0o600 });
      for (let i = 0; i < 30; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (fs.existsSync(resultFile)) return nonce;
      }
    } catch {
      /* Остановка обязательна и при ошибке запроса. */
    }
    return null;
  }

  async stopMemoryUnit(attempt, active) {
    if (active) {
      try {
        await this.executor.stop(attempt.unit);
      } catch {
        /* Завершившийся transient unit мог исчезнуть до systemctl stop. */
      }
    }
    return this.memoryUnitFree(attempt);
  }

  async finishMemoryIdle(task, attempt, nonce) {
    const interruption = attempt.memoryIdle;
    const message = 'Сокращённый лимит ожидания при давлении памяти; требуется ручная проверка сессии';
    let result = { ok: false, error: message, retryable: false, resumeable: false, interruption };
    let recovery = null;
    if (nonce && this.config.memoryIdleAutoResume === true) {
      try {
        const file = path.join(attempt.dir, 'result.json');
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error();
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        const candidate = { ...saved, retryable: false, resumeable: true };
        if (
          saved.memoryStop !== nonce ||
          saved.stageEvidence?.stage !== 'model' ||
          saved.stageEvidence.claimOutcomeUncertain ||
          saved.falseBlocker ||
          completionCaveat(saved).completionKind ||
          !safeStreamRecovery(task, attempt, candidate) ||
          saved.provenance.queueGeneration !== task.queueGeneration ||
          this.store.hasReleaseEvidence(task.id) ||
          this.store.attemptResult(task.id, attempt.number)
        )
          throw new Error();
        const expected = { sessionId: saved.sessionId, provider: attempt.provider };
        const verified = await recoverAttempt(this.config.projects[task.project], attempt, this.config, expected);
        if (this.store.hasReleaseEvidence(task.id)) throw new Error();
        recovery = {
          ...verified,
          queueId: task.id,
          generation: task.queueGeneration,
          expectedModel: attempt.model,
          memoryIdle: true,
          note: 'verified-stream',
        };
        result = {
          ...candidate,
          interruption: { ...interruption, nextAction: 'resume-after-memory', unitReleased: true },
        };
      } catch {
        /* Без полного свидетельства оставляем ручную проверку. */
      }
    }
    if (!isDeepStrictEqual(task, this.store.get(task.id))) return;
    if (attempt.quotaReservationId) {
      try {
        const usage = this.sumAttemptUsageTokens(attempt.dir);
        if (usage === null) this.store.releaseQuota(attempt.quotaReservationId);
        else this.store.settleQuota(attempt.quotaReservationId, usage);
      } catch {
        recovery = null;
        result = { ok: false, error: message, retryable: false, resumeable: false, interruption };
      }
    }
    this.finalizeAttempt(task, attempt, { outcome: 'failed', reason: REASONS.memoryIdle, error: message, result });
    if (this.store.attemptResult(task.id, attempt.number)?.result?.memoryStop !== nonce) recovery = null;
    this.store.update(task.id, {
      attempts: task.attempts,
      result: task.result,
      recovery,
      automaticResumeFrom: recovery ? attempt.number : null,
      status: recovery ? 'blocked' : 'failed',
      waitNetwork: false,
      error: recovery ? 'Ожидание восстановления памяти для продолжения исходной сессии' : message,
      finishedAt: recovery ? null : Date.now(),
      notBefore: recovery ? Date.now() + Math.max(1000, retryDelay(this.config, task.retryCount ?? 0)) : 0,
      retryCount: (task.retryCount ?? 0) + (recovery ? 1 : 0),
    });
  }

  async reconcile(task) {
    const attempt = task.attempts.at(-1);
    if (!attempt) throw new Error('Running без попытки');
    if (attempt.supervisedId) {
      if (!this.supervisedRuntime) throw Error('Для сверки требуется supervisor');
      return this.supervisedRuntime.reconcile(task);
    }
    await this.collector.recordNativeGeneration({
      attemptDir: attempt.dir,
      context: attemptContext({ project: task.project, taskId: task.id, attemptNumber: attempt.number, attempt }),
    });
    const alreadyFinalized = this.store.attemptResult(task.id, attempt.number);
    if (alreadyFinalized && this.trustedUnits.owns(task, attempt)) {
      await this.trustedUnits.cleanup(task, attempt, this.executor).catch(() => false);
      return;
    }
    const observedAt = Date.now();
    const previous = attempt.systemdObservation;
    if (previous?.nextAt > observedAt) return;
    const observe = (kind, message) => {
      const same = previous?.kind === kind;
      const observations = same ? Math.min((previous.observations ?? 0) + 1, 5) : 1;
      const delay = Math.min(15_000, Math.max(1000, this.config.pollMs ?? 1000) * 2 ** (observations - 1));
      const firstAt = same ? previous.firstAt : observedAt;
      attempt.systemdObservation = { kind, message, observations, firstAt, nextAt: observedAt + delay };
      attempt.lastTick = observedAt;
      if (!same) {
        appendJournal(attempt.dir, {
          stage: 'systemd',
          event: 'reconcile-wait',
          status: 'info',
          detail: message,
          attempt: attempt.number,
        });
      }
      this.store.update(task.id, { attempts: task.attempts });
    };
    let state;
    try {
      state = await this.executor.inspect(attempt.unit);
    } catch {
      observe('unknown', 'Состояние systemd недоступно; слот остаётся занят до подтверждения');
      return;
    }
    const ownsRetainedUnit = this.trustedUnits.owns(task, attempt);
    const retained = ownsRetainedUnit && state?.ActiveState === 'active' && state?.SubState === 'exited';
    const retainedPresence = retained ? await this.executor.runnerPresence(attempt, state) : null;
    if (retained && retainedPresence !== false) {
      observe('retained-process', 'Защищённый unit ещё содержит процесс или отсутствие процесса не подтверждено');
      return;
    }
    const retainedSuccess = retained && this.trustedUnits.success(task, attempt, state, retainedPresence);
    const active =
      !retained && ['active', 'activating', 'deactivating', 'reloading', 'refreshing'].includes(state?.ActiveState);
    if (active && ownsRetainedUnit && !this.trustedUnits.matches(task, attempt, state, true)) {
      this.trustedUnits.unresolved(task, attempt, 'active-identity-unconfirmed');
      observe(
        'retained-identity-unconfirmed',
        'Идентичность запуска не подтверждена; автоматическое управление unit запрещено',
      );
      return;
    }
    // После перезапуска не повторяем запрос и не используем поздний ответ.
    if (attempt.memoryIdle) {
      if (!(await this.stopMemoryUnit(attempt, active)))
        return observe('memory-stop', 'Остановка процессов не подтверждена; слот занят');
      return this.finishMemoryIdle(task, attempt, null);
    }
    if (active) {
      if (state.ControlGroup?.startsWith('/')) attempt.unitControlGroup = state.ControlGroup;
      if (previous) {
        delete attempt.systemdObservation;
        attempt.lastTick = observedAt;
      }
      const mode = this.sample.mode;
      const now = Date.now();
      attempt.activeMs +=
        attempt.resourceMode === 'critical' ? 0 : Math.min(now - (attempt.lastTick ?? now), this.config.pollMs * 2);
      attempt.lastTick = now;
      const usedMiB = Number(state.MemoryCurrent) / 1048576;
      const policy = memoryPolicy(this.sample, this.config, usedMiB);
      this.sample.reason = policy.reason;
      this.sample.memoryHighMiB = policy.highMiB;
      this.sample.memoryUsedMiB = Number.isFinite(usedMiB) ? Math.round(usedMiB) : undefined;
      if (mode !== attempt.resourceMode || policy.highMiB !== attempt.memoryHighMiB) {
        await this.executor.mode(attempt.unit, mode, policy, { retainResult: ownsRetainedUnit });
        if (mode !== attempt.resourceMode)
          appendJournal(attempt.dir, {
            stage: 'resources',
            event: mode,
            status: 'info',
            detail: policy.reason,
          });
        attempt.resourceMode = mode;
        attempt.memoryHighMiB = policy.highMiB;
      }
      const log = path.join(attempt.dir, 'heartbeat');
      const lastOutput = fs.existsSync(log) ? fs.statSync(log).mtimeMs : attempt.startedAt;
      // Подтверждённое ожидание стенда имеет собственный таймаут: давление памяти не сокращает его до пяти минут.
      const waitingForStand = readProgress(attempt.dir)?.waitingForStand === true;
      const idleLimit =
        mode === 'pressure' && !waitingForStand
          ? Math.min(this.config.idleTimeoutMs, this.config.memoryIdleTimeoutMs)
          : this.config.idleTimeoutMs;
      const noProgressMs = now - lastOutput;
      const idle = mode !== 'critical' && noProgressMs > idleLimit;
      const shortenedIdle = idle && idleLimit < this.config.idleTimeoutMs && noProgressMs <= this.config.idleTimeoutMs;
      const exhausted = attempt.activeMs > this.config.timeoutMs;
      const critical = mode === 'critical' && now - this.criticalSince > this.config.criticalGraceMs;
      if (idle || exhausted || critical) {
        const reason = critical ? REASONS.memory : idle ? REASONS.idle : REASONS.timeout;
        const message = critical
          ? 'Задача остановлена для защиты памяти'
          : idle
            ? shortenedIdle
              ? 'Нет прогресса дольше сокращённого лимита при давлении памяти; требуется ручная проверка сессии'
              : 'Нет прогресса дольше разрешённого времени; автоматический повтор не доказан безопасным'
            : 'Превышено время выполнения';
        if (
          this.config.memoryIdleAutoResume === true &&
          shortenedIdle &&
          !exhausted &&
          !attempt.pilot &&
          !attempt.ordinaryAdmission
        ) {
          attempt.memoryIdle = {
            kind: 'controller-idle',
            observedMs: noProgressMs,
            limitMs: idleLimit,
            shortenedByMemoryPressure: true,
            resourceMode: mode,
            availableMiB: Number.isFinite(this.sample.availableMiB) ? this.sample.availableMiB : null,
            memoryPsi: Number.isFinite(this.sample.memoryPsi) ? this.sample.memoryPsi : null,
            sampleAt: Number.isFinite(this.sample.checkedAt) ? this.sample.checkedAt : null,
            nextAction: 'manual-session-review',
          };
          const marked = this.store.update(task.id, { attempts: task.attempts });
          const eligible =
            attempt.provider === SLOT_NVIDIA &&
            !ownsRetainedUnit &&
            !attempt.recovery &&
            task.attempts.length === 1 &&
            !task.cancelRequested &&
            Number.isSafeInteger(task.queueGeneration) &&
            task.queueGeneration > 0 &&
            (task.retryCount ?? 0) + 1 < this.config.maxAttempts &&
            this.agentStarted(attempt) &&
            !this.store.hasReleaseEvidence(task.id);
          const nonce = eligible ? await this.requestMemoryStop(attempt) : null;
          if (!(await this.stopMemoryUnit(attempt, true)))
            return observe('memory-stop', 'Остановка процессов не подтверждена; слот занят');
          appendJournal(attempt.dir, {
            stage: 'systemd',
            event: REASONS.memoryIdle,
            status: 'error',
            detail: 'Остановка по сокращённому лимиту памяти',
            attempt: attempt.number,
          });
          return this.finishMemoryIdle(marked, attempt, nonce);
        }
        await this.executor.stop(attempt.unit);
        appendJournal(attempt.dir, {
          stage: 'systemd',
          event: reason,
          status: 'error',
          detail: message,
          attempt: attempt.number,
          ...(state.Result ? { error: { message: `${message} (systemd: ${state.Result})` } } : {}),
        });
        const failed = this.store.update(task.id, {
          status: 'failed',
          finishedAt: now,
          error: message,
          attempts: task.attempts,
        });
        this.finalizeAttempt(failed, attempt, {
          outcome: 'failed',
          reason,
          error: message,
          ...(reason === REASONS.idle && {
            result: {
              ok: false,
              error: message,
              retryable: false,
              resumeable: false,
              interruption: {
                kind: 'controller-idle',
                observedMs: noProgressMs,
                limitMs: idleLimit,
                shortenedByMemoryPressure: shortenedIdle,
                resourceMode: mode,
                availableMiB: Number.isFinite(this.sample.availableMiB) ? this.sample.availableMiB : null,
                memoryPsi: Number.isFinite(this.sample.memoryPsi) ? this.sample.memoryPsi : null,
                sampleAt: Number.isFinite(this.sample.checkedAt) ? this.sample.checkedAt : null,
                nextAction: 'manual-session-review',
              },
            },
          }),
        });
        this.store.update(task.id, { attempts: failed.attempts, result: failed.result, error: failed.error });
        // После единственного продолжения нужна ручная сверка, включая жёсткий таймаут.
        if (!this.runningMemoryResume(task, attempt))
          this.trackOutcome(failed, this.agentStarted(attempt), { dropped: true });
        await this.afterFailure(failed, attempt);
      } else this.store.update(task.id, { attempts: task.attempts });
      return;
    }
    const noMainPid = state?.MainPID === '0' || state?.MainPID === 0;
    const terminal =
      state?.LoadState === 'loaded' &&
      (retained ||
        (['inactive', 'failed'].includes(state.ActiveState) && ['dead', 'failed'].includes(state.SubState))) &&
      noMainPid;
    const unloaded =
      state?.LoadState === 'not-found' && state.ActiveState === 'inactive' && state.SubState === 'dead' && noMainPid;
    if (!terminal && !unloaded) {
      observe('unknown', 'systemd не подтвердил остановку; слот остаётся занят');
      return;
    }
    if (unloaded) {
      let presence;
      try {
        presence = await this.executor.runnerPresence?.(attempt, state);
      } catch {
        presence = null;
      }
      let lastProgressAt = attempt.startedAt ?? observedAt;
      for (const name of ['heartbeat', 'progress.json', 'output.log']) {
        try {
          lastProgressAt = Math.max(lastProgressAt, fs.statSync(path.join(attempt.dir, name)).mtimeMs);
        } catch (e) {
          if (e.code !== 'ENOENT') presence = null;
        }
      }
      const grace = 15_000;
      if (presence !== false || observedAt - lastProgressAt < grace) {
        observe('unloaded-unverified', 'Unit не найден, но остановка процесса не подтверждена; слот занят');
        return;
      }
      if (previous?.kind !== 'unloaded' || previous.observations < 2 || observedAt - previous.firstAt < grace) {
        observe('unloaded', 'Проверяем отсутствие unit и процесса перед освобождением слота');
        return;
      }
    }
    let result;
    try {
      const value = JSON.parse(fs.readFileSync(path.join(attempt.dir, 'result.json'), 'utf8'));
      if (typeof value?.ok === 'boolean') result = value;
    } catch {
      /* Runner мог завершить запись после первой проверки: см. выдержку ниже. */
    }
    const crashed = !result;
    if (crashed) {
      const grace = 5000;
      if (terminal && (previous?.kind !== 'terminal' || observedAt - previous.firstAt < grace)) {
        observe('terminal', 'Unit остановлен; ждём запись результата перед освобождением слота');
        return;
      }
      result = {
        ok: false,
        error: `Попытка прервана без результата (systemd: ${unloaded ? 'unit не найден, процесс отсутствует' : state.Result || state.ActiveState})`,
        retryable: false,
      };
    }
    delete attempt.systemdObservation;
    // Crash recovery: попытка прервана без результата — истечь резерв и высвободить зависшие резервы не running-задач.
    if (crashed) {
      const now = Date.now();
      try {
        this.store.expireReservations(now);
        const liveAttempts = this.store
          .list()
          .filter((t) => t.status === 'running' && t.id !== task.id)
          .map((t) => {
            const a = t.attempts.at(-1);
            return a ? `${t.id}#${a.number}` : null;
          })
          .filter(Boolean);
        this.store.reconcileReservations({ liveAttempts });
      } catch {
        /* примирение резервов не меняет исход попытки */
      }
    }
    // Статистика модели, собранная обёрткой воркера за эту попытку (токены, ошибки, задержки, время).
    const modelStats = result?.modelStats;
    if (modelStats) {
      this.store.recordModelStats({
        model: `${attempt.provider}:${attempt.model}`,
        tokens: modelStats.tokens,
        toolCalls: modelStats.toolCalls,
        errors: modelStats.errors,
        toolErrors: modelStats.toolErrors,
        delays: modelStats.delays,
        durationMs: modelStats.durationMs,
        outcome: result.ok ? 'completed' : 'failed',
      });
    }
    // Генерация-события по дереву сессий (doc:118): отдельная строка на шаг модели/сессию
    // с actual model, sessionId, role, physicalCallId/logicalRequestId/retryIndex.
    try {
      await this.collector.recordUsageTree({
        attemptDir: attempt.dir,
        terminalEvidence: !crashed,
        context: attemptContext({
          project: task.project,
          taskId: task.id,
          attemptNumber: attempt.number,
          attempt,
        }),
      });
    } catch {
      /* Коллектор не меняет исход попытки. */
    }
    // Never trust a runner-provided audit or let audit change the terminal outcome.
    delete result.workspaceHygiene;
    if (!alreadyFinalized) {
      try {
        result.workspaceHygiene = await this.workspaceHygiene({
          phase: 'post',
          task,
          project: this.config.projects[task.project],
          rows: this.store.list(),
        });
      } catch {
        /* Audit is auxiliary; preserve the primary outcome. */
      }
    }
    const unitResult = state.Result ?? '';
    // Only the protected controller can attach actual trusted captures; ignore any runner field.
    delete result.trustedScreenshot;
    if (this.trustedUnits.owns(task, attempt) && !retainedSuccess) {
      this.trustedUnits.unresolved(task, attempt, 'capture-systemd-unconfirmed');
      result.trustedScreenshot = { status: 'unavailable', reason: 'systemd-proof-unconfirmed' };
    }
    if (
      !alreadyFinalized &&
      terminal &&
      retainedSuccess &&
      unitResult === 'success' &&
      !crashed &&
      result.ok &&
      !task.cancelRequested
    ) {
      try {
        const screenshot = await this.trustedScreenshot.attach(task, attempt);
        if (screenshot) result.trustedScreenshot = screenshot;
      } catch {
        result.trustedScreenshot = { status: 'unavailable' };
      }
    }
    const outcome = result.ok ? 'completed' : 'failed';
    const reason = result.ok
      ? REASONS.completed
      : unitResult === 'oom-kill'
        ? REASONS.memory
        : unitResult === 'timeout'
          ? REASONS.timeout
          : REASONS.failed;
    appendJournal(attempt.dir, {
      stage: 'systemd',
      event: 'exit',
      status: result.ok ? 'ok' : 'error',
      detail: `unit ${attempt.unit}: ${state.Result ?? state.ActiveState ?? 'завершён'}`,
      attempt: attempt.number,
      ...(result.error ? { error: { message: result.error, ...result.network } } : {}),
    });
    const retries = task.retryCount ?? 0;
    const claimOutcomeUncertain =
      result.ok === false &&
      result.stageEvidence?.stage === 'tracker-claim' &&
      result.stageEvidence.claimOutcomeUncertain === true &&
      result.provenance?.queueId === task.id &&
      result.provenance.attemptNumber === attempt.number;
    if (claimOutcomeUncertain) {
      result.retryable = false;
      result.resumeable = false;
    }
    const routeFault = !crashed && nvidiaRouteFault({ task, attempt, result });
    const safeNetworkRecovery = safeStreamRecovery(task, attempt, result);
    const failedMemoryResume = !result.ok && this.runningMemoryResume(task, attempt);
    if (failedMemoryResume) {
      result.retryable = false;
      result.resumeable = false;
    }
    const requestedContinuation =
      failedMemoryResume || (!result.ok && result.resumeable === true && this.agentStarted(attempt, result));
    if (!result.ok && this.agentStarted(attempt, result)) {
      // A runner can still prove an existing non-network retry happened before every tool.
      // A started stream interruption, however, must never fall back to a fresh task.
      result.retryable =
        !routeFault && result.retryable === true && result.toolUsed === false && result.resumeable !== true;
      result.resumeable = !failedMemoryResume && safeNetworkRecovery;
    }
    // Эксплуатационный контекст исполнителя для оценки #683 (не меняет исход попытки).
    // firstAccepted/regressed/accepted пишутся внешней приёмкой (#696); если их нет —
    // оценка считает их неизвестными (null), а не 0/100.
    result.executor = result.executor || attempt.provider || this.taskProvider(task);
    result.executorId = this.attemptExecutorId(attempt);
    result.project = task.project;
    result.model = typeof attempt.model === 'string' ? attempt.model : null;
    result.runnerOutcome = crashed || typeof result.ok !== 'boolean' ? 'unknown' : result.ok ? 'completed' : 'failed';
    result.harness = result.harness || 'opencode';
    result.attemptNumber = attempt.number;
    const elapsed = (end, start) =>
      Number.isSafeInteger(end) && Number.isSafeInteger(start) && start > 0 && end >= start ? end - start : null;
    result.queueMs =
      attempt.number === 1 && task.readyGeneration === task.queueGeneration
        ? elapsed(attempt.startedAt, task.readyAt)
        : null;
    result.queueTiming = 'observed-ready-v1';
    result.enqueuedMs = attempt.number === 1 ? elapsed(attempt.startedAt, task.createdAt) : null;
    result.taskBucket = task.trackerKind ?? null;
    result.taskClass = task.trackerArea ?? null;
    result.executionProfile = attempt.ordinaryAdmission?.profileId ?? (attempt.pilot ? 'markdown-pilot' : 'ordinary');
    result.activeMs = Number.isFinite(attempt.activeMs) && attempt.activeMs > 0 ? Math.round(attempt.activeMs) : null;
    result.wallMs = elapsed(result.finishedAt, attempt.startedAt);
    result.toolMs = typeof result.toolMs === 'number' ? result.toolMs : null;
    result.modelMs = typeof result.modelMs === 'number' ? result.modelMs : null;
    result.tokens = typeof result.tokens === 'number' ? result.tokens : null;
    const updated = this.store.update(task.id, {
      // Пока идёт сверка, падение процесса не должно оставить задачу для старта с нуля.
      status: result.ok ? 'completed' : requestedContinuation ? 'failed' : 'pending',
      recovery: attempt.recovery ?? null,
      attempts: task.attempts,
      finishedAt: null,
      retryCount: retries,
      notBefore: 0,
    });
    this.finalizeAttempt(updated, attempt, {
      outcome,
      reason,
      result,
      error: result.ok ? null : (result.error ?? 'Попытка завершилась ошибкой'),
    });
    await this.trustedUnits.cleanup(task, attempt, this.executor).catch(() => false);
    if (routeFault && this.store.rememberNvidiaRouteFault(routeFault)) {
      appendJournal(attempt.dir, {
        stage: 'model',
        event: 'future-admission-degraded',
        status: 'info',
        detail: 'Временный отказ NVIDIA учитывается только для будущего запуска; модель этой сессии не меняется.',
      });
    }

    // Завершение попытки: заsettle резерв по фактическим токенам из usage.json, иначе release.
    if (attempt.quotaReservationId) {
      const actual = this.sumAttemptUsageTokens(attempt.dir);
      try {
        if (actual === null) this.store.releaseQuota(attempt.quotaReservationId);
        else this.store.settleQuota(attempt.quotaReservationId, actual);
      } catch {
        /* резерв уже закрыт или недоступен — не меняем исход попытки */
      }
    }
    if (failedMemoryResume) {
      this.store.update(task.id, {
        attempts: updated.attempts,
        result: updated.result,
        recovery: null,
        automaticResumeFrom: null,
        status: 'failed',
        error: 'Единственное продолжение после давления памяти не завершено; требуется ручная сверка',
        finishedAt: Date.now(),
        waitNetwork: false,
      });
      this.sessions?.finished(task.id, attempt.number);
      return;
    }
    // Незавершённый предшественник (связи blocks): трекер не отдал задачу в работу. Это не провал
    // попытки и не повод к дропу — задача ждёт зависимость и вернётся в работу сама, когда та завершится.
    if (!result.ok && result.dependencyBlocked) {
      const deferred = this.store.update(updated.id, {
        status: 'blocked',
        blockedReason: result.error ?? 'Предшественник не завершён',
        error: result.error ?? 'Предшественник не завершён',
        notBefore: Date.now() + this.config.blockedDeferMs,
        finishedAt: null,
      });
      appendJournal(attempt.dir, {
        stage: 'tracker',
        event: 'deferred',
        status: 'info',
        detail: deferred.error,
      });
      this.sessions?.finished(task.id, attempt.number);
      return;
    }
    // Состояние общего clone сломает каждую следующую задачу. Сохраняем очередь до ручного resume.
    if (
      !attempt.pilot &&
      !attempt.ordinaryAdmission &&
      !result.ok &&
      result.setupBlocked &&
      !this.agentStarted(attempt, result)
    ) {
      this.store.pause(true);
      const waiting = this.store.update(task.id, {
        status: 'pending',
        attempts: updated.attempts,
        result: updated.result,
        error: `Очередь на паузе: подготовка Git требует внимания. ${result.error ?? ''}`,
        waitNetwork: false,
        finishedAt: null,
        retryCount: retries,
        notBefore: 0,
      });
      appendJournal(attempt.dir, { stage: 'git', event: 'pause', status: 'error', detail: waiting.error });
      this.notice(waiting, `${waiting.error} После исправления выполните ocw resume; задачи сохранены в очереди.`);
      this.sessions?.finished(task.id, attempt.number);
      return;
    }
    // Автоповтор — только если повтор безопасен: без инструментов агента и без зацикливания
    const pilotAttempt = attempt.pilot === true || Boolean(attempt.ordinaryAdmission);
    if (attempt.ordinaryAdmission && !result.ok) {
      const project = this.config.projects[task.project];
      const profile = validatedOrdinaryProfile(task.project, project, this.config);
      const route = profile && this.ordinaryRouteState(profile);
      if (route) this.dispatchProbes?.set(route.cacheKey, { value: false, at: Date.now() });
    }
    if (attempt.pilot && !result.ok && result.network?.status === 429) {
      this.freellm.failed = true;
      this.freellm.error = 'FreeLLMAPI 429: превышен лимит, следующий запуск отложен';
      this.freellm.cooldownUntil =
        Date.now() + Math.max(freellmapiCooldownMs, this.config.freellmapiCooldownMs ?? 0, result.retryAfterMs ?? 0);
    }
    const loop = result.ok ? { detected: false } : this.detectLoop(updated);
    // Сетевой сбой после старта агента — не повтор попытки, а продолжение той же сессии (как retry --resume):
    // агент сверит уже сделанное и закончит оставшееся. Заграждения те же: maxAttempts и зацикливание.
    let recovery = null;
    let recoveryDenied = requestedContinuation && !safeNetworkRecovery;
    if (
      safeNetworkRecovery &&
      !result.ok &&
      !pilotAttempt &&
      !loop.detected &&
      result.resumeable === true &&
      result.sessionId &&
      retries + 1 < this.config.maxAttempts
    ) {
      try {
        const identity = this.automaticRecoveryIdentity(task, attempt);
        recovery = await recoverAttempt(this.config.projects[task.project], attempt, this.config, identity);
        // Продолжение после ложной блокировки: следующая попытка получит в промпте факты самопроверки
        // и прямое указание выполнить стендовый инструмент, а не повторять заявление.
        recovery.queueId = identity.queueId;
        recovery.generation = identity.generation;
        recovery.note = result.falseBlocker ? 'false-blocker' : 'verified-stream';
        recovery.expectedModel = attempt.model;
      } catch (e) {
        recoveryDenied = true;
        appendJournal(attempt.dir, {
          stage: 'resume',
          event: 'schedule',
          status: 'error',
          detail: `продолжение отклонено, требуется ручная сверка: ${e.message}`,
          attempt: attempt.number,
          error: { message: e.message },
        });
      }
    }
    const resume = !!recovery;
    const retry =
      !result.ok &&
      !pilotAttempt &&
      !resume &&
      !recoveryDenied &&
      result.retryable &&
      (!this.agentStarted(attempt, result) || (result.toolUsed === false && !result.resumeable)) &&
      !loop.detected &&
      retries + 1 < this.config.maxAttempts;
    // Сеть недоступна: повтор не назначается сразу — задача ждёт возврата сети, счётчик попыток не растёт.
    // Сеть на стенде пропадает и возвращается: её надо дождаться, а не сжигать лимит попыток впустую.
    // Сетевой сбой ждёт сеть даже когда продолжение сессии невозможно (нет сессии) и автоповтор не применим —
    // иначе задача падает в failed вместо ожидания возврата сети. Но если попыток больше нет — окончательный сбой.
    const networkError = !result.ok && result.network && isNetworkFailure(result.network);
    const canAttemptMore = retries + 1 < this.config.maxAttempts;
    const waitNetwork =
      !recoveryDenied &&
      !result.ok &&
      !pilotAttempt &&
      !loop.detected &&
      (resume || retry || (networkError && !routeFault && !claimOutcomeUncertain && canAttemptMore)) &&
      !(await this.networkUp());
    const delay = retryDelay(this.config, retries, result.retryAfterMs ?? 0);
    const sameTier =
      retry &&
      !crashed &&
      planNvidiaSameTierRetry({
        task,
        attempt,
        result,
        disposition: 'fresh-retry',
        modelSource: this.config.modelSource,
        requestedTier: this.config.modelTier,
        availability: this.availability.records,
        retryConfig: this.config,
        random: () => 0,
      });
    // A provider 429 without trusted model scope keeps the existing normal retry
    // policy and full Retry-After; it must not arm a model change.
    const nvidiaFailover =
      sameTier && sameTier.action !== 'unchanged' && sameTier.reason !== 'provider-rate-limit'
        ? {
            generation: task.queueGeneration,
            attempt: attempt.number,
            fromModel: attempt.model,
            retries,
            tier: this.config.modelTier,
          }
        : null;
    // Ожидание сети: пауза растёт с числом погасших попыток (счётчик retryCount при ожидании заморожен)
    const waitDelay = retryDelay(this.config, Math.min(task.attempts.length, 10), 0);
    const waitingForSameTier = nvidiaFailover && sameTier.action === 'hold';
    const final = this.store.update(task.id, {
      status: result.ok
        ? 'completed'
        : waitNetwork || waitingForSameTier
          ? 'blocked'
          : resume || retry
            ? 'pending'
            : 'failed',
      attempts: updated.attempts,
      result: updated.result,
      recovery: resume ? recovery : null,
      automaticResumeFrom: resume ? attempt.number : null,
      nvidiaFailover,
      error: result.ok
        ? null
        : recoveryDenied
          ? 'Продолжение отклонено: требуется ручная сверка попытки и доставки'
          : waitNetwork
            ? `Ожидание сети: ${failureText(result.network) || String(result.error ?? '').slice(0, 200)}`
            : waitingForSameTier
              ? 'Ожидание свежей проверки резерва NVIDIA того же тира'
              : (updated.error ?? 'Попытка завершилась ошибкой'),
      finishedAt: result.ok || waitNetwork || resume || retry ? null : Date.now(),
      retryCount: waitNetwork ? retries : resume || retry ? retries + 1 : retries,
      notBefore: waitNetwork
        ? Date.now() + Math.max(waitDelay, result.retryAfterMs ?? 0)
        : resume || retry
          ? Date.now() + delay
          : 0,
      waitNetwork,
      loop: loop.detected ? loop : null,
    });
    if (resume) {
      appendJournal(attempt.dir, {
        stage: 'resume',
        event: 'schedule',
        status: 'info',
        detail: `сетевой сбой — продолжение сессии ${recovery.sessionId} в попытке ${attempt.number + 1}`,
        attempt: attempt.number,
      });
    }
    if (waitNetwork) {
      appendJournal(attempt.dir, {
        stage: 'network',
        event: 'wait',
        status: 'info',
        detail: `сеть недоступна — повтор после возврата сети, лимит попыток не расходуется: ${
          failureText(result.network) || String(result.error ?? '').slice(0, 120)
        }`,
        attempt: attempt.number,
      });
    }
    if (loop.detected) {
      const file = this.saveLoopSnapshot(final, attempt, loop);
      this.notice(
        final,
        `Очередь воркера: обнаружен повтор одного шага без прогресса — ${loop.reason}. Снимок: ${file}. Повтор требует явного --force.`,
      );
    }
    // Автоповтор, автопродолжение и ожидание сети остаются в очереди; окончательный сбой — дроп:
    // задача возвращается в «Надо» (release), независимо от того, начал ли агент работу
    if (claimOutcomeUncertain) {
      appendJournal(attempt.dir, {
        stage: 'tracker',
        event: 'claim-outcome-unknown',
        status: 'error',
        detail: 'Ответ на запись потерян; перед повтором или снятием задачи проверьте состояние трекера',
        attempt: attempt.number,
      });
    }
    if (!result.ok && !resume && !retry && !waitNetwork && !claimOutcomeUncertain && !recoveryDenied) {
      this.trackOutcome(final, this.agentStarted(attempt, result), { dropped: true });
      await this.afterFailure(final, attempt);
    }
    // Успешная попытка: очередь ничего не меняет в трекере сама, но молчание агента о книге учёта
    // не должно остаться незамеченным
    if (result.ok) {
      if (pilotAttempt) {
        const review = attempt.ordinaryAdmission ? null : result.pilotReviewDirectory;
        const snapshot =
          typeof review === 'string' &&
          /^pilot-review-[a-zA-Z0-9]+$/.test(review) &&
          fs.existsSync(path.join(attempt.dir, review));
        const detail = attempt.ordinaryAdmission
          ? attempt.ordinaryAdmission.profileId === BOUNDED_DOCS_PROFILE
            ? 'Подготовлен локальный Markdown для ручной проверки; публикации нет.'
            : 'Изолированный код: подготовлены локальные изменения, требуется ручная проверка; публикации нет.'
          : snapshot
            ? 'Пилот: локальная копия для ручной проверки. Задача в трекере не закрыта и публикации не было.'
            : 'Пилот: выполнение завершилось без подтверждённой локальной копии. Задача остаётся открытой.';
        appendJournal(attempt.dir, {
          stage: 'release',
          event: 'pilot-hold',
          status: snapshot ? 'info' : 'error',
          detail,
        });
        this.store.recordAttemptRelease(task.id, attempt.number, {
          ready: false,
          checks: 'not-run',
          delivery: 'pilot-hold',
          checkedAt: Date.now(),
        });
        this.notice(final, detail);
        this.sessions?.finished(task.id, attempt.number);
        return;
      }
      await this.verifyTrackerClosure(final, attempt);
      // attempt.result is not the runner payload. Keep execution and delivery in separate durable records.
      let receipt = this.store.attemptRelease(task.id, attempt.number);
      if (!receipt && !alreadyFinalized) {
        try {
          receipt = await this.releaseStage({ task, attempt, result, provider: attempt.provider });
        } catch {
          receipt = {
            ready: false,
            checks: 'not-run',
            delivery: 'blocked',
            reason: 'Не удалось подготовить выпуск.',
            checkedAt: Date.now(),
          };
        }
        receipt = this.store.recordAttemptRelease(task.id, attempt.number, receipt) ?? receipt;
        appendJournal(attempt.dir, {
          stage: 'release',
          event: receipt.delivery,
          status: receipt.ready ? 'ok' : 'error',
          detail: releaseFailureReason(receipt.failure) ?? receipt.reason ?? 'Проверки выпуска завершены.',
          attempt: attempt.number,
        });
        if (!receipt.ready) {
          const prior = this.store.get(final.id).notice;
          const outcome =
            receipt.delivery === 'git-confirmed' ? 'Git-доставка подтверждена' : 'доставка не подтверждена';
          const note = `Очередь воркера: выполнение попытки ${attempt.number} завершено, ${outcome}. ${releaseFailureReason(receipt.failure) ?? receipt.reason ?? ''}`;
          this.notice(final, prior ? `${prior}\n\n${note}` : note);
        } else {
          try {
            const next = await this.queueNext(task.devId);
            if (next)
              appendJournal(attempt.dir, {
                stage: 'tracker',
                event: 'queue-next',
                status: 'info',
                detail: `следующая задача #${next.devId} поставлена в очередь после успешного #${task.devId}`,
                attempt: attempt.number,
              });
          } catch (e) {
            this.error = `Постановка следующей задачи: ${e.message}`;
          }
        }
      }
    }
    // Итоговый транскрипт — на сервер сборки (любой исход, включая отмену и kill: runner в них не успевает)
    this.sessions?.finished(task.id, attempt.number);
  }
  /**
   * После успешной попытки агент сам закрывает dev-задачу: отчёт, пункты чек-листа, статус. Если попытка
   * завершилась, а задача в трекере всё ещё открытая, владельцу уходит заметка — очередь результат видела,
   * а закрытия нет, вместе со счётчиком неотмеченных пунктов. Статус воркер не меняет: авто-«готово»
   * при неотмеченном чек-листе — ложь (#467).
   */
  async verifyTrackerClosure(task, attempt) {
    if (!this.tracker) return;
    const dev = await this.devState(task.devId);
    if (!dev || dev.error) return;
    if (!['backlog', 'todo', 'queued', 'doing'].includes(dev.status)) return;
    const items =
      dev.checklist && dev.checklist.total > 0
        ? `, пункты чек-листа: ${dev.checklist.done} из ${dev.checklist.total}`
        : '';
    this.notice(
      task,
      `Очередь воркера: попытка ${attempt.number} завершилась, но dev-задача не закрыта агентом (статус «${dev.status}»${items}). ` +
        'Проверьте итог попытки (ocw diagnose, ocw diff), отметьте выполненное и закройте задачу или поставьте в очередь повторно.',
    );
  }
  /**
   * Поставить следующую задачу из списка трекера после указанной devId.
   * Используется для автоматической цепочки задач (например, пакет задач под EE Extras):
   * при успешном выполнении задачи ставится в очередь связанная или следующая по списку.
   */
  async queueNext(currentDevId) {
    if (!this.tracker) throw new Error('Трекер не настроен');
    const data = await this.tracker.request('GET', 'tasks?status=todo,queued,doing');
    const list = Array.isArray(data?.tasks) ? data.tasks : [];
    const idx = list.findIndex((t) => String(t.id ?? t.devId) === String(currentDevId));
    if (idx < 0 || idx >= list.length - 1) return null;
    const next = list[idx + 1];
    const nextDevId = next.id ?? next.devId;
    // Не ставим задачу, которая уже в очереди или выполняется воркером
    const mine = this.store.list().filter((x) => x.devId === nextDevId);
    if (mine.some((x) => ['pending', 'blocked', 'running'].includes(x.status))) return null;
    const queued = await this.tracker.queue(nextDevId, 'Следующая задача из цепочки');
    const card = queued?.task ?? next;
    const created = this.store.add(
      this.pullProjectName(),
      TrackerClient.taskText(next, this.tracker.siteUrl),
      card.queuedAt ?? null,
      card.queueGeneration ?? null,
    );
    appendJournal(this.store.get(created.id)?.attempts.at(-1)?.dir ?? '', {
      stage: 'tracker',
      event: 'queue-next',
      status: 'info',
      detail: `задача #${nextDevId} поставлена в очередь после #${currentDevId}`,
    });
    return { devId: nextDevId, queueId: created.id, title: next.title ?? null };
  }
  /**
   * Создать задачу-продолжение после родительской, закрытой с оговоркой (действие должен выполнить хост
   * или другой более уполномоченный исполнитель). Исходная задача считается выполненной; продолжение —
   * без исполнителя, статус «Надо», высокий приоритет. Обязательно создаётся при закрытии с оговоркой,
   * иначе работа считается недоделанной.
   */
  async createContinuation(parentDevId, followup) {
    if (!this.tracker) throw new Error('Трекер не настроен');
    const { task: parent } = await this.tracker.request('GET', `tasks/${parentDevId}`);
    if (!parent) throw new Error(`Не удалось прочитать родительскую задачу #${parentDevId}`);
    const title = `Продолжение #${parentDevId} «${parent.title || ''}»`;
    const body =
      (followup || 'Требуется действие хоста или другого более уполномоченного исполнителя.') +
      `\n\nИсходная задача #${parentDevId} считается выполненной. Продолжение создано по инструкции #650 «Воркер: инструкции».`;
    const created = await this.tracker.create({
      title,
      body,
      kind: parent.kind ?? 'feature',
      area: parent.area ?? null,
      status: 'todo',
      priority: 3,
      assignee: null,
      branch: null,
      note: `Продолжение задачи #${parentDevId} — исполнитель пустой, статус «Надо», приоритет высокий`,
      by: this.config.agentName,
    });
    const contId = created.task?.id ?? created.id ?? null;
    if (contId) {
      await this.tracker.note(parentDevId, `Создано продолжение задачи #${contId} — ${title}`);
    }
    return { parentDevId, continuation: contId, title };
  }
  /**
   * Общая последовательная стадия выпуска (doc:90, «Изоляция, захват и выпуск»).
   * Принимает результат попытки, сверяет свежий main, проверяет, что работа ведётся
   * поверх свежего main, сверяет коммиты и повторяет проверки в worktree.
   * При наличии коммитов доставляет по политике профиля и отдельно подтверждает origin/main.
   * Основная копия общая у обоих слотов, поэтому стадия идёт под тем же замком, что и
   * подготовка запуска в раннере (workspaces.mjs): иначе npm ci одного слота выбивает
   * node_modules под lint/prettier/tsc другого, а два git fetch делят один ref.
   */
  async releaseOriginFingerprint(repo) {
    const options = { cwd: repo, timeout: 5000 };
    const read = (await run('git', ['remote', 'get-url', '--all', 'origin'], options)).stdout.trim();
    const write = (await run('git', ['remote', 'get-url', '--push', '--all', 'origin'], options)).stdout.trim();
    if (!read || read.includes('\n') || read !== write) throw new Error('Адреса чтения и записи origin не совпадают');
    return createHash('sha256')
      .update(fs.realpathSync(repo) + '\0' + read)
      .digest('hex');
  }
  async readReleaseRef(repo, ref) {
    if (ref !== 'refs/heads/main') throw new Error('Неизвестный ref выпуска');
    return (await run('git', ['ls-remote', '--exit-code', 'origin', ref], { cwd: repo, timeout: 8000 })).stdout.trim();
  }
  /** An interrupted release is only observed. There is deliberately no push, deploy, or model replay here. */
  async recoverDeliveryIntents() {
    for (const { taskId, number, intent } of this.store.pendingAttemptRelease()) {
      const project = this.config.projects[intent.project];
      const receipt = {
        ready: false,
        checks: 'passed',
        delivery: 'verification-failed',
        checkedAt: Date.now(),
        reason: 'Исход прерванной доставки не подтверждён; автоматического повтора не было.',
      };
      try {
        if (
          project &&
          (await this.releaseOriginFingerprint(project.repo)) === intent.originFingerprint &&
          (await this.readReleaseRef(project.repo, intent.ref)) === `${intent.commit}\t${intent.ref}`
        )
          Object.assign(receipt, {
            ready: !intent.siteDeployRequested,
            delivery: intent.siteDeployRequested ? 'deploy-unknown' : 'pushed',
            ref: intent.ref,
            commit: intent.commit,
            reason: intent.siteDeployRequested
              ? 'Коммит подтверждён чтением Git, но исход деплоя после перезапуска неизвестен; автоматического повтора не было.'
              : 'Доставка восстановлена чтением точного origin/main; повторного push не было.',
          });
      } catch {
        // Unreachable is not a negative delivery proof. Leave an explicit uncertainty receipt.
      }
      this.store.recordAttemptRelease(taskId, number, receipt);
    }
  }
  /** A removed worktree cannot be re-released. Observe exact committed Git delivery only. */
  async observeReleaseWithoutWorktree(repo, commits) {
    const ref = 'refs/heads/main';
    const options = {
      cwd: repo,
      timeout: 8000,
      allowFailure: true,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
    };
    try {
      await this.releaseOriginFingerprint(repo);
      const reported = (await this.readReleaseRef(repo, ref)).split('\t');
      const [head, observedRef] = reported;
      if (reported.length !== 2 || observedRef !== ref || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
        return { status: 'unverified' };
      const objectIsCommit = async (hash) => {
        const result = await run('git', ['cat-file', '-t', hash], options);
        return result.code === 0 && result.stdout.trim() === 'commit';
      };
      if (!(await objectIsCommit(head))) {
        const fetch = await run('git', ['fetch', '--no-tags', 'origin', ref], { ...options, timeout: 20000 });
        if (fetch.code !== 0 || !(await objectIsCommit(head))) return { status: 'unverified' };
      }
      for (const hash of commits) {
        if (!(await objectIsCommit(hash))) return { status: 'unverified' };
        const ancestor = await run('git', ['merge-base', '--is-ancestor', hash, head], options);
        if (ancestor.timedOut || (ancestor.code !== 0 && ancestor.code !== 1)) return { status: 'unverified' };
        if (ancestor.code === 1) return { status: 'absent' };
      }
      if ((await this.readReleaseRef(repo, ref)) !== `${head}\t${ref}`) return { status: 'unverified' };
      return { status: 'present', head, ref };
    } catch {
      return { status: 'unverified' };
    }
  }
  async releaseStage({ task, attempt, result = attempt.result, provider }) {
    const receipt = (checks, delivery, reason, extra = {}) => ({
      ready: ['not-requested', 'pushed', 'deployed'].includes(delivery),
      checks,
      delivery,
      reason,
      checkedAt: Date.now(),
      ...extra,
    });
    if (attempt.pilot || attempt.ordinaryAdmission)
      return receipt('not-run', 'pilot-hold', 'Пилот оставляет только локальный результат.');
    if (!result?.ok) return receipt('not-run', 'blocked', 'Попытка не завершена успешно.');
    const project = this.config.projects[task.project];
    if (!project) return receipt('not-run', 'blocked', 'Неизвестный project.');
    const { repo } = project;
    const { worktree } = attempt;
    const branch = attempt.branch ?? result.branch ?? null;
    if (!Array.isArray(result.commits) || result.commits.some((hash) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)))
      return receipt('not-run', 'blocked', 'Результат попытки не содержит проверяемого списка коммитов.');
    const { commits } = result;
    if (!commits.length && (!worktree || !fs.existsSync(worktree)))
      return receipt('not-run', 'not-requested', 'Выпуск не требовался: в попытке нет коммитов и worktree недоступен.');
    return this.serialRelease(() =>
      withMainCloneLock(
        repo,
        async () => {
          const observeMissingWorktree = async () => {
            const observed = await this.observeReleaseWithoutWorktree(repo, commits);
            if (observed.status === 'present')
              return receipt(
                'not-run',
                'git-confirmed',
                'Рабочая копия отсутствует. Все коммиты подтверждены в origin/main; проверки выпуска и деплой не подтверждены. Повторной отправки не было.',
                { commit: observed.head, ref: observed.ref },
              );
            return receipt(
              'not-run',
              'blocked',
              observed.status === 'absent'
                ? 'Рабочая копия отсутствует, и не все коммиты есть в origin/main. Повторной отправки не было.'
                : 'Рабочая копия отсутствует; не удалось подтвердить коммиты в origin/main. Повторной отправки не было.',
            );
          };
          if (commits.length && (!worktree || !fs.existsSync(worktree))) return observeMissingWorktree();
          try {
            await git(repo, 'fetch', 'origin', 'main');
          } catch {
            return receipt('not-run', 'blocked', 'Не удалось обновить origin/main перед проверками выпуска.');
          }
          const base = (await git(repo, 'rev-parse', 'origin/main')).stdout.trim();
          let source;
          try {
            source = (await git(worktree, 'rev-parse', '--verify', 'HEAD')).stdout.trim();
          } catch {
            if (commits.length && (!worktree || !fs.existsSync(worktree))) return observeMissingWorktree();
            return receipt('not-run', 'blocked', 'Не удалось прочитать HEAD рабочей копии перед проверками выпуска.');
          }
          if ((await git(worktree, 'status', '--porcelain', '--untracked-files=all')).stdout.trim())
            return receipt('not-run', 'blocked', 'В рабочей копии есть несохранённые изменения; выпуск не начинался.');
          if (commits.length && (await git(repo, 'branch', '--show-current')).stdout.trim() !== 'main')
            return receipt('not-run', 'blocked', 'Основной клон не на main; выпуск не начинался.');
          if (commits.length && (await git(repo, 'rev-parse', 'HEAD')).stdout.trim() !== base)
            return receipt(
              'not-run',
              'blocked',
              'Локальный main не совпадает с origin/main; повторная отправка запрещена.',
            );
          const ancestor = await run('git', ['merge-base', '--is-ancestor', base, source], {
            cwd: worktree,
            allowFailure: true,
          });
          if (commits.length && ancestor.code !== 0)
            return receipt('not-run', 'blocked', 'Работа не поверх свежего main: требуется перебазирование.');
          const changed = (await git(worktree, 'diff', '--name-only', base, source)).stdout
            .trim()
            .split('\n')
            .filter(Boolean);
          const observedCommits = (await git(worktree, 'log', '--format=%H', `${base}..${source}`)).stdout
            .trim()
            .split('\n')
            .filter(Boolean);
          if (commits.length !== observedCommits.length || commits.some((hash, i) => hash !== observedCommits[i]))
            return receipt('not-run', 'blocked', 'Фактические коммиты worktree не совпали с результатом попытки.');
          const profile = projectProfile(task.project, project);
          if (commits.length && profile === 'site' && project.autoDeploySite !== true && project.autoPushMain !== true)
            return receipt('not-run', 'site-hold', 'Автовыпуск сайта не включён; Git push и деплоя не было.');
          if (commits.length && profile !== 'site' && project.autoPushMain !== true)
            return receipt(
              'not-run',
              'push-hold',
              'Автоматическая отправка main не включена для проекта; Git push не выполнялся.',
            );
          if (!commits.length)
            return receipt('not-run', 'not-requested', 'Выпуск не требовался: в попытке нет коммитов.', {
              base,
              provider,
            });
          let checks;
          try {
            checks = projectChecks(task.project, project, worktree, changed);
          } catch {
            return receipt('failed', 'blocked', 'Не удалось подготовить проверки выпуска; доставки не было.', {
              failure: { stage: 'check-plan', class: 'invalid-plan', code: null },
            });
          }
          const failure = await runReleaseChecks(checks, worktree);
          if (failure)
            return receipt('failed', 'blocked', releaseFailureReason(failure), {
              failure,
            });
          if (typeof branch !== 'string' || (await git(worktree, 'branch', '--show-current')).stdout.trim() !== branch)
            return receipt('passed', 'blocked', 'Ветка выпуска не совпадает с зарегистрированным worktree.');
          try {
            await run('git', ['merge', '--no-ff', source], { cwd: repo, timeout: 120000 });
          } catch {
            return receipt('passed', 'blocked', 'Не удалось слить ветку; отправка не начиналась.');
          }
          const candidate = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
          const ref = 'refs/heads/main';
          const originFingerprint = await this.releaseOriginFingerprint(repo);
          if (
            !this.store.recordAttemptReleaseIntent(task.id, attempt.number, {
              project: task.project,
              commit: candidate,
              ref,
              originFingerprint,
              siteDeployRequested: profile === 'site' && project.autoDeploySite === true,
              preparedAt: Date.now(),
            })
          )
            return receipt(
              'passed',
              'blocked',
              'Не подтверждена новая запись намерения доставки; повторной отправки не было.',
            );
          try {
            await run('git', ['push', 'origin', `${candidate}:${ref}`], { cwd: repo, timeout: 120000 });
          } catch {
            return receipt(
              'passed',
              'push-failed',
              'Отправка origin/main завершилась ошибкой; доставка не подтверждена.',
            );
          }
          let observed;
          try {
            observed = await this.readReleaseRef(repo, ref);
          } catch {
            return receipt(
              'passed',
              'verification-failed',
              'Отправка завершилась, но прочитать origin/main не удалось.',
            );
          }
          if (observed !== `${candidate}\t${ref}`)
            return receipt(
              'passed',
              'verification-failed',
              'Прочитанный origin/main не совпал с отправленным коммитом.',
            );
          const verified = { ref, commit: candidate, base, provider };
          if (profile !== 'site' || project.autoDeploySite !== true)
            return receipt('passed', 'pushed', 'Коммит подтверждён чтением origin/main.', verified);
          try {
            await runScoped('npm', ['run', 'deploy:site'], { cwd: repo, timeout: 600000 });
          } catch {
            return receipt(
              'passed',
              'deploy-failed',
              'Коммит подтверждён в origin/main, но деплой сайта завершился ошибкой.',
              verified,
            );
          }
          return receipt(
            'passed',
            'deployed',
            'Коммит подтверждён в origin/main; команда деплоя завершилась успешно.',
            verified,
          );
        },
        {
          timeoutMs: 3600000,
          onWait: () =>
            appendJournal(attempt.dir, {
              stage: 'release',
              event: 'lock',
              status: 'info',
              detail: 'основная копия занята другим слотом или подготовкой запуска — жду',
              attempt: attempt.number,
            }),
        },
      ),
    );
  }
  /** Последствия сбоя: снимок зацикливания уже сохранён, уведомление уходит при следующем такте трекера. */
  async afterFailure(task, attempt) {
    if (!task.loop?.detected) return;
    appendJournal(attempt.dir, {
      stage: 'worker',
      event: 'loop',
      status: 'error',
      detail: task.loop.reason ?? task.loop.signature ?? 'повтор шага без прогресса',
      attempt: attempt.number,
      error: { message: task.loop.reason ?? 'повтор шага без прогресса' },
    });
  }
  /** Состояние dev-задачи трекера: статус, исполнитель, ветка, счётчик чек-листа. */
  async devState(devId) {
    if (!this.tracker) return null;
    try {
      const { task } = await this.tracker.request('GET', `tasks/${devId}`);
      const items = Array.isArray(task?.checklist) ? task.checklist : null;
      return {
        id: task?.id ?? devId,
        status: task?.status ?? null,
        assignee: task?.assignee ?? null,
        branch: task?.branch ?? null,
        title: task?.title ?? null,
        updatedAt: task?.updatedAt ?? null,
        checklist: items ? { done: items.filter((i) => i?.done).length, total: items.length } : null,
        url: `${this.tracker.siteUrl}?task=${devId}`,
      };
    } catch (e) {
      return { id: devId, error: e.message };
    }
  }
  /** След позднего результата после старой ложной финализации: только метаданные, без принятия или выпуска. */
  lateResultEvidence(task, attempt, record) {
    if (
      record?.outcome !== 'failed' ||
      record.result?.error !== 'Попытка прервана без результата (systemd: неизвестно)' ||
      !Number.isFinite(record.finalizedAt)
    )
      return null;
    let fd;
    try {
      fd = fs.openSync(path.join(attempt.dir, 'result.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 256 * 1024 || stat.mtimeMs <= record.finalizedAt) return null;
      const buffer = Buffer.alloc(stat.size + 1);
      const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (n !== stat.size) return null;
      const bytes = buffer.subarray(0, n);
      const result = JSON.parse(bytes.toString('utf8'));
      if (
        typeof result?.ok !== 'boolean' ||
        !Number.isFinite(result.finishedAt) ||
        result.finishedAt <= record.finalizedAt
      )
        return null;
      const provenance = result.provenance;
      if (provenance && (provenance.queueId !== task.id || provenance.attemptNumber !== attempt.number)) return null;
      return {
        provenance: provenance ? 'attempt-identity' : 'legacy-path-only',
        outcome: result.ok ? 'completed' : 'failed',
        finishedAt: result.finishedAt,
        digest: createHash('sha256').update(bytes).digest('hex'),
        adopted: false,
      };
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /**
   * Диагностика задачи: все попытки с причинами, последний полезный шаг, активная команда, длительность,
   * проверяемые артефакты, состояние dev-задачи, повтор шага без прогресса и связанные worktree.
   */
  async diagnose(id) {
    const task = this.store.get(id);
    const stored = this.store.attemptResults(id);
    const attempts = [];
    for (const attempt of task.attempts) {
      const journal = readJournal(attempt.dir, { limit: 0 });
      const tools = readTools(attempt.dir, { limit: 50 });
      const record = stored.find((r) => r.number === attempt.number) ?? null;
      const progress = readProgress(attempt.dir);
      const network = journal.filter((e) => e.stage === 'network' || e.error?.endpoint).at(-1) ?? null;
      attempts.push({
        number: attempt.number,
        unit: attempt.unit,
        branch: attempt.branch,
        worktree: attempt.worktree,
        startedAt: attempt.startedAt ?? null,
        finishedAt: attempt.finishedAt ?? null,
        durationMs: attempt.startedAt && attempt.finishedAt ? attempt.finishedAt - attempt.startedAt : null,
        activeMs: Math.round(attempt.activeMs ?? 0),
        outcome: attempt.outcome ?? record?.outcome ?? null,
        reason: attempt.reason ?? record?.reason ?? null,
        error: attempt.error ?? record?.result?.error ?? null,
        result: record?.result ?? null,
        release: this.store.attemptRelease(task.id, attempt.number),
        lateResultEvidence: this.lateResultEvidence(task, attempt, record),
        steps: progress?.steps ?? null,
        toolCalls: progress?.toolCalls ?? null,
        sessionId: progress?.sessionId ?? record?.result?.sessionId ?? null,
        lastUsefulStep: lastUsefulStep(journal),
        lastTool: tools.at(-1) ?? null,
        network: network?.error ?? record?.result?.network ?? null,
        artifacts: artifactList(attempt.dir),
        recovery: attempt.recovery ?? null,
        cleanup: attempt.cleanup ?? null,
        journal: journal.slice(-40),
      });
    }
    const loop = this.detectLoop(task);
    const running = attempts.find((a) => a.outcome === 'running' || a.outcome === null);
    let command = null;
    if (running) {
      command = await this.activeCommand(running.unit);
    }
    const worktrees = await relatedWorktrees(this.config.projects);
    return {
      task: {
        id: task.id,
        devId: task.devId,
        project: task.project,
        status: task.status,
        error: task.error ?? null,
        result: task.result ?? null,
        loop: task.loop ?? null,
        createdAt: task.createdAt ?? null,
        startedAt: task.startedAt ?? null,
        finishedAt: task.finishedAt ?? null,
        cleanupError: task.cleanupError ?? null,
        trackerDisposition: task.trackerDisposition ?? null,
      },
      dev: await this.devState(task.devId),
      attempts,
      current: running ? { ...running, command } : null,
      loop,
      worktrees,
    };
  }
  /** Активная команда запущенной попытки: pid и командная строка из /proc. */
  async activeCommand(unit) {
    try {
      const state = await this.executor.inspect(unit);
      const pid = Number(state.ExecMainPID ?? 0);
      if (!pid) return null;
      let cmd = '';
      try {
        cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
      } catch {
        cmd = '';
      }
      return { unit, pid, command: cmd, state: state.ActiveState ?? null, subState: state.SubState ?? null };
    } catch {
      return null;
    }
  }
  /** Изменения попытки и связанные worktree: работа могла вестись в другом репозитории. */
  async diff(id, number = null) {
    const task = this.store.get(id);
    const attempt = number ? task.attempts[Number(number) - 1] : task.attempts.at(-1);
    const project = this.config.projects[task.project];
    const own = attempt?.worktree && fs.existsSync(attempt.worktree) ? await diffSummary(attempt.worktree) : null;
    return {
      task: { id: task.id, devId: task.devId, status: task.status },
      attempt: attempt ? { number: attempt.number, branch: attempt.branch, worktree: attempt.worktree } : null,
      project: project?.repo ?? null,
      summary: own,
      worktrees: await relatedWorktrees(this.config.projects),
    };
  }
  /** Экспорт артефактов попытки: файл отдаётся пользователю, закрытый каталог трогать не нужно. */
  async export(id, number = null, { out = null, includeArchive = false } = {}) {
    const task = this.store.get(id);
    const attempt = number ? task.attempts[Number(number) - 1] : task.attempts.at(-1);
    if (!attempt) throw new Error('Нет такой попытки');
    const target = out ?? path.join(attempt.dir, `export-${attempt.number}.tar.gz`);
    const file = await exportAttempt(attempt.dir, target, { includeArchive });
    return { attempt: attempt.number, ...file };
  }
  /** Восстановление worktree отменённой попытки из её архива — тем же кодом, что и отмена. */
  async restore(id, number = null) {
    const task = this.store.get(id);
    const index = number ? Number(number) - 1 : task.attempts.length - 1;
    const attempt = task.attempts[index];
    if (!attempt) throw new Error('Нет такой попытки');
    const project = this.config.projects[task.project];
    const restored = await restoreCancelledAttempt(project, attempt);
    task.attempts[index] = { ...attempt, restored: { ...restored, at: Date.now() } };
    this.store.update(id, { attempts: task.attempts });
    appendJournal(attempt.dir, {
      stage: 'resume',
      event: 'restore',
      status: 'ok',
      detail: `worktree восстановлен из архива отмены: ${restored.worktree}`,
    });
    return { attempt: attempt.number, ...restored };
  }
  dispatchProbe(key, ttlMs, runProbe) {
    this.dispatchProbes ??= new Map();
    const old = this.dispatchProbes.get(key) ?? { at: 0, value: null, pending: null };
    if (Date.now() - old.at < ttlMs) return old.value;
    if (!old.pending) {
      this.dispatchProbes.set(key, old);
      old.pending = Promise.resolve()
        .then(runProbe)
        .then(
          (value) => {
            old.value = value;
            old.at = Date.now();
          },
          () => {
            old.value = null;
            old.at = Date.now();
          },
        )
        .finally(() => {
          old.pending = null;
        });
    }
    return null;
  }

  pollApprovedAnalytics(now = Date.now()) {
    if (this.stopping || this._analyticsPulse || now < (this._analyticsNextAt ?? 0)) return;
    this._analyticsNextAt = now + 60_000;
    this._analyticsPulse = this.analytics
      .drainOutbox({ limit: 50, now })
      .catch(() => {
        this.log('analytika: локальная очистка или доставка недоступна');
      })
      .finally(() => {
        this._analyticsPulse = null;
      });
  }

  tick() {
    const isolatedCanary = isolatedCanaries.get(this);
    if (isolatedCanary) return this.serial(() => (this.stopping ? undefined : isolatedCanary.tick()));
    if (
      this.config?.ordinaryTaskService?.observeOnly ||
      (this.config?.ordinaryTaskService?.engineering && !this.supervisedRuntime)
    )
      return this.serial(() => undefined);
    this.pollApprovedAnalytics(); // Independent of queue pause/dispatch; never waits on the receiver.
    // Проверка версии Open Code CLI — своим шагом: цикл воркера от неё не зависит.
    this._opencodeVersionCheck ??= this.checkOpencodeVersion()
      .catch((e) => console.error(`Ошибка проверки версии Open Code CLI: ${e.message}`))
      .finally(() => {
        this._opencodeVersionCheck = null;
      });
    return this.serial(async () => {
      if (this.stopping) return;
      for (const row of this.store.list()) {
        for (const attempt of row.attempts ?? []) {
          if (this.store.attemptResult(row.id, attempt.number))
            await this.trustedUnits.cleanup(row, attempt, this.executor).catch(() => false);
        }
      }
      this.error = null;
      try {
        await this.flushTracker();
      } catch (e) {
        this.error = e.message;
      }
      try {
        const snapshot = this.sensor();
        let mode = classifyResources(snapshot, this.config, this.sample.mode);
        // Восстановление должно держаться settleMs до снятия ограничений.
        if (mode === 'normal' && ['pressure', 'critical'].includes(this.sample.mode)) {
          this.recoverySince ||= Date.now();
          if (Date.now() - this.recoverySince < this.config.settleMs) mode = 'pressure';
        } else this.recoverySince = 0;
        this.sample = { ...snapshot, mode, reason: memoryPolicy({ ...snapshot, mode }, this.config, 0).reason };
        if (mode === 'normal') this.normalSince ||= Date.now();
        else this.normalSince = 0;
        if (mode === 'critical') this.criticalSince ||= Date.now();
        else this.criticalSince = 0;
      } catch (e) {
        this.recoverySince = 0;
        this.sample = { ...this.sample, mode: 'critical', error: e.message, reason: e.message };
        this.error = e.message;
        this.normalSince = 0;
        this.criticalSince ||= Date.now();
      }
      if (this.supervisedRuntime) return this.supervisedRuntime.tick();
      const tasks = this.store.list();
      for (const task of tasks.filter(
        (t) => t.cancelRequested && t.status !== 'cancelled' && (t.status === 'running' || !t.cleanupError),
      )) {
        try {
          await this.cancelTask(task.id);
        } catch (e) {
          this.error = e.message;
          return;
        }
      }
      // Примирение живых running-задач, затем освобождение зависших назначений (без дублей).
      for (const task of this.store.list().filter((t) => t.status === 'running')) await this.reconcile(task);
      const running = this.store.list().filter((t) => t.status === 'running');
      const liveUnits = running.map((t) => t.attempts.at(-1)?.unit).filter(Boolean);
      this.store.reconcileAssignments({ liveUnits });
      // Истечение резервов и высвобождение зависших резервов не running-задач без результата (crash recovery).
      this.store.expireReservations(Date.now());
      const liveAttempts = running
        .map((t) => {
          const a = t.attempts.at(-1);
          return a ? `${t.id}#${a.number}` : null;
        })
        .filter(Boolean);
      this.store.reconcileReservations({ liveAttempts });
      // Доступность моделей политики обновляем и на паузе: её видно на сайте и в /model.
      try {
        void this.ensureAvailability().catch((e) => {
          this.availability.error = e?.message || this.availability.error;
        });
      } catch (e) {
        this.availability.error = e?.message || this.availability.error;
      }
      await this.recoverDeliveryIntents();
      if (this.store.paused()) return;
      if (this._speedProbeRunning) {
        this.cancelSpeedProbe();
        return; // Обработка новой задачи продолжится после остановки ручного зонда.
      }
      const freellmapiEnabled = Boolean(this.config.freellmapiEnabled);
      if (!freellmapiEnabled) {
        if (this.executorPaused('main')) return;
        // Старая логика: один NVIDIA-слот, обратная совместимость.
        // Пока задача выполняется, следующую не берём: иначе каждый тик запускает ещё одну
        // и очередь из нескольких задач уходит в параллельный запуск (слот здесь не проверялся).
        if (this.store.list().some((t) => t.status === 'running')) return;
        // Порядок берём свежий: пересортировка на сайте должна дойти до запуска.
        if (this.tracker && Date.now() - (this.queueOrderAt ?? 0) >= this.config.queueOrderTtlMs) {
          try {
            this.refreshQueueOrder(await this.tracker.queued());
          } catch (e) {
            this.error = `Очередь трекера недоступна: ${e.message}`;
          }
        }
        const next = await this.nextReady();
        if (!next) return;
        let reason = null;
        if (this.sample.mode !== 'normal' || Date.now() - this.normalSince < this.config.settleMs)
          reason = 'Ожидание свободных ресурсов';
        else if (next.waitNetwork && !(await this.networkUp())) reason = next.error ?? 'Ожидание возврата сети';
        else if (!(await this.providerReady())) reason = 'Нужно настроить модель и ключ провайдера OpenCode';
        else {
          const retryDecision = this.nvidiaAdmissionDecision(next);
          if (retryDecision) {
            if (retryDecision.action !== 'retry') reason = 'Ожидание свежей проверки резерва NVIDIA того же тира';
          } else {
            const model = await this.ensureModel({ background: true });
            if (!model.ok) reason = model.error;
          }
        }
        if (reason) {
          if (this.config.modelTier && this.model.waiting && this.tracker && next.devId) {
            const detail = `Пауза выбора моделей тира ${this.config.modelTier}: ${this.model.selection?.detail ?? 'каталог недоступен'}`;
            if (next.modelNotice !== detail) {
              try {
                await this.tracker.note(next.devId, detail);
                this.store.update(next.id, { modelNotice: detail });
              } catch (e) {
                this.error = `Уведомление о паузе не доставлено: ${e.message}`;
              }
            }
          }
          if (next.status !== 'blocked' || next.error !== reason)
            this.store.update(next.id, { status: 'blocked', error: reason });
          return;
        }
        if (!this.nvidiaAdmissionDecision(next) && this.config.modelTier && this.tracker && next.devId) {
          const detail = [
            `Ведущий: ${this.model.selection?.detail ?? this.model.error}`,
            ...Object.entries(this.model.delegation ?? {}).map(
              ([tier, selection]) => `Исполнитель ${tier}: ${selection.detail}`,
            ),
          ].join('; ');
          if (next.modelNotice !== detail) {
            try {
              await this.tracker.note(next.devId, `Выбор модели worker: ${detail}`);
            } catch (e) {
              this.store.update(next.id, {
                status: 'blocked',
                error: `Уведомление о модели не доставлено: ${e.message}`,
              });
              return;
            }
            this.store.update(next.id, { modelNotice: detail });
          }
        }
        // Сеть вернулась к задаче, которая ждала её. Если задачу нельзя ни повторить,
        // ни продолжить сессию — возвращаем в «Надо», иначе она застрянет в ожидании сети.
        if (this.lostScheduledRecovery(next)) return;
        if (next.waitNetwork) {
          const lastAttempt = next.attempts.at(-1);
          const lastResult = lastAttempt ? (this.store.attemptResult(next.id, lastAttempt.number)?.result ?? {}) : {};
          const canResume = lastResult.resumeable === true && next.recovery?.sessionId === lastResult.sessionId;
          const canRetry = lastResult.retryable === true && next.retryCount < this.config.maxAttempts;
          if (!canResume && !canRetry) {
            this.finishNetworkWait(next);
            return;
          }
        }
        await this.launch(next);
        return;
      }
      const pilot = this.freellmPilotActive();
      // В двухслотовом режиме медленная недоступная модель не останавливает другой слот.
      // Пока собственной свежей проверки нет, слот не выбираем.
      const main = this.dispatchProbe(SLOT_NVIDIA, 30000, async () => {
        if (!(await this.providerReady())) return null;
        const model = await this.ensureModel({ background: true });
        if (model.ok && model.model) return { model: model.model };
        const marked = this.store
          .list()
          .find(
            (task) =>
              ['pending', 'blocked'].includes(task.status) && this.nvidiaAdmissionDecision(task)?.action === 'retry',
          );
        const backup = marked && this.nvidiaAdmissionDecision(marked);
        return backup ? { model: backup.model, failoverOnly: true } : null;
      });
      const free = this.dispatchProbe(
        SLOT_FREELLM,
        pilot ? Math.min(30000, this.config.freellmapiCheckMs) : 30000,
        async () => ((await this.freellmapiReady()) ? { model: this.freellm.model } : null),
      );
      const ollama = this.config.ollamaEnabled
        ? this.dispatchProbe(SLOT_OLLAMA, 30000, async () => (await this.ollamaReady()) || null)
        : null;
      const knownOrdinaryQuota = !this.providerQuotas().freellmapi.unknown;
      const ordinaryPending = this.store.list().filter((task) => {
        if (!['pending', 'blocked'].includes(task.status)) return false;
        const profile = this.ordinaryFreeCandidate(task);
        return Boolean(profile && knownOrdinaryQuota && this.ordinaryRouteAutoProbeAllowed(profile));
      });
      const ordinaryProfiles = new Map(
        ordinaryPending.map((task) => {
          const profile = this.ordinaryFreeCandidate(task);
          return [profile.route, profile];
        }),
      );
      for (const profile of ordinaryProfiles.values()) {
        const route = this.ordinaryRouteState(profile);
        if (route)
          this.dispatchProbe(route.cacheKey, 30000, () =>
            probeOrdinaryToolRoute({ url: this.config.freellmapiUrl, route: profile.route, key: route.key }),
          );
      }
      const ordinaryReady = [...ordinaryProfiles.values()].some((profile) => this.ordinaryRouteReady(profile));
      const legacyFreeReady =
        Boolean(free?.model) &&
        free.model === this.freellm.model &&
        !this.freellm.failed &&
        Date.now() >= (this.freellm.cooldownUntil ?? 0);
      const providers = [
        {
          name: SLOT_NVIDIA,
          enabled: true,
          key: true,
          ready: Boolean(main),
          slot: 0,
          catalog: main ? [nvidiaCatalogId(main.model)] : [],
        },
        {
          name: SLOT_FREELLM,
          enabled: true,
          key: Boolean(resolveFreellmapiKey(this.config, this.environment())),
          ready: ordinaryReady || legacyFreeReady,
          slot: 1,
          catalog: [...(this.freellm.candidates ?? [])],
          ...(pilot && {
            tier: this.config.freellmapiModelTier,
            exactModels: this.config.freellmapiModelAllowlist,
            pilotDevIds: this.config.freellmapiPilotDevIds,
          }),
        },
        ...(this.config.ollamaEnabled
          ? [
              {
                name: SLOT_OLLAMA,
                enabled: true,
                key: true, // Ollama на loopback работает без ключа
                ready: Boolean(ollama) && Boolean(this.ollama.model) && !this.ollama.failed,

                slot: 2,
                tier: this.config.ollamaModelTier,
                catalog: [...(this.ollama.candidates ?? [])],
              },
            ]
          : []),
      ];
      const queued = this.store.list();
      const networkReady =
        queued.some((task) => ['pending', 'blocked'].includes(task.status) && task.waitNetwork) &&
        this.dispatchProbe('network', 20000, async () => (await this.networkUp()) || null) === true;
      const busy = this.store._busyProviders();
      const freeProviders = providers.filter(
        (provider) =>
          provider.ready &&
          provider.key &&
          !busy.has(provider.slot) &&
          !this.executorPaused(this.executorId(provider.name)),
      );
      const quotas = this.providerQuotas();
      const dispatchOptions = (provider) => ({
        provider: provider.name,
        providers,
        legacyFreeReady,
        ...(provider.name === SLOT_FREELLM && (pilot || !quotas.freellmapi.unknown) && { quotas }),
      });
      const plan = await planReadyDispatch(freeProviders, (provider, excluded, excludedIds) =>
        this.nextReady({
          ...dispatchOptions(provider),
          dispatchOnly: true,
          networkReady,
          taskFilter: (task) =>
            task.id !== excluded &&
            !excludedIds?.has(task.id) &&
            (provider.name !== SLOT_NVIDIA ||
              (!main?.failoverOnly && !this.nvidiaAdmissionDecision(task)) ||
              this.nvidiaAdmissionDecision(task)?.action === 'retry') &&
            (provider.name !== SLOT_OLLAMA || Boolean(ollama)),
        }),
      );
      for (const { provider, selected: next } of plan) {
        let reason = null;
        if (this.sample.mode !== 'normal' || Date.now() - this.normalSince < this.config.settleMs)
          reason = 'Ожидание свободных ресурсов';
        if (reason) {
          if (next.task.status !== 'blocked' || next.task.error !== reason)
            this.store.update(next.task.id, { status: 'blocked', error: reason });
          continue;
        }
        // Сеть вернулась к задаче, которая ждала её. Если задачу нельзя ни повторить,
        // ни продолжить сессию — возвращаем в «Надо», иначе она застрянет в ожидании сети.
        if (this.lostScheduledRecovery(next.task)) continue;
        if (next.task.waitNetwork) {
          const lastAttempt = next.task.attempts.at(-1);
          const lastResult = lastAttempt
            ? (this.store.attemptResult(next.task.id, lastAttempt.number)?.result ?? {})
            : {};
          const canResume = lastResult.resumeable === true && next.task.recovery?.sessionId === lastResult.sessionId;
          const canRetry = lastResult.retryable === true && next.task.retryCount < this.config.maxAttempts;
          if (!canResume && !canRetry) {
            this.finishNetworkWait(next.task);
            continue;
          }
        }
        await this.launch(next.task, provider.name, { reason: next.pair?.reason ?? null });
      }
      // Сетевую подготовку зависимостей делаем после выдачи готовых задач.
      // Если готовых не было, прежний nextReady всё ещё может подготовить корень цепочки.
      if (
        !plan.length &&
        this.tracker &&
        this.sample.mode === 'normal' &&
        Date.now() - this.normalSince >= this.config.settleMs
      ) {
        for (const provider of freeProviders) {
          const root = await this.nextReady({
            ...dispatchOptions(provider),
            taskFilter: (task) =>
              !task.cancelRequested &&
              (!task.waitNetwork || networkReady) &&
              Object.hasOwn(this.config.projects, task.project),
          });
          if (root) break; // следующий быстрый тик перечитает и запустит корень
        }
      }
    });
  }
  async shutdown({ background = [], beforeStoreClose } = {}) {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopping = true;
    this.shutdownController?.abort();
    this.tracker?.stop?.();
    this.cancelSpeedProbe();
    this.analytics.stop();
    const sessionDrain = this.sessions?.stop();
    this.shutdownPromise = (async () => {
      // Callbacks ещё могут сохранять unknown/квитанции: SQLite закрывается только после drain.
      await Promise.allSettled([...background, sessionDrain]);
      await this._analyticsPulse;
      await this._modelCheckJobPromise;
      await this._modelCheckPromise;
      await this._availabilityCheckPromise;
      await this._opencodeVersionCheck;
      await this.mutating;
      await this.releaseChain;
      await this.snapshotPublication;
      await beforeStoreClose?.();
      await this.mutating;
      await this.releaseChain;
      await this.snapshotPublication;
      this.supervisedRuntime?.close();
      // Исполнение живёт в отдельных unit: остановка API не обрывает задачу.
      this.store.close();
    })();
    return this.shutdownPromise;
  }
}
