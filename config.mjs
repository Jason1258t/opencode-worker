import {
  validateNvidiaUnlimitedAdmission,
  validateSybilFreeAdmission,
  validateFreellmapiTaskBudgetAdmission,
} from './bounded-executor-admission.mjs';
import { validateTrackerPrivateRoute } from './tracker-private-route.mjs';
import { validateQuotaSources } from './trusted-quota.mjs';
import {
  validateScreenshotAccess,
  validateScreenshotApproval,
  validateScreenshotCanaryLimits,
} from './trusted-screenshot.mjs';
import { validatedOrdinaryProfile, validateBoundedFreellmapiRoutes } from './ordinary-execution.mjs';
import { pilotDocPath, pilotArtifactName } from './pilot-workspace.mjs';
import { projectProfile } from './project-profiles.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { catalogUrl, chatUrl } from './model.mjs';
import { VERSION_PATTERN } from './version.mjs';
import { validEngineeringRequestTimeout } from './src/common/index.mjs';

export const PILOT_MODEL = 'auto:ocworker-free';
export const isPilotRoute = (value) => value === PILOT_MODEL;

export const defaultConfigPath = () => process.env.OCW_CONFIG ?? path.join(os.homedir(), '.config/ocw/config.json');
export function loadConfig(file = defaultConfigPath()) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const config = {
    host: '127.0.0.1',
    port: 8790,
    strictDirectPanel: false,
    pollMs: 3000,
    /** Попытка + до трёх автоповторов: повторяется любая ошибка до внешних действий агента */
    maxAttempts: 4,
    retryBaseMs: 30000,
    retryMaxMs: 900000,
    timeoutMs: 43200000,
    idleTimeoutMs: 3600000,
    childIdleTimeoutMs: 600000,
    logMaxBytes: 32 * 1024 * 1024,
    // Старые memoryHigh/memoryMax больше не задают постоянный потолок исполнения.
    memoryIdleTimeoutMs: 300000,
    memoryIdleAutoResume: false,
    memorySwapMax: '256M',
    cpuQuota: '400%',
    busyCpuQuota: '100%',
    ioReadMax: '20M',
    ioWriteMax: '10M',
    disk: '/dev/sda',
    minAvailableMiB: 3072,
    criticalAvailableMiB: 1536,
    resumeAvailableMiB: 4096,
    criticalGraceMs: 60000,
    settleMs: 15000,
    memoryPsiMax: 10,
    swapFreeMinMiB: 512,
    minecraftPattern: 'net\\.minecraft|neoforge.*(?:server|client)|minecraft.*(?:server|client)|@.*(?:unix|win)_args',
    opencode: 'opencode',
    model: '',
    modelSource: 'auto',
    modelTier: '',
    modelCatalogUrl: catalogUrl,
    modelChatUrl: chatUrl,
    modelCheckMs: 900000,
    modelCatalogTimeoutMs: 45000,
    modelControlTimeoutMs: 120000,
    /** Общий deadline на проверку модели (все тиры): должен укладываться в клиентский таймаут (120 000 мс). */
    modelCheckDeadlineMs: 100000,
    /** Сколько кандидатов одного тира проверяются параллельно. */
    modelProbeConcurrency: 2,
    /** Доступность моделей политики: срок годности проверки (сутки по умолчанию — проверка доступа раз в 12–24 ч). */
    modelAvailabilityTtlMs: 43200000,
    /** Сколько моделей проверяется контрольным запросом за один проход (остальные — следующим). */
    modelAvailabilityProbeLimit: 12,
    /** Общий дедлайн прохода проверки доступности. */
    modelAvailabilityDeadlineMs: 60000,
    /** Второй слот FreeLLMAPI: по умолчанию выключен — старый конфиг запускает только NVIDIA-поток. */
    freellmapiEnabled: false,
    /** Аналитика генерации (задача #672): базовый URL analysis repo adapter #761 в Supabase. */
    ocwAnalyticsUrl: '',
    ocwAnalyticsSendEnabled: false,
    /** Exact trusted receiver pathname, independently approved by the operator. */
    ocwAnalyticsApprovedReceiver: '',
    /** Service-role ключ только на сервере ворка — не в браузер, не в логи. */
    ocwAnalyticsServiceRoleKey: '',
    /** Директория локальной durable outbox (по умолчанию stateDir/outbox). */
    ocwAnalyticsOutboxDir: '',
    /** Лимит записей в outbox (держит таблицу bounded). */
    ocwAnalyticsOutboxMax: 10000,
    /** Базовая задержка повтора доставки (мс). */
    ocwAnalyticsRetryBaseMs: 5000,
    /** Максимальная задержка повтора (мс). */
    ocwAnalyticsRetryMaxMs: 3600000,
    /** Базовый URL FreeLLMAPI: https или http на loopback (по умолчанию локальный роутер). */
    freellmapiUrl: 'http://127.0.0.1:3001',
    /** URL безопасной проекции метаданных провайдеров (шлюзов), которую публикует диспетчер отдельным credential. Без секретов, без unified-key. */
    freellmapiProvidersUrl: '',
    /** Client-profile inference ключ исполнителя: секрет, в Git не попадает. */
    freellmapiKey: '',
    freellmapiCatalogTimeoutMs: 45000,
    freellmapiControlTimeoutMs: 120000,
    /** Период перепроверки каталога и модели FreeLLMAPI. */
    freellmapiCheckMs: 900000,
    /** Тир слота FreeLLMAPI: только A/B/C — обязательный S остаётся у NVIDIA. */
    freellmapiModelTier: 'A',
    freellmapiModelAllowlist: [],
    freellmapiPilotDevIds: [],
    freellmapiPilotFiles: {},
    /** Пауза между попытками FreeLLMAPI: защита от повторного расхода своего бюджета. */
    freellmapiCooldownMs: 60000,
    /** Третий слот Ollama: по умолчанию выключен — локальный бэкенд подключается только по флагу. */
    ollamaEnabled: false,
    passiveQuotaJournal: false,
    /** Базовый URL Ollama (OpenAI-совместимый эндпоинт, по умолчанию localhost:11434). */
    ollamaUrl: 'http://localhost:11434',
    /** Ключ Ollama: обычно не требуется на loopback, читается из OLLAMA_API_KEY или ollamaKey. */
    ollamaKey: '',
    /** Тир слота Ollama: только A/B/C — обязательный S остаётся у NVIDIA. */
    ollamaModelTier: 'C',
    /** Зонд скорости моделей (#673): включён по умолчанию. */
    speedProbeEnabled: true,
    /** Новый явный opt-in расхода; старый enabled не включает реальные запросы. */
    speedProbeManualOptIn: false,
    speedProbeFreeLLMOptIn: false,
    /** Интервал между прогонами зонда (мс): 1 час. */
    speedProbeIntervalMs: 3600000,
    /** Бюджет токенов на один прогон по всем моделям. */
    speedProbeMaxTokens: 2000,
    /** Суточный бюджет токенов. */
    speedProbeMaxDailyTokens: 10000,
    /** Минимум прогонов на модель для n. */
    speedProbeMinRuns: 3,
    /** TTL измерения (мс): 24 ч. */
    speedProbeTtlMs: 86400000,
    /** Потолок токенов выхода на запрос. */
    speedProbeMaxOutputTokens: 512,
    agentName: 'OCWorker',
    trackerPollMs: 15000,
    /** Как часто планировщик проверяет наступившие задания (ocw schedule) */
    schedulePollMs: 15000,
    /** Таймаут запланированного задания по умолчанию */
    scheduleJobTimeoutMs: 1800000,
    /** Свежесть порядка очереди при выборе следующей задачи: старше — запрос к трекеру перед запуском */
    queueOrderTtlMs: 5000,
    /**
     * Задача, у которой предшественник по связям blocks не завершён, ждёт его и не тратит попытки.
     * Сколько её не трогать: трекер сам снимет блокировку, когда предшественник завершится.
     */
    blockedDeferMs: 600000,
    /** Предел раундов арены итеративного улучшения (#688). */
    arenaMaxRounds: 3,
    trackerSiteUrl: '',
    /** Ожидание сети: чем проверять связь (пусто — адрес трекера), и таймаут проверки */
    networkProbeUrl: '',
    networkProbeTimeoutMs: 10000,
    /** Живой снимок для сайта: цикл публикации и как часто повторять снимок без изменений */
    snapshotPollMs: 5000,
    snapshotHeartbeatMs: 30000,
    /** Сообщения сессии: сколько держать хвост попытки после того, как задачу перестали смотреть */
    sessionUnsubscribeMs: 30000,
    pullProject: '',
    ...raw,
  };
  // Диагностический API v1: отдельная opt-in поверхность со своим токеном и портом.
  if (!config.v1Diagnostic || typeof config.v1Diagnostic !== 'object' || Array.isArray(config.v1Diagnostic)) {
    config.v1Diagnostic = { enabled: false, port: 8791, token: '' };
  } else {
    config.v1Diagnostic = {
      enabled: config.v1Diagnostic.enabled === true,
      port: Number.isInteger(config.v1Diagnostic.port) ? config.v1Diagnostic.port : 8791,
      token: typeof config.v1Diagnostic.token === 'string' ? config.v1Diagnostic.token : '',
    };
  }
  if (typeof config.passiveQuotaJournal !== 'boolean') throw Error('passiveQuotaJournal: boolean');
  if (typeof config.strictDirectPanel !== 'boolean') throw Error('strictDirectPanel: boolean');
  if (!['127.0.0.1', '::1'].includes(config.host) && !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(config.host))
    throw new Error('HTTP разрешён только на loopback или IPv4 Tailscale');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Неверный порт');
  if (!Number.isInteger(config.v1Diagnostic.port) || config.v1Diagnostic.port < 1 || config.v1Diagnostic.port > 65535)
    throw new Error('Неверный порт v1Diagnostic');
  if (
    config.v1Diagnostic.enabled &&
    (typeof config.v1Diagnostic.token !== 'string' || config.v1Diagnostic.token.length < 32)
  )
    throw new Error('v1Diagnostic.token: строка не менее 32 символов');
  if (typeof config.token !== 'string' || config.token.length < 32) throw new Error('Нужен token длиной не менее 32');
  for (const key of ['stateDir', 'environmentFile'])
    if (typeof config[key] !== 'string' || !path.isAbsolute(config[key])) throw new Error(`Нужен абсолютный ${key}`);
  if (!config.projects || !Object.keys(config.projects).length) throw new Error('Нужен список projects');
  for (const [name, project] of Object.entries(config.projects)) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(name) || !path.isAbsolute(project.repo ?? ''))
      throw new Error('Неверный проект');
    project.repo = fs.realpathSync(project.repo);
    const profile = projectProfile(name, project);
    if (
      project.autoDeploySite !== undefined &&
      (typeof project.autoDeploySite !== 'boolean' || (project.autoDeploySite && profile !== 'site'))
    )
      throw new Error('projects.<имя>.autoDeploySite — boolean; true разрешён только профилю site');
    if (project.autoPushMain !== undefined && typeof project.autoPushMain !== 'boolean')
      throw new Error('projects.<имя>.autoPushMain — boolean');
  }
  for (const key of [
    'pollMs',
    'maxAttempts',
    'retryBaseMs',
    'retryMaxMs',
    'timeoutMs',
    'idleTimeoutMs',
    'childIdleTimeoutMs',
    'memoryIdleTimeoutMs',
    'logMaxBytes',
    'minAvailableMiB',
    'criticalAvailableMiB',
    'resumeAvailableMiB',
    'criticalGraceMs',
    'settleMs',
    'memoryPsiMax',
    'swapFreeMinMiB',
    'modelCheckMs',
    'modelCatalogTimeoutMs',
    'modelControlTimeoutMs',
    'modelCheckDeadlineMs',
    'modelProbeConcurrency',
    'modelAvailabilityTtlMs',
    'modelAvailabilityProbeLimit',
    'modelAvailabilityDeadlineMs',
    'freellmapiCatalogTimeoutMs',
    'freellmapiControlTimeoutMs',
    'freellmapiCheckMs',
    'freellmapiCooldownMs',
    'trackerPollMs',
    'schedulePollMs',
    'scheduleJobTimeoutMs',
    'queueOrderTtlMs',
    'blockedDeferMs',
    'snapshotPollMs',
    'snapshotHeartbeatMs',
    'sessionUnsubscribeMs',
    'networkProbeTimeoutMs',
  ])
    if (!Number.isFinite(config[key]) || config[key] <= 0) throw new Error(`Неверный ${key}`);
  if (!Number.isInteger(config.arenaMaxRounds) || config.arenaMaxRounds < 1)
    throw new Error('arenaMaxRounds: целое число >= 1');
  if (!['auto', 'manual'].includes(config.modelSource)) throw new Error('modelSource: auto или manual');
  if (config.modelTier && !['S', 'A', 'B', 'C'].includes(config.modelTier)) throw new Error('modelTier: S, A, B или C');
  if (typeof config.model !== 'string') throw new Error('Нужна строка model');
  for (const key of ['modelCatalogUrl', 'modelChatUrl']) {
    const value = config[key];
    if (/^https:\/\//.test(value)) continue;
    if (/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(value)) continue;
    throw new Error(`${key}: нужен https или http на loopback`);
  }
  if (typeof config.memoryIdleAutoResume !== 'boolean') throw new Error('memoryIdleAutoResume: boolean');
  // Зонд скорости моделей (#673): стрим-бенч по каждой разрешённой модели.
  if (typeof config.speedProbeEnabled !== 'boolean') throw new Error('speedProbeEnabled: boolean');
  if (typeof config.speedProbeManualOptIn !== 'boolean') throw new Error('speedProbeManualOptIn: boolean');
  if (typeof config.speedProbeFreeLLMOptIn !== 'boolean') throw new Error('speedProbeFreeLLMOptIn: boolean');
  if (!Number.isFinite(config.speedProbeIntervalMs) || config.speedProbeIntervalMs <= 0)
    throw new Error('speedProbeIntervalMs: число > 0');
  if (!Number.isFinite(config.speedProbeMaxTokens) || config.speedProbeMaxTokens <= 0)
    throw new Error('speedProbeMaxTokens: число > 0');
  if (!Number.isFinite(config.speedProbeMaxDailyTokens) || config.speedProbeMaxDailyTokens <= 0)
    throw new Error('speedProbeMaxDailyTokens: число > 0');
  if (!Number.isInteger(config.speedProbeMinRuns) || config.speedProbeMinRuns < 1)
    throw new Error('speedProbeMinRuns: целое число >= 1');
  if (!Number.isFinite(config.speedProbeTtlMs) || config.speedProbeTtlMs <= 0)
    throw new Error('speedProbeTtlMs: число > 0');
  if (!Number.isFinite(config.speedProbeMaxOutputTokens) || config.speedProbeMaxOutputTokens <= 0)
    throw new Error('speedProbeMaxOutputTokens: число > 0');
  // Второй слот FreeLLMAPI: все поля опциональны, старый конфиг без них остаётся только-NVIDIA.
  if (typeof config.freellmapiEnabled !== 'boolean') throw new Error('freellmapiEnabled: boolean');
  if (!/^https:\/\//.test(config.freellmapiUrl)) {
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(config.freellmapiUrl))
      throw new Error('freellmapiUrl: нужен https или http на loopback');
  }
  if (config.freellmapiProvidersUrl) {
    const providersUrl = config.freellmapiProvidersUrl;
    if (
      !providersUrl.startsWith('https://') &&
      !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(providersUrl)
    )
      throw new Error('freellmapiProvidersUrl: нужен https или http на loopback');
  }
  if (typeof config.freellmapiKey !== 'string') throw new Error('freellmapiKey: строка');
  if (config.freellmapiEnabled) {
    const env = readOptionalEnvironment(config.environmentFile);
    if (!resolveFreellmapiKey(config, env))
      throw new Error(
        'FreeLLMAPI: нужен ключ профиля не менее 16 символов (FREELLMAPI_API_KEY в worker.env или freellmapiKey в config.json)',
      );
  }
  if (!['A', 'B', 'C'].includes(config.freellmapiModelTier)) throw new Error('freellmapiModelTier: A, B или C');
  // Третий слот Ollama: все поля опциональны; без флага слот не используется.
  if (typeof config.ollamaEnabled !== 'boolean') throw new Error('ollamaEnabled: boolean');
  if (!config.ollamaUrl.startsWith('https://')) {
    if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(config.ollamaUrl))
      throw new Error('ollamaUrl: нужен https или http на loopback');
  }
  if (typeof config.ollamaKey !== 'string') throw new Error('ollamaKey: строка');
  if (!['A', 'B', 'C'].includes(config.ollamaModelTier)) throw new Error('ollamaModelTier: A, B или C');
  const exactModels = config.freellmapiModelAllowlist;
  if (!Array.isArray(exactModels) || exactModels.length > 1 || !exactModels.every(isPilotRoute)) {
    throw new Error('freellmapiModelAllowlist: только точный маршрут auto:ocworker-free');
  }
  const exactTasks = config.freellmapiPilotDevIds;
  const pilotFiles = config.freellmapiPilotFiles;
  const pilotVersion =
    raw.freellmapiPilotContractVersion ??
    (exactTasks?.length > 2 ||
    Object.values(pilotFiles ?? {}).some((scope) => scope && Object.hasOwn(scope, 'expectedFile'))
      ? 2
      : 1);
  if (![1, 2].includes(pilotVersion)) throw new Error('freellmapiPilotContractVersion: 1 или 2');
  config.freellmapiPilotContractVersion = pilotVersion;
  if (
    !Array.isArray(exactTasks) ||
    !(exactTasks.length === 0 || (exactTasks.length >= 2 && exactTasks.length <= (pilotVersion === 1 ? 2 : 6))) ||
    exactTasks.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
    new Set(exactTasks).size !== exactTasks.length ||
    Boolean(exactModels.length) !== Boolean(exactTasks.length)
  )
    throw new Error('freellmapiPilotDevIds: нужны 2–6 разных ID для auto:ocworker-free (legacy: ровно 2)');
  if (
    exactTasks.length &&
    config.freellmapiEnabled &&
    path.resolve(config.agentHome) ===
      path.resolve(config.freellmapiAgentHome ?? path.join(config.agentHome, 'freellmapi'))
  )
    throw new Error('Для пилота FreeLLMAPI нужен отдельный agentHome');
  if (
    exactTasks.length &&
    config.freellmapiEnabled &&
    !resolveFreellmapiKey({}, readOptionalEnvironment(config.environmentFile))
  )
    throw new Error('Пилот FreeLLMAPI: отдельный ключ только через worker.env');
  if (
    !pilotFiles ||
    Array.isArray(pilotFiles) ||
    typeof pilotFiles !== 'object' ||
    Object.keys(pilotFiles).length !== exactTasks.length ||
    exactTasks.some((id) => {
      const scope = pilotFiles[id];
      return (
        !scope ||
        !Object.hasOwn(config.projects ?? {}, scope.project) ||
        typeof scope.prompt !== 'string' ||
        !scope.prompt.trim() ||
        Buffer.byteLength(scope.prompt, 'utf8') > 2048 ||
        !Array.isArray(scope.files) ||
        !scope.files.length ||
        scope.files.length > 12 ||
        new Set(scope.files).size !== scope.files.length ||
        !scope.files.every(pilotDocPath) ||
        (pilotVersion === 2
          ? !pilotArtifactName(scope.expectedFile) ||
            scope.files.some((file) => file.split('/')[0].toLowerCase() === scope.expectedFile.toLowerCase())
          : Object.hasOwn(scope, 'expectedFile'))
      );
    })
  )
    throw new Error(
      'freellmapiPilotFiles: нужны project, files (.md/.mdx), prompt до 2 КиБ и для v2 один новый expectedFile (.md)',
    );
  for (const [name, project] of Object.entries(config.projects)) validatedOrdinaryProfile(name, project, config);
  // Аналитика generación: все поля опциональны; без credentials — работа не блокируется, честный статус.
  if (config.ocwAnalyticsUrl !== undefined && config.ocwAnalyticsUrl !== null && config.ocwAnalyticsUrl !== '') {
    if (!config.ocwAnalyticsUrl.startsWith('https://')) throw new Error('ocwAnalyticsUrl: нужен https-URL');
  }
  if (typeof config.ocwAnalyticsSendEnabled !== 'boolean') throw new Error('ocwAnalyticsSendEnabled: boolean');
  if (typeof config.ocwAnalyticsApprovedReceiver !== 'string') throw new Error('ocwAnalyticsApprovedReceiver: строка');
  if (typeof config.ocwAnalyticsServiceRoleKey !== 'string') throw new Error('ocwAnalyticsServiceRoleKey: строка');
  if (typeof config.ocwAnalyticsOutboxDir !== 'string') throw new Error('ocwAnalyticsOutboxDir: строка');
  if (!Number.isFinite(config.ocwAnalyticsOutboxMax) || config.ocwAnalyticsOutboxMax <= 0)
    throw new Error('ocwAnalyticsOutboxMax: число > 0');
  if (!Number.isFinite(config.ocwAnalyticsRetryBaseMs) || config.ocwAnalyticsRetryBaseMs <= 0)
    throw new Error('ocwAnalyticsRetryBaseMs: число > 0');
  if (!Number.isFinite(config.ocwAnalyticsRetryMaxMs) || config.ocwAnalyticsRetryMaxMs <= 0)
    throw new Error('ocwAnalyticsRetryMaxMs: число > 0');
  if (config.networkProbeUrl) {
    const value = config.networkProbeUrl;
    if (!/^https:\/\//.test(value) && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/.test(value))
      throw new Error('networkProbeUrl: нужен https или http на loopback');
  }
  if (!Number.isInteger(config.maxAttempts) || config.maxAttempts > 10 || config.pollMs < 250)
    throw new Error('maxAttempts: 1–10, pollMs: от 250');
  if (config.criticalAvailableMiB >= config.minAvailableMiB || config.minAvailableMiB > config.resumeAvailableMiB)
    throw new Error('Пороги памяти: critical < min <= resume');
  // Валидация openCodeAutoUpdate (если секция присутствует — проверяем поля; absent — старый config пропускаем)
  if (config.openCodeAutoUpdate) {
    const auto = config.openCodeAutoUpdate;
    if (typeof auto.enabled !== 'boolean') throw new Error('openCodeAutoUpdate.enabled: boolean');
    if (!Number.isInteger(auto.intervalMs) || auto.intervalMs <= 0)
      throw new Error('openCodeAutoUpdate.intervalMs: целое число > 0');
    if (auto.targetVersion !== null && typeof auto.targetVersion !== 'string')
      throw new Error('openCodeAutoUpdate.targetVersion: string или null');
  }
  // Валидация workerUpdate (опциональная секция): без неё проверка обновлений выключена,
  // старый конфиг работает как раньше. Поля с умолчаниями: enabled false, targetVersion null,
  // checkMs 1 час, repo — доверенный репозиторий воркера, autoApply true (проверка включена —
  // доступное обновление подаётся заданием в ocw-updater; чтобы только наблюдать, поставьте false).
  const workerUpdateRaw = raw.workerUpdate;
  if (workerUpdateRaw !== undefined) {
    if (!workerUpdateRaw || typeof workerUpdateRaw !== 'object' || Array.isArray(workerUpdateRaw))
      throw new Error('workerUpdate: объект');
    if (workerUpdateRaw.enabled !== undefined && typeof workerUpdateRaw.enabled !== 'boolean')
      throw new Error('workerUpdate.enabled: boolean');
    if (
      workerUpdateRaw.checkMs !== undefined &&
      (!Number.isInteger(workerUpdateRaw.checkMs) || workerUpdateRaw.checkMs <= 0)
    )
      throw new Error('workerUpdate.checkMs: целое число > 0');
    if (workerUpdateRaw.targetVersion !== undefined && workerUpdateRaw.targetVersion !== null) {
      if (typeof workerUpdateRaw.targetVersion !== 'string')
        throw new Error('workerUpdate.targetVersion: string или null');
      if (!VERSION_PATTERN.test(workerUpdateRaw.targetVersion.trim()))
        throw new Error('workerUpdate.targetVersion: semver (например, 0.5.0)');
    }
    if (workerUpdateRaw.repo !== undefined && workerUpdateRaw.repo !== null) {
      if (typeof workerUpdateRaw.repo !== 'string' || !workerUpdateRaw.repo.trim().startsWith('https://'))
        throw new Error('workerUpdate.repo: https-URL доверенного репозитория воркера (null — без сети)');
    }
    if (workerUpdateRaw.autoApply !== undefined && typeof workerUpdateRaw.autoApply !== 'boolean')
      throw new Error('workerUpdate.autoApply: boolean');
  }
  config.workerUpdate = {
    enabled: workerUpdateRaw?.enabled ?? false,
    targetVersion: workerUpdateRaw?.targetVersion ?? null,
    checkMs: workerUpdateRaw?.checkMs ?? 3600000,
    // repo: null — сверка с origin/main отключена, остаётся сравнение семвера с targetVersion.
    repo:
      workerUpdateRaw?.repo === undefined ? 'https://github.com/Jason1258t/opencode-worker.git' : workerUpdateRaw?.repo,
    autoApply: workerUpdateRaw?.autoApply ?? true,
  };
  new RegExp(config.minecraftPattern, 'i');
  config.file = path.resolve(file);
  config.stateDir = path.resolve(config.stateDir);
  fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  config.trustedScreenshot = validateScreenshotApproval(config.trustedScreenshot, config.projects);
  config.trustedScreenshotAccess = validateScreenshotAccess(config.trustedScreenshotAccess, config.projects);
  config.trustedScreenshotCanary = validateScreenshotCanaryLimits(config.trustedScreenshotCanary);
  if (config.trackerPrivateRoute !== undefined) validateTrackerPrivateRoute(config.trackerPrivateRoute);
  validateQuotaSources(config.trustedQuotaSources);
  if (!validEngineeringRequestTimeout(config.engineeringRequestTimeoutMs))
    throw Error('engineeringRequestTimeoutMs: root-approved integer 15000–120000');
  validateNvidiaUnlimitedAdmission(config.nvidiaUnlimitedAdmission);
  validateSybilFreeAdmission(config.sybilFreeAdmission);
  validateFreellmapiTaskBudgetAdmission(config.freellmapiTaskBudgetAdmission);
  validateBoundedFreellmapiRoutes(config.boundedFreellmapiRoutes);
  return config;
}

export function readEnvironment(file) {
  const result = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = line.match(/^([A-Z_][A-Z_0-9]*)=(.*)$/);
    if (!m) throw new Error('Файл окружения: ожидается KEY=value');
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
      value = value.slice(1, -1);
    if (value.includes('\0')) throw new Error('Недопустимое значение окружения');
    result[m[1]] = value;
  }
  return result;
}

/**
 * worker.env имеет приоритет над прежним полем config.json. Секрет из worker.env
 * не копируется в config: этот объект сериализуется для запуска попыток.
 */
export function resolveFreellmapiKey(config, env) {
  const value = env.FREELLMAPI_API_KEY?.trim() || config.freellmapiKey?.trim() || '';
  return value.length >= 16 ? value : null;
}

/**
 * worker.env имеет приоритет над полем config.json. Ключ Ollama обычно не требуется
 * на loopback, но читается из OLLAMA_API_KEY или ollamaKey, если задан.
 */
export function resolveOllamaKey(config, env) {
  return env.OLLAMA_API_KEY
    ? String(env.OLLAMA_API_KEY).trim()
    : config.ollamaKey
      ? String(config.ollamaKey).trim()
      : null;
}

export function readOptionalEnvironment(file) {
  try {
    return readEnvironment(file);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

/** Передаём исполнителю только ключ его слота, не полагаясь на отсутствие лишних переменных. */
export function isolateProviderEnvironment(env, config, provider) {
  const freellmKey = provider === 'freellmapi' ? resolveFreellmapiKey(config, env) : null;
  const ollamaKey = provider === 'ollama' ? resolveOllamaKey(config, env) : null;
  delete env.FREELLMAPI_API_KEY;
  delete env.OLLAMA_API_KEY;
  if (provider !== 'nvidia') delete env.NVIDIA_API_KEY;
  if (provider === 'freellmapi') {
    delete env.NVIDIA_API_KEY;
    if (freellmKey) env.FREELLMAPI_API_KEY = freellmKey;
  } else if (provider === 'ollama') {
    if (ollamaKey) env.OLLAMA_API_KEY = ollamaKey;
  }
  return env;
}

/**
 * Записать выбранную модель в конфиг worker: остальные поля сохраняются как есть, права — 0600.
 * Настройку владельца (modelSource: manual) смена модели не трогает.
 */
export function saveModelChoice(config, { model, source }) {
  const raw = JSON.parse(fs.readFileSync(config.file, 'utf8'));
  raw.model = model;
  if (source) raw.modelSource = source;
  fs.writeFileSync(config.file, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(config.file, 0o600);
  config.model = raw.model;
  if (raw.modelSource) config.modelSource = raw.modelSource;
  return config.model;
}
