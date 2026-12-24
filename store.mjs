import { prepareQualityStorage, qualitySummary } from './quality-cases.mjs';
import { prepareProbeStorage, insertProbeSample, readProbeSamples } from './probe-samples.mjs';
import { assignmentError, assertQueueAssignmentTask, queueAssignmentState } from './queue-assignment.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { retireRegisteredPrevious, registeredPreviousReady } from './src/common/index.mjs';
import { assessTask, eligiblePairs, FREE_LLM_QUOTA_RESERVE } from './assessment.mjs';

export const ACTIVE = ['pending', 'blocked', 'running'];
export const TERMINAL = ['completed', 'failed', 'cancelled'];

export const SLOT_NVIDIA = 'nvidia';
export const SLOT_FREELLM = 'freellmapi';
export const SLOT_OLLAMA = 'ollama';

/** Порог «высокого бюджета» для консервативной политики при неизвестном остатке квоты FreeLLMAPI. */
const HIGH_BUDGET_TOKENS = 60000;

export function parseTaskText(text) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65536)
    throw new Error('Текст задачи должен содержать от 1 до 65536 байт');
  const ids = [...text.matchAll(/(?:dev_get\s+id\s*=\s*|Dev-задача\s*#)(\d+)/giu)].map((m) => Number(m[1]));
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== 1)
    throw new Error('Нужен однозначный номер: Dev-задача #… или dev_get id=…');
  return ids[0];
}

export class Store {
  constructor(file, opts = {}) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.observeOnly = opts.observeOnly === true;
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, dev_id INTEGER NOT NULL,
        status TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL, queue_at INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS active_dev ON tasks(project,dev_id)
        WHERE status IN ('pending','blocked','running');
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS queue_assignment_receipts (
        queue_id TEXT NOT NULL, request_id TEXT NOT NULL, request TEXT NOT NULL, receipt TEXT NOT NULL,
        PRIMARY KEY (queue_id, request_id));
      CREATE TABLE IF NOT EXISTS attempt_results (task_id TEXT NOT NULL, number INTEGER NOT NULL,
        outcome TEXT NOT NULL, reason TEXT, result TEXT NOT NULL, finalized_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, number));
      CREATE TABLE IF NOT EXISTS attempt_release (task_id TEXT NOT NULL, number INTEGER NOT NULL,
        receipt TEXT NOT NULL, PRIMARY KEY (task_id, number));
      CREATE TABLE IF NOT EXISTS attempt_release_intent (task_id TEXT NOT NULL, number INTEGER NOT NULL,
        intent TEXT NOT NULL, PRIMARY KEY (task_id, number));`);
    prepareProbeStorage(this.db);
    prepareQualityStorage(this.db);
    // Агрегированная статистика по моделям: собрана обёрткой воркера (не агентскими инструкциями).
    // Одна запись на завершённую попытку; ключ агрегации — модель.
    if (
      !this.db
        .prepare('pragma table_info(model_stats)')
        .all()
        .some((c) => c.name === 'model')
    )
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS model_stats (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          model TEXT NOT NULL,
          tokens TEXT,
          tool_calls INTEGER DEFAULT 0,
          errors INTEGER DEFAULT 0,
          tool_errors INTEGER DEFAULT 0,
          delays INTEGER DEFAULT 0,
          duration_ms INTEGER DEFAULT 0,
          outcome TEXT NOT NULL,
          recorded_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_model_stats_model ON model_stats(model);`,
      );
    // События генерации (doc:118): по одной строке на шаг модели/сессию с фактической моделью,
    // сессией, ролью, physicalCallId/logicalRequestId/retryIndex. Идемпотентны по (producerId, eventId).
    if (
      !this.db
        .prepare('pragma table_info(generation_events)')
        .all()
        .some((c) => c.name === 'event_id')
    )
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS generation_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          schema_version INTEGER NOT NULL,
          producer_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          event_type TEXT NOT NULL CHECK (event_type IN ('start','update','end')),
          occurred_at INTEGER NOT NULL,
          received_at INTEGER NOT NULL,
          project TEXT NOT NULL,
          task_id TEXT,
          task_revision TEXT,
          attempt_id TEXT,
          executor TEXT NOT NULL,
          config_json TEXT,
          session_id TEXT NOT NULL,
          parent_session_id TEXT,
          role TEXT NOT NULL,
          logical_request_id TEXT NOT NULL,
          physical_call_id TEXT NOT NULL,
          retry_index INTEGER NOT NULL DEFAULT 0,
          model TEXT NOT NULL,
          subprovider TEXT NOT NULL DEFAULT '',
          endpoint TEXT NOT NULL DEFAULT '',
          origin TEXT NOT NULL CHECK (origin IN ('live','probe','benchmark')),
          outcome TEXT NOT NULL,
          error_class TEXT,
          tokens_json TEXT,
          usage_semantics TEXT,
          reported_estimated TEXT,
          tokenizer_id TEXT,
          duration_ms INTEGER,
          ttft_ms INTEGER,
          UNIQUE(producer_id, event_id)
        );
        CREATE INDEX IF NOT EXISTS idx_generation_events_model ON generation_events(model);
        CREATE INDEX IF NOT EXISTS idx_generation_events_session ON generation_events(session_id);
        CREATE INDEX IF NOT EXISTS idx_generation_events_logical_request ON generation_events(logical_request_id);
        CREATE INDEX IF NOT EXISTS idx_generation_events_physical_call ON generation_events(physical_call_id);
        CREATE INDEX IF NOT EXISTS idx_generation_events_received ON generation_events(received_at);`,
      );
    // Аддитивная миграция: старые записи остаются с неизвестными границами.
    const generationColumns = new Set(
      this.db
        .prepare('pragma table_info(generation_events)')
        .all()
        .map((c) => c.name),
    );
    for (const [name, type] of Object.entries({
      first_answer_latency_ms: 'INTEGER',
      stream_duration_ms: 'INTEGER',
      decode_duration_ms: 'INTEGER',
      observation_source: 'TEXT',
      observation_version: 'TEXT',
      timing_json: 'TEXT',
    }))
      if (!generationColumns.has(name)) this.db.exec(`ALTER TABLE generation_events ADD COLUMN ${name} ${type}`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_generation_sdk_window ON generation_events(occurred_at)
      WHERE event_type='end' AND origin='live' AND event_id LIKE 'g1:sdk-step:%'`);
    // Локальная durable outbox: удержание событий при недоступности Supabase, фоновая доставка
    // с backoff, ripetizione, dead-letter при исчерпании, initial failure не стирается.
    if (
      !this.db
        .prepare('pragma table_info(outbox)')
        .all()
        .some((c) => c.name === 'payload')
    )
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          producer_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          payload TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','dead_letter')),
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          next_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          delivered_at INTEGER,
          UNIQUE(producer_id, event_id)
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_status_next ON outbox(status, next_at);
        CREATE INDEX IF NOT EXISTS idx_outbox_producer_event ON outbox(producer_id, event_id);`,
      );
    // Долговечный учёт квотных пулов, наблюдений, резервов и расхода (задача #818, этап 2).
    // Версионизированные таблицы: создаются один раз, читаются из SQLite после рестарта.
    if (
      !this.db
        .prepare('pragma table_info(quota_pools)')
        .all()
        .some((c) => c.name === 'id')
    )
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS quota_pools (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          provider TEXT NOT NULL,
          account TEXT NOT NULL,
          endpoint TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT '',
          unit TEXT NOT NULL DEFAULT 'tokens',
          window_ms INTEGER NOT NULL DEFAULT 0,
          reset_at INTEGER NOT NULL DEFAULT 0,
          "limit" INTEGER NOT NULL DEFAULT 0,
          used INTEGER NOT NULL DEFAULT 0,
          remaining INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT 'estimated' CHECK (source IN ('explicit','observed','estimated')),
          observed_at INTEGER NOT NULL DEFAULT 0,
          ttl_ms INTEGER NOT NULL DEFAULT 0,
          trust TEXT NOT NULL DEFAULT 'unknown' CHECK (trust IN ('known','estimated','unknown')),
          created_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          UNIQUE(provider, account, endpoint, scope)
        );
        CREATE INDEX IF NOT EXISTS idx_quota_pools_provider ON quota_pools(provider);
        CREATE INDEX IF NOT EXISTS idx_quota_pools_updated ON quota_pools(updated_at);`,
      );
    if (
      !this.db
        .prepare('pragma table_info(quota_observations)')
        .all()
        .some((c) => c.name === 'id')
    )
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS quota_observations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_id INTEGER NOT NULL,
          kind TEXT NOT NULL DEFAULT 'measured' CHECK (kind IN ('measured','reported','header')),
          tokens_json TEXT NOT NULL DEFAULT '{}',
          total INTEGER NOT NULL DEFAULT 0,
          remaining INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT '',
          at INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (pool_id) REFERENCES quota_pools(id)
        );
        CREATE INDEX IF NOT EXISTS idx_quota_observations_pool ON quota_observations(pool_id);
        CREATE INDEX IF NOT EXISTS idx_quota_observations_at ON quota_observations(at);`,
      );
    if (
      !this.db
        .prepare('pragma table_info(quota_reservations)')
        .all()
        .some((c) => c.name === 'id')
    )
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS quota_reservations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_id INTEGER NOT NULL,
          task_id TEXT NOT NULL DEFAULT '',
          attempt_id TEXT NOT NULL DEFAULT '',
          tokens INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','settled','released','expired')),
          created_at INTEGER NOT NULL DEFAULT 0,
          settled_at INTEGER DEFAULT NULL,
          released_at INTEGER DEFAULT NULL,
          expires_at INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (pool_id) REFERENCES quota_pools(id)
        );
        CREATE INDEX IF NOT EXISTS idx_quota_reservations_pool ON quota_reservations(pool_id);
        CREATE INDEX IF NOT EXISTS idx_quota_reservations_task ON quota_reservations(task_id);
        CREATE INDEX IF NOT EXISTS idx_quota_reservations_status ON quota_reservations(status);
        CREATE INDEX IF NOT EXISTS idx_quota_reservations_expires ON quota_reservations(expires_at);`,
      );
    if (
      !this.db
        .prepare('pragma table_info(quota_usage)')
        .all()
        .some((c) => c.name === 'id')
    )
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS quota_usage (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pool_id INTEGER NOT NULL,
          task_id TEXT NOT NULL DEFAULT '',
          attempt_id TEXT NOT NULL DEFAULT '',
          physical_call_id TEXT NOT NULL DEFAULT '',
          tokens_json TEXT NOT NULL DEFAULT '{}',
          total INTEGER NOT NULL DEFAULT 0,
          kind TEXT NOT NULL DEFAULT '' CHECK (kind IN ('input','output','reasoning','cacheRead','cacheWrite','')),
          origin TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live','replay')),
          at INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (pool_id) REFERENCES quota_pools(id),
          UNIQUE(physical_call_id)
        );
        CREATE INDEX IF NOT EXISTS idx_quota_usage_pool ON quota_usage(pool_id);
        CREATE INDEX IF NOT EXISTS idx_quota_usage_task ON quota_usage(task_id);
        CREATE INDEX IF NOT EXISTS idx_quota_usage_physical_call ON quota_usage(physical_call_id);`,
      );
    // Порядок очереди — queued_at из трекера; колонка добавляется базам, созданным до синхронизации порядка
    if (
      !this.db
        .prepare('pragma table_info(tasks)')
        .all()
        .some((c) => c.name === 'queue_at')
    )
      this.db.exec('alter table tasks add column queue_at integer');
    this.file = file;
    this.freellmapiEnabled = Boolean(opts.freellmapiEnabled);
    this._ollamaEnabled = Boolean(opts.ollamaEnabled);
    this._nvidiaKey = opts.nvidiaKey ?? null;
    this._freellmapiKey = opts.freellmapiKey ?? null;
    // Локальный учёт зарезервированного бюджета FreeLLMAPI (токены). Не складывается с NVIDIA.
    this._freellmapiReservedTokens = 0;
    this._quotas = opts.quotas ?? {};
    this._readiness = opts.readiness ?? {};
    this._providers = opts.providers ?? null;
    // In-memory кэш квотных пулов, перестраивается из SQLite при создании Store.
    this._quotaPools = new Map();
    this._rebuildQuotaPoolCache();
    this._loadSettings();
  }

  /** Прочитать флаги и ключи из таблицы настроек (переопределяют opts). */
  _loadSettings() {
    const get = (key, def) => {
      const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
      return row ? row.value : def;
    };
    const enabled = get('freellmapiEnabled', null);
    if (enabled !== null) this.freellmapiEnabled = enabled === 'true';
    const nvidiaKey = get('nvidiaKey', null);
    if (nvidiaKey) this._nvidiaKey = nvidiaKey;
    const freellmapiKey = get('freellmapiKey', null);
    if (freellmapiKey) this._freellmapiKey = freellmapiKey;
  }

  /** Хранилище настроек: неизменяемые маркеры и чтение без передачи SQLite наружу. */
  getSetting(key) {
    return this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
  }

  insertSetting(key, value) {
    this.db.prepare('INSERT INTO settings VALUES (?,?)').run(key, String(value));
  }

  qualitySummary() {
    return qualitySummary(this.db);
  }

  /** Записать флаг/ключ в настройки. */
  setSetting(key, value) {
    this.db
      .prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, String(value));
    if (key === 'freellmapiEnabled') this.freellmapiEnabled = String(value) === 'true';
    else if (key === 'nvidiaKey') this._nvidiaKey = String(value);
    else if (key === 'freellmapiKey') this._freellmapiKey = String(value);
  }

  /** Текущий набор провайдеров для eligiblePairs (по умолчанию — один NVIDIA-слот). */
  _defaultProviders() {
    const providers = [
      {
        name: SLOT_NVIDIA,
        enabled: true,
        key: Boolean(this._nvidiaKey),
        ready: Boolean(this._readiness.nvidia ?? true),
        slot: 0,
        catalog: [],
      },
    ];
    if (this.freellmapiEnabled) {
      providers.push({
        name: SLOT_FREELLM,
        enabled: true,
        key: Boolean(this._freellmapiKey),
        ready: Boolean(this._readiness.freellmapi ?? true),
        slot: 0,
        catalog: [],
      });
    }
    if (this._ollamaEnabled) {
      // Ollama на loopback работает без ключа: ключ не обязателен, слот — третий.
      providers.push({
        name: SLOT_OLLAMA,
        enabled: true,
        key: true,
        ready: Boolean(this._readiness.ollama ?? true),
        slot: 2,
        catalog: [],
      });
    }
    return providers;
  }

  /**
   * Провайдеры, у которых есть задача в статусе running (занятые слоты).
   * `slot` ставит запуск; у задач, запущенных старой версией, его нет — слот выводим
   * из провайдера последней попытки, иначе ограничение не работает после обновления кода.
   */
  _busyProviders() {
    const busy = new Set();
    for (const t of this.list()) {
      if (t.status !== 'running') continue;
      const provider = t.attempts?.at(-1)?.provider;
      busy.add(t.slot ?? (provider === SLOT_FREELLM ? 1 : 0));
    }
    return busy;
  }

  /** Оценённый резерв квоты FreeLLMAPI с запасом FREE_LLM_QUOTA_RESERVE. */
  _freellmapiReserve(tokens) {
    return Math.max(1, Math.round(tokens * FREE_LLM_QUOTA_RESERVE));
  }

  /**
   * Выбрать задачу для слота.
   * Без аргументов — старая логика: первая pending/blocked с notBefore <= now (обратная совместимость).
   * С provider — выбирает задачу для конкретного свободного слота/провайдера через eligiblePairs.
   * Возвращает { task, pair } или null.
   */
  next(options = {}) {
    const { provider, providers, quotas, readiness, taskFilter, pilotAssessment, providersForTask, assessmentForTask } =
      options;
    const now = Date.now();
    const candidates = this.list().filter(
      (t) => ['pending', 'blocked'].includes(t.status) && (t.notBefore ?? 0) <= now && (!taskFilter || taskFilter(t)),
    );
    if (!provider) return candidates[0] ?? null;

    const effProviders = providers ?? this._defaultProviders();
    const effQuotas = quotas ?? this._quotas;
    const effReadiness = readiness ?? this._readiness;
    const busy = this._busyProviders();

    for (const task of candidates) {
      let assessment;
      try {
        assessment = pilotAssessment ? pilotAssessment(task) : assessTask({ task });
        if (!assessment) continue;
      } catch {
        // Ошибка оценщика не блокирует запуск — безопасный отказ с высоким бюджетом.
        assessment = {
          ok: false,
          taskId: String(task.id ?? task.devId ?? ''),
          revision: '',
          tier: 'S',
          requiresS: true,
          noCloseWatch: false,
          reason: 'Ошибка оценщика: не удалось оценить задачу',
          confidence: 0,
          budget: { tokens: [100000, 400000], timeMs: [600000, 1200000] },
          deps: [],
          components: [],
          complexity: 5,
          assessedAt: Date.now(),
          depsHash: '',
          error: 'ошибка оценки',
        };
      }
      const pairs = eligiblePairs({
        task,
        assessment: assessmentForTask ? assessmentForTask(task, assessment) : assessment,
        providers: providersForTask ? providersForTask(task, effProviders) : effProviders,
        quotas: effQuotas,
        readiness: effReadiness,
      });
      const pair = pairs.find((p) => p.provider === provider && p.eligible && p.quotaOk !== false && !busy.has(p.slot));
      if (pair) return { task, pair };
    }
    return null;
  }

  /**
   * Атомарно закрепить задачу за слотом и бюджетом ДО запуска.
   * Поля: slot, assignedAt, reservedBudget, attemptNumber. Статус → running.
   * Бросает 409, если задача не в очереди или слот занят / квота FreeLLMAPI исчерпана.
   */
  assign(id, { provider, slot, reservedBudget, attemptNumber } = {}) {
    const task = this.get(id);
    if (!['pending', 'blocked'].includes(task.status)) {
      throw Object.assign(new Error('Задача не в очереди для назначения'), { statusCode: 409 });
    }
    const busy = this._busyProviders();
    if (busy.has(slot)) {
      throw Object.assign(new Error(`Слот ${slot} занят`), { statusCode: 409 });
    }

    // Учёт бюджета FreeLLMAPI: зарезервировать оценённый бюджет с запасом.
    if (provider === SLOT_FREELLM) {
      const need = typeof reservedBudget === 'number' ? reservedBudget : 0;
      const q = this._quotas.freellmapi ?? {};
      if (typeof q.estimatedRemainingTokens === 'number') {
        if (this._freellmapiReservedTokens + this._freellmapiReserve(need) > q.estimatedRemainingTokens) {
          throw Object.assign(new Error('Недостаточно квоты FreeLLMAPI'), { statusCode: 409 });
        }
      } else if (need > HIGH_BUDGET_TOKENS) {
        // Неизвестный остаток — консервативная политика: не брать задачи с высоким бюджетом.
        throw Object.assign(new Error('Высокий бюджет при неизвестной квоте FreeLLMAPI'), { statusCode: 409 });
      }
      this._freellmapiReservedTokens += this._freellmapiReserve(need);
    }

    const updated = {
      ...task,
      slot,
      assignedAt: Date.now(),
      reservedBudget,
      attemptNumber,
      status: 'running',
      updatedAt: Date.now(),
    };
    this.db.prepare('UPDATE tasks SET status=?,data=? WHERE id=?').run(updated.status, JSON.stringify(updated), id);
    return updated;
  }

  /** Освободить назначение задачи (вернуть в pending, сбросить слот/бюджет). */
  release(id) {
    const task = this.get(id);
    if (task.status !== 'running') return task;
    if (task.slot === SLOT_FREELLM && typeof task.reservedBudget === 'number') {
      this._freellmapiReservedTokens = Math.max(
        0,
        this._freellmapiReservedTokens - this._freellmapiReserve(task.reservedBudget),
      );
    }
    const updated = {
      ...task,
      status: 'pending',
      slot: null,
      assignedAt: null,
      reservedBudget: null,
      attemptNumber: null,
      updatedAt: Date.now(),
    };
    this.db.prepare('UPDATE tasks SET status=?,data=? WHERE id=?').run(updated.status, JSON.stringify(updated), id);
    return updated;
  }

  /**
   * Восстановление без дублей после падения.
   * Сверяет живые процессы (liveUnits) и результаты попыток, освобождает
   * зависшие назначения/резервы. Рестарт не запускает дубль running-задачи.
   * liveUnits — идентификаторы systemd unit, которые ещё активны.
   */
  reconcileAssignments({ liveUnits = [] } = {}) {
    const released = [];
    for (const task of this.list().filter((t) => t.status === 'running')) {
      const attempt = task.attempts.at(-1);
      const unit = attempt?.unit;
      const hasResult = attempt ? this.attemptResult(task.id, attempt.number) !== null : false;
      // Живой процесс или уже финализированный результат — не трогаем.
      if (liveUnits.includes(unit) || hasResult) continue;
      released.push(this.release(task.id));
    }
    return released;
  }

  /** Кэшировать квоты провайдеров (FreeLLMAPI / NVIDIA) для локального учёта. */
  setQuotas(quotas) {
    this._quotas = quotas ?? {};
  }

  /** Кэшировать готовность провайдеров. */
  setReadiness(readiness) {
    this._readiness = readiness ?? {};
  }

  /** Задать список провайдеров явно (переопределяет _defaultProviders). */
  setProviders(providers) {
    this._providers = providers;
  }

  /** Текущий зарезервированный бюджет FreeLLMAPI (токены). */
  freellmapiReservedTokens() {
    return this._freellmapiReservedTokens;
  }

  /** Включён ли второй слот FreeLLMAPI. */
  isFreellmapiEnabled() {
    return this.freellmapiEnabled;
  }

  lock() {
    this.mutex = new DatabaseSync(`${this.file}.lock`);
    this.mutex.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS mutex (id); BEGIN EXCLUSIVE;');
  }
  close() {
    this.mutex?.close();
    this.db.close();
  }
  adoptPostAuditOrigins(candidates) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { seed, task, proof } of candidates) {
        const registered = proof?.predecessor?.registrationOnly;
        let old = null;
        if (registered) {
          const oldId = registered.finalEnvelope.record.candidate.request.queueId;
          const row = this.db.prepare('select status,data from tasks where id=?').get(oldId);
          old = row && JSON.parse(row.data);
          if (!registeredPreviousReady(old, registered) || row.status !== old.status)
            throw Error('Registered-only successor held');
        }
        const rows = this.db
          .prepare(
            "select id from tasks where id=? or (dev_id=? and cast(json_extract(data,'$.queueGeneration') as integer)=?)",
          )
          .all(seed.queueId, seed.devId, seed.generation);
        const key = 'post-audit-origin:' + seed.queueId;
        const prev = this.db.prepare('select value from settings where key=?').get(key);
        if (rows.length || prev) {
          if (
            rows.length !== 1 ||
            rows[0].id !== seed.queueId ||
            prev?.value !== seed.proofSha256 ||
            (old && old.status !== 'cancelled')
          )
            throw Error('Post-audit origin held');
          continue;
        }
        if (old && old.status !== 'cancelled') {
          const closed = retireRegisteredPrevious(old, registered);
          if (
            this.db
              .prepare("update tasks set status='cancelled',data=? where id=? and status=? and data=?")
              .run(JSON.stringify(closed), old.id, old.status, JSON.stringify(old)).changes !== 1
          )
            throw Error('Registered-only successor held');
        }
        this.db
          .prepare('insert into tasks(id,project,dev_id,status,created,data,queue_at) values(?,?,?,?,?,?,?)')
          .run(task.id, task.project, task.devId, task.status, task.createdAt, JSON.stringify(task), seed.queuedAt);
        this.db.prepare('insert into settings(key,value) values(?,?)').run(key, seed.proofSha256);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  get(id) {
    const row = this.db.prepare('SELECT data FROM tasks WHERE id=?').get(id);
    if (!row) throw Object.assign(new Error('Задача очереди не найдена'), { statusCode: 404 });
    return JSON.parse(row.data);
  }
  /**
   * Порядок записей — очередь трекера: queue_at (queued_at задачи в трекере), без него — момент
   * появления записи. Пересортировка на сайте доходит до воркера через setQueueAt.
   */
  list() {
    return this.db
      .prepare(
        this.observeOnly
          ? 'SELECT data FROM tasks ORDER BY COALESCE(queue_at, created), CASE WHEN queue_at IS NOT NULL THEN dev_id END, rowid'
          : 'SELECT data FROM tasks ORDER BY COALESCE(queue_at, created), rowid',
      )
      .all()
      .map((r) => JSON.parse(r.data));
  }
  runningTasks() {
    return this.db
      .prepare("select data from tasks where status='running'")
      .all()
      .map((row) => JSON.parse(row.data));
  }
  add(project, text, queueAt = null, queueGeneration = null) {
    const devId = parseTaskText(text);
    const task = {
      id: randomUUID(),
      project,
      devId,
      text,
      status: 'pending',
      createdAt: Date.now(),
      attempts: [],
      // Идентификатор постановки в трекере: сверка по нему, а не по queued_at (меняется при пересортировке)
      queueGeneration,
    };
    try {
      this.db
        .prepare('INSERT INTO tasks (id,project,dev_id,status,created,data,queue_at) VALUES (?,?,?,?,?,?,?)')
        .run(task.id, project, devId, task.status, task.createdAt, JSON.stringify(task), queueAt);
    } catch (e) {
      if (e.code?.includes('CONSTRAINT') || e.message.includes('UNIQUE'))
        throw Object.assign(new Error('Эта dev-задача уже находится в очереди'), { statusCode: 409 });
      throw e;
    }
    return task;
  }
  /** Свежий порядок из трекера: ждущим записям задачи ставится её queued_at; уже менялось — записи не трогаем */
  setQueueAt(devId, queueAt) {
    this.db
      .prepare(
        "UPDATE tasks SET queue_at = ? WHERE dev_id = ? AND status IN ('pending','blocked') " + 'AND queue_at IS NOT ?',
      )
      .run(queueAt, devId, queueAt);
  }
  /**
   * Незавершённые предшественники задач (связи blocks в трекере): одна запись на весь список очереди.
   * Пока предшественник не завершён, задача ждёт и не тратит попытки — трекер не отдаст её в работу
   * 409-й ошибкой. Блокировка снялась — задача снова готова, если её не держит другая причина.
   */
  setBlockedReasons(entries) {
    const wanted = new Map(entries);
    for (const task of this.list()) {
      if (!['pending', 'blocked'].includes(task.status) || !wanted.has(task.devId)) continue;
      const reason = wanted.get(task.devId) || null;
      if ((task.blockedReason ?? null) === reason) continue;
      const cleared = !reason && task.blockedReason && task.status === 'blocked' && task.error === task.blockedReason;
      this.update(task.id, {
        blockedReason: reason,
        ...(cleared ? { status: 'pending', error: null, notBefore: 0 } : {}),
      });
    }
  }
  update(id, fields) {
    const task = { ...this.get(id), ...fields, updatedAt: Date.now() };
    this.db
      .prepare('UPDATE tasks SET project=?,status=?,data=? WHERE id=?')
      .run(task.project, task.status, JSON.stringify(task), id);
    return task;
  }
  /** Не сдвигать updatedAt: по нему release отличает новую постановку. */
  compareTrackerDelivery(task, fields) {
    return (
      this.db
        .prepare('UPDATE tasks SET data=? WHERE id=? AND data=?')
        .run(JSON.stringify({ ...task, ...fields }), task.id, JSON.stringify(task)).changes === 1
    );
  }
  queueAssignmentReceipt(queueId, request) {
    const row = this.db
      .prepare('SELECT request, receipt FROM queue_assignment_receipts WHERE queue_id=? AND request_id=?')
      .get(queueId, request.requestId);
    if (!row) return null;
    if (row.request !== JSON.stringify(request)) throw assignmentError(409, 'Ключ запроса уже использован');
    return JSON.parse(row.receipt);
  }
  assignQueueExecutor(queueId, request, requiresPilot) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.queueAssignmentReceipt(queueId, request);
      if (previous) {
        this.db.exec('COMMIT');
        return previous;
      }
      const task = this.get(queueId);
      assertQueueAssignmentTask(task, request);
      const old = queueAssignmentState(task);
      const executorId = request.executorId;
      const revision = old.revision + (old.executorId === executorId ? 0 : 1);
      if (!Number.isSafeInteger(revision)) throw assignmentError(409, 'Исчерпана версия назначения');
      this.update(queueId, {
        queueAssignment: {
          queueGeneration: request.queueGeneration,
          executorId,
          revision,
          requiresPilot: old.requiresPilot || requiresPilot,
        },
      });
      const { devId, queueGeneration, requestId } = request;
      const receipt = {
        ok: true,
        queueId,
        devId,
        queueGeneration,
        executorId,
        queueAssignmentRev: revision,
        requestId,
      };
      this.db
        .prepare('INSERT INTO queue_assignment_receipts VALUES (?, ?, ?, ?)')
        .run(queueId, requestId, JSON.stringify(request), JSON.stringify(receipt));
      this.db.exec('COMMIT');
      return receipt;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  /** Наблюдение очереди не меняет ревизию или время последней активности задачи. */
  setQueueObservation(id, fields) {
    const allowed = ['trackerKind', 'trackerArea', 'readyAt', 'readyGeneration'];
    if (!fields || Object.keys(fields).some((key) => !allowed.includes(key)))
      throw new Error('Недопустимое поле наблюдения очереди');
    const task = this.get(id);
    if (!['pending', 'blocked'].includes(task.status)) return task;
    let changed = false;
    for (const key of allowed) {
      if (Object.hasOwn(fields, key) && task[key] !== fields[key]) {
        task[key] = fields[key];
        changed = true;
      }
    }
    if (changed) this.db.prepare('UPDATE tasks SET data=? WHERE id=?').run(JSON.stringify(task), id);
    return task;
  }
  /** Local scheduler guard, not a new task revision or tracker outcome. */
  setTrackerQueueHold(id, hold) {
    const task = this.get(id);
    if (Boolean(task.trackerQueueHold) === hold) return;
    if (hold) task.trackerQueueHold = true;
    else delete task.trackerQueueHold;
    this.db.prepare('UPDATE tasks SET data=? WHERE id=?').run(JSON.stringify(task), id);
  }
  rememberNvidiaRouteFault(fault) {
    return (
      this.db
        .prepare(
          `INSERT INTO settings (key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value
      WHERE CAST(json_extract(settings.value,'$.observedAt') AS INTEGER)
        < CAST(json_extract(excluded.value,'$.observedAt') AS INTEGER)`,
        )
        .run(`nvidia-route-fault:${fault.model}`, JSON.stringify(fault)).changes > 0
    );
  }
  nvidiaRouteFaults() {
    return this.db
      .prepare("SELECT value FROM settings WHERE key GLOB 'nvidia-route-fault:*' LIMIT 16")
      .all()
      .flatMap((row) => {
        try {
          return [JSON.parse(row.value)];
        } catch {
          return [];
        }
      });
  }
  executorPaused(id) {
    return this.db.prepare('SELECT value FROM settings WHERE key=?').get(`executor-paused:${id}`)?.value === 'true';
  }
  pauseExecutor(id, value) {
    this.db
      .prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(`executor-paused:${id}`, String(value));
  }

  paused() {
    return this.db.prepare("SELECT value FROM settings WHERE key='paused'").get()?.value === 'true';
  }
  pause(value) {
    this.db
      .prepare("INSERT INTO settings VALUES ('paused',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(String(value));
  }
  /**
   * Результат попытки хранится один раз и больше не меняется: первая финализация побеждает.
   * Итог задачи ссылается на попытку, а не хранит чужой результат рядом.
   */
  finalizeAttempt(taskId, number, { outcome, reason = null, result = null }) {
    const finalizedAt = Date.now();
    const payload = JSON.stringify(result ?? { ok: outcome === 'completed', error: reason });
    this.db
      .prepare(
        'INSERT INTO attempt_results (task_id,number,outcome,reason,result,finalized_at) VALUES (?,?,?,?,?,?) ' +
          'ON CONFLICT(task_id,number) DO NOTHING',
      )
      .run(taskId, number, outcome, reason, payload, finalizedAt);
    return this.attemptResult(taskId, number);
  }
  /** Separate first-write receipt: the immutable runner result is never rewritten by delivery. */
  recordAttemptRelease(taskId, number, receipt) {
    this.db
      .prepare(
        'INSERT INTO attempt_release (task_id,number,receipt) ' +
          "SELECT task_id,number,? FROM attempt_results WHERE task_id=? AND number=? AND outcome='completed' " +
          'ON CONFLICT(task_id,number) DO NOTHING',
      )
      .run(JSON.stringify(receipt), taskId, number);
    return this.attemptRelease(taskId, number);
  }
  recordAttemptReleaseIntent(taskId, number, intent) {
    return (
      this.db
        .prepare(
          'INSERT INTO attempt_release_intent (task_id,number,intent) ' +
            "SELECT task_id,number,? FROM attempt_results WHERE task_id=? AND number=? AND outcome='completed' " +
            'ON CONFLICT(task_id,number) DO NOTHING',
        )
        .run(JSON.stringify(intent), taskId, number).changes === 1
    );
  }
  // Даже незавершённое намерение выпуска запрещает повтор внешних действий этой записи очереди.
  hasReleaseEvidence(taskId) {
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM attempt_release_intent WHERE task_id=? UNION ALL SELECT 1 FROM attempt_release WHERE task_id=? LIMIT 1',
        )
        .get(taskId, taskId),
    );
  }
  pendingAttemptRelease(limit = 1) {
    return this.db
      .prepare(
        'SELECT i.task_id,i.number,i.intent FROM attempt_release_intent i ' +
          'LEFT JOIN attempt_release r USING (task_id,number) WHERE r.task_id IS NULL ORDER BY i.rowid LIMIT ?',
      )
      .all(limit)
      .map((row) => ({ taskId: row.task_id, number: row.number, intent: JSON.parse(row.intent) }));
  }
  attemptRelease(taskId, number) {
    const row = this.db.prepare('SELECT receipt FROM attempt_release WHERE task_id=? AND number=?').get(taskId, number);
    return row ? JSON.parse(row.receipt) : null;
  }
  // Ограниченное чтение доверенных итогов для снимка, без N+1 запросов.
  recentWorkspaceReports(limit = 40) {
    const bounded = Number.isSafeInteger(limit) ? Math.min(40, Math.max(1, limit)) : 40;
    return this.db
      .prepare(
        `WITH recent AS MATERIALIZED (
      SELECT task_id,number FROM attempt_results ORDER BY finalized_at DESC,task_id,number DESC LIMIT ?
    ), reports AS MATERIALIZED (
      SELECT recent.task_id,recent.number,CASE WHEN json_valid(r.result) THEN json_extract(r.result,'$.workspaceHygiene') END AS audit, CASE WHEN json_valid(r.result) THEN substr(json_extract(r.result,'$.provenance.queueId'),1,101) END AS queue_id, CASE WHEN json_valid(r.result) THEN CASE WHEN typeof(json_extract(r.result,'$.provenance.attemptNumber'))='integer' THEN json_extract(r.result,'$.provenance.attemptNumber') END END AS attempt_number, CASE WHEN json_valid(r.result) THEN CASE WHEN typeof(json_extract(r.result,'$.provenance.queueGeneration'))='integer' THEN json_extract(r.result,'$.provenance.queueGeneration') END END AS generation FROM recent JOIN attempt_results r ON r.task_id=recent.task_id AND r.number=recent.number
    ) SELECT task_id,number,queue_id,attempt_number,generation,CASE WHEN typeof(audit)='text' AND length(CAST(audit AS BLOB))<=16384 THEN audit END AS audit FROM reports`,
      )
      .all(bounded)
      .map((row) => {
        let audit = null;
        try {
          audit = row.audit ? JSON.parse(row.audit) : null;
        } catch {
          /* Неизвестный отчёт не публикуется. */
        }
        return {
          taskId: row.task_id,
          number: row.number,
          result: {
            workspaceHygiene: audit,
            provenance: { queueId: row.queue_id, attemptNumber: row.attempt_number, queueGeneration: row.generation },
          },
        };
      });
  }
  attemptResult(taskId, number) {
    const row = this.db
      .prepare('SELECT outcome,reason,result,finalized_at FROM attempt_results WHERE task_id=? AND number=?')
      .get(taskId, number);
    if (!row) return null;
    let result = null;
    try {
      result = JSON.parse(row.result);
    } catch {
      result = null;
    }
    return {
      outcome: row.outcome,
      reason: row.reason,
      result,
      finalizedAt: row.finalized_at,
    };
  }
  attemptResults(taskId) {
    return this.db
      .prepare('SELECT number,outcome,reason,result,finalized_at FROM attempt_results WHERE task_id=? ORDER BY number')
      .all(taskId)
      .map((row) => {
        let result = null;
        try {
          result = JSON.parse(row.result);
        } catch {
          result = null;
        }
        return {
          number: row.number,
          outcome: row.outcome,
          reason: row.reason,
          result,
          finalizedAt: row.finalized_at,
        };
      });
  }

  /** Все результаты попыток (по всем задачам), для расчёта метрик исполнителя по инстансу. */
  allAttemptResults() {
    return this.db
      .prepare('SELECT task_id,number,outcome,reason,result,finalized_at FROM attempt_results ORDER BY finalized_at')
      .all()
      .map((row) => {
        let result = null;
        try {
          result = JSON.parse(row.result);
        } catch {
          result = null;
        }
        return {
          taskId: row.task_id,
          number: row.number,
          outcome: row.outcome,
          reason: row.reason,
          result,
          finalizedAt: row.finalized_at,
        };
      });
  }

  /** Результаты попыток конкретного исполнителя (по result.executor). */
  attemptResultsByExecutor(executor) {
    return this.allAttemptResults().filter((a) => a.result && (a.result.executorId ?? a.result.executor) === executor);
  }
  /** Записать статистику одной завершённой попытки модели (собранную обёрткой воркера). */
  recordModelStats({ model, tokens, toolCalls, errors, toolErrors, delays, durationMs, outcome } = {}) {
    if (!model) return;
    this.db
      .prepare(
        'INSERT INTO model_stats (model,tokens,tool_calls,errors,tool_errors,delays,duration_ms,outcome,recorded_at) VALUES (?,?,?,?,?,?,?,?,?)',
      )
      .run(
        model,
        tokens ? JSON.stringify(tokens) : null,
        typeof toolCalls === 'number' ? toolCalls : 0,
        typeof errors === 'number' ? errors : 0,
        typeof toolErrors === 'number' ? toolErrors : 0,
        typeof delays === 'number' ? delays : 0,
        typeof durationMs === 'number' ? durationMs : 0,
        outcome,
        Date.now(),
      );
  }
  /** Агрегированная статистика по моделям: попытки, токены, ошибки, задержки, время. */
  modelStats() {
    return Store.readModelStats(this.db);
  }
  static readModelStats(db) {
    const rows = db
      .prepare(
        `SELECT model,
          COUNT(*) AS attempts,
          SUM(CASE WHEN outcome='completed' THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN outcome='failed' THEN 1 ELSE 0 END) AS failed,
          SUM(tool_calls) AS tool_calls,
          SUM(errors) AS errors,
          SUM(tool_errors) AS tool_errors,
          SUM(delays) AS delays,
          SUM(duration_ms) AS duration_ms,
          MAX(recorded_at) AS last_at
        FROM model_stats
        GROUP BY model
        ORDER BY attempts DESC`,
      )
      .all();
    return rows.map((row) => {
      let tokens = null;
      try {
        tokens = JSON.parse(row.tokens);
      } catch {
        tokens = null;
      }
      return {
        model: row.model,
        attempts: row.attempts,
        completed: row.completed,
        failed: row.failed,
        tokens,
        toolCalls: row.tool_calls || 0,
        errors: row.errors || 0,
        toolErrors: row.tool_errors || 0,
        delays: row.delays || 0,
        durationMs: row.duration_ms || 0,
        lastAt: row.last_at,
      };
    });
  }

  /** Запись события генерации (doc:118). Идемпотентна по (producer_id, event_id). */
  recordProbeSample(row) {
    return insertProbeSample(this.db, row);
  }

  probeSamples(executorId, limit) {
    return readProbeSamples(this.db, executorId, limit);
  }

  recordGenerationEvent(event = {}) {
    const {
      schemaVersion = 1,
      producerId = '',
      eventId = '',
      eventType = 'end',
      occurredAt = Date.now(),
      receivedAt = Date.now(),
      project = '',
      taskId = null,
      taskRevision = null,
      attemptId = null,
      executor = 'worker',
      configJson = null,
      sessionId = '',
      parentSessionId = null,
      role = '',
      logicalRequestId = '',
      physicalCallId = '',
      retryIndex = 0,
      model = '',
      subprovider = '',
      endpoint = '',
      origin = 'live',
      outcome = '',
      errorClass = null,
      tokens = null,
      usageSemantics = null,
      reportedEstimated = null,
      tokenizerId = null,
      durationMs = null,
      ttftMs = null,
      firstAnswerLatencyMs = null,
      streamDurationMs = null,
      decodeDurationMs = null,
      observationSource = null,
      observationVersion = null,
      timingJson = null,
    } = event;
    if (
      ![producerId, eventId, sessionId, logicalRequestId, physicalCallId, model, executor].every(
        (v) => typeof v === 'string' && v.trim() && v.length <= 512,
      ) ||
      !['start', 'update', 'end'].includes(eventType) ||
      !['live', 'probe', 'benchmark'].includes(origin) ||
      !Number.isSafeInteger(occurredAt) ||
      occurredAt <= 0 ||
      !Number.isSafeInteger(receivedAt) ||
      receivedAt <= 0
    )
      throw new TypeError('Неверная схема события генерации');
    const inserted = this.db
      .prepare(
        `INSERT INTO generation_events
          (schema_version,producer_id,event_id,event_type,occurred_at,received_at,project,task_id,task_revision,attempt_id,
           executor,config_json,session_id,parent_session_id,role,logical_request_id,physical_call_id,retry_index,
           model,subprovider,endpoint,origin,outcome,error_class,tokens_json,usage_semantics,reported_estimated,tokenizer_id,
           duration_ms,ttft_ms,first_answer_latency_ms,stream_duration_ms,decode_duration_ms,observation_source,observation_version,timing_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(producer_id, event_id) DO NOTHING`,
      )
      .run(
        schemaVersion,
        producerId,
        eventId,
        eventType,
        occurredAt,
        receivedAt,
        project,
        taskId,
        taskRevision,
        attemptId,
        executor,
        configJson,
        sessionId,
        parentSessionId,
        role,
        logicalRequestId,
        physicalCallId,
        Number.isFinite(retryIndex) ? retryIndex : 0,
        model,
        subprovider,
        endpoint,
        origin,
        outcome,
        errorClass,
        tokens ? JSON.stringify(tokens) : null,
        usageSemantics,
        reportedEstimated,
        tokenizerId,
        typeof durationMs === 'number' ? durationMs : null,
        typeof ttftMs === 'number' ? ttftMs : null,
        firstAnswerLatencyMs,
        streamDurationMs,
        decodeDurationMs,
        observationSource,
        observationVersion,
        timingJson,
      );
    return inserted.changes > 0;
  }

  /** Local samples persist even when outbound is disabled or at capacity. */
  recordGenerationAndEnqueue(event, outbound = null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = this.recordGenerationEvent(event);
      if (inserted && outbound) {
        this.retainApprovedOutbox(outbound);
        if (this.outboxScopedCount(outbound.prefix) >= outbound.maxRows) {
          this.db
            .prepare(
              `DELETE FROM outbox WHERE id = (SELECT id FROM outbox
            WHERE substr(event_id, 1, length(?)) = ? AND status IN ('sent','dead_letter')
            ORDER BY created_at ASC, id ASC LIMIT 1)`,
            )
            .run(outbound.prefix, outbound.prefix);
        }
        if (this.outboxScopedCount(outbound.prefix) < outbound.maxRows)
          this.outboxWrite({ producerId: event.producerId, eventId: outbound.eventId, payload: JSON.stringify(event) });
      }
      this.db.exec('COMMIT');
      return inserted;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Агрегаты по событиям генерации: по модели/конечной точке/исполнителю/профилю (SQL, не model_stats). */
  generationAggregates({ model, origin, role, executor, project, since } = {}) {
    const conditions = ["event_type = 'end'"];
    const params = [];
    if (model) {
      conditions.push('model = ?');
      params.push(model);
    }
    if (origin) {
      conditions.push('origin = ?');
      params.push(origin);
    }
    if (role) {
      conditions.push('role = ?');
      params.push(role);
    }
    for (const [field, value] of [
      ['executor', executor],
      ['project', project],
    ]) {
      if (value) {
        conditions.push(field + ' = ?');
        params.push(value);
      }
    }
    if (typeof since === 'number' && Number.isFinite(since)) {
      conditions.push('received_at >= ?');
      params.push(since);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT
           project, model, subprovider, endpoint, executor, role, origin, observation_source, observation_version,
           CASE WHEN event_id LIKE 'g1:session:%' THEN 'session'
                WHEN event_id LIKE 'g1:call:%' THEN 'physical-call'
                WHEN event_id LIKE 'g1:sdk-step:%' THEN 'sdk-step'
                ELSE 'legacy' END AS sample_kind,
           COUNT(*) AS steps,
           COUNT(ttft_ms) AS ttft_n,
           COUNT(first_answer_latency_ms) AS answer_n,
           COUNT(stream_duration_ms) AS stream_n,
           COUNT(decode_duration_ms) AS decode_n,
           COUNT(tokens_json) AS usage_n,
           json_group_array(ttft_ms) AS ttft_values,
           json_group_array(first_answer_latency_ms) AS answer_values,
           json_group_array(stream_duration_ms) AS stream_values,
           json_group_array(decode_duration_ms) AS decode_values,
           SUM(CASE WHEN outcome NOT IN ('completed','failed','cancelled') THEN 1 ELSE 0 END) AS unknown,
           SUM(CASE WHEN outcome='cancelled' THEN 1 ELSE 0 END) AS cancelled,
           SUM(CASE WHEN event_id LIKE 'g1:call:%' AND retry_index > 0 THEN 1 ELSE 0 END) AS retries,
           SUM(CASE WHEN outcome='completed' THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN outcome='failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN error_class IS NOT NULL THEN 1 ELSE 0 END) AS errors,
           SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.input') END) AS input_tokens,
           SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.output') END) AS output_tokens,
           SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.reasoning') END) AS reasoning_tokens,
           SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.cacheRead') END) AS cache_read_tokens,
           SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.cacheWrite') END) AS cache_write_tokens,
           COALESCE(SUM(duration_ms),0) AS duration_ms,
           MAX(occurred_at) AS measured_at, MAX(received_at) AS last_at
         FROM generation_events
         ${where}
         GROUP BY project, model, subprovider, endpoint, executor, role, origin, sample_kind, observation_source, observation_version
         ORDER BY steps DESC`,
      )
      .all(...params);
    const timing = (values) => {
      const sorted = JSON.parse(values)
        .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
        .sort((a, b) => a - b);
      const quantile = (q) => (sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)] : null);
      return { n: sorted.length, p50Ms: quantile(0.5), p95Ms: quantile(0.95) };
    };
    return rows.map((row) => ({
      project: row.project,
      model: row.model,
      sampleKind: row.sample_kind,
      samples: row.steps,
      transportRetriesKnown: row.sample_kind === 'sdk-step' ? false : null,
      timingState: !row.stream_n
        ? 'unknown'
        : Date.now() - row.measured_at > 86400000
          ? 'stale'
          : row.stream_n < 20
            ? 'insufficient'
            : 'available',
      timing: {
        source: row.observation_source,
        version: row.observation_version,
        ttft: timing(row.ttft_values),
        firstAnswer: timing(row.answer_values),
        stream: timing(row.stream_values),
        decode: timing(row.decode_values),
      },
      usageSamples: row.usage_n,
      measuredAt: row.measured_at,
      comparableWorkload: row.sample_kind === 'sdk-step' ? false : null,
      subprovider: row.subprovider,
      endpoint: row.endpoint,
      executor: row.executor,
      role: row.role,
      origin: row.origin,
      steps: row.steps,
      completed: row.completed,
      failed: row.failed,
      unknown: row.unknown,
      cancelled: row.cancelled,
      retries: row.retries,
      errors: row.errors,
      tokens:
        row.sample_kind === 'sdk-step' && !row.usage_n
          ? null
          : {
              input: row.input_tokens ?? (row.sample_kind === 'sdk-step' ? null : 0),
              output: row.output_tokens ?? (row.sample_kind === 'sdk-step' ? null : 0),
              reasoning: row.reasoning_tokens ?? (row.sample_kind === 'sdk-step' ? null : 0),
              cacheRead: row.cache_read_tokens ?? (row.sample_kind === 'sdk-step' ? null : 0),
              cacheWrite: row.cache_write_tokens ?? (row.sample_kind === 'sdk-step' ? null : 0),
            },
      durationMs: row.sample_kind === 'sdk-step' && !row.stream_n ? null : row.duration_ms || 0,
      lastAt: row.last_at,
    }));
  }

  /** Outbox: записать событие на доставку (идемпотентно). */
  outboxWrite({ producerId, eventId, payload, nextAt = Date.now() } = {}) {
    if (!producerId || !eventId || !payload) return false;
    return (
      this.db
        .prepare(
          `INSERT INTO outbox (producer_id,event_id,payload,status,attempts,last_error,next_at,created_at)
           VALUES (?,?,?,'pending',0,NULL,?,?)
           ON CONFLICT(producer_id, event_id) DO NOTHING`,
        )
        .run(producerId, eventId, payload, nextAt, Date.now())?.changes > 0
    );
  }

  outboxScopedCount(prefix, status = null) {
    return this.db
      .prepare(
        `SELECT count(*) AS n FROM outbox
      WHERE substr(event_id, 1, length(?)) = ? AND (? IS NULL OR status = ?)`,
      )
      .get(prefix, prefix, status, status).n;
  }

  retainApprovedOutbox({ prefix, retainAfter, maxRows }) {
    if (
      prefix !== 'g1-approved:' ||
      !Number.isSafeInteger(maxRows) ||
      maxRows < 1 ||
      maxRows > 10000 ||
      !Number.isSafeInteger(retainAfter)
    )
      return;
    this.db
      .prepare(`DELETE FROM outbox WHERE substr(event_id, 1, length(?)) = ? AND created_at < ?`)
      .run(prefix, prefix, retainAfter);
    // Capacity reduction: trim terminal rows first, then oldest still pending. Local samples remain unchanged.
    this.db
      .prepare(
        `DELETE FROM outbox WHERE id IN (SELECT id FROM outbox
      WHERE substr(event_id, 1, length(?)) = ? ORDER BY status = 'pending' DESC, created_at DESC, id DESC
      LIMIT -1 OFFSET ?)`,
      )
      .run(prefix, prefix, maxRows);
  }

  /** Outbox: pending записи, наступившие к моменту next_at, лимитом. */
  outboxPending({ limit = 100, now = Date.now(), eventIdPrefix = '' } = {}) {
    return this.db
      .prepare(
        `SELECT id,producer_id,event_id,payload,status,attempts,last_error,next_at,created_at,delivered_at
         FROM outbox
         WHERE status = 'pending' AND next_at <= ? AND substr(event_id, 1, length(?)) = ?
         ORDER BY next_at ASC
         LIMIT ?`,
      )
      .all(now, eventIdPrefix, eventIdPrefix, limit);
  }

  /** Outbox: пометить отправленным. */
  outboxMarkSent(id) {
    return this.db
      .prepare("UPDATE outbox SET status='sent', delivered_at=? WHERE id=? AND status='pending'")
      .run(Date.now(), id);
  }

  /** Outbox: увеличить попытки, запланировать повтор с backoff или dead_letter. */
  outboxMarkAttempt(id, { error, nextAt, maxAttempts = 8 } = {}) {
    const row = this.db.prepare('SELECT attempts FROM outbox WHERE id=?').get(id);
    if (!row) return 'missing';
    const attempts = (row.attempts ?? 0) + 1;
    if (attempts >= maxAttempts) {
      this.db
        .prepare("UPDATE outbox SET status='dead_letter', last_error=?, attempts=? WHERE id=?")
        .run(error ? String(error).slice(0, 1000) : null, attempts, id);
      return 'dead_letter';
    }
    this.db
      .prepare(
        "UPDATE outbox SET status='pending', last_error=?, attempts=?, next_at=? WHERE id=? AND status='pending'",
      )
      .run(error ? String(error).slice(0, 1000) : null, attempts, nextAt, id);
    return 'retry';
  }

  /** Outbox: размер очереди pending (для мониторинга). */
  outboxPendingCount() {
    const row = this.db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE status='pending'").get();
    return row ? row.c : 0;
  }

  /** Outbox: удалить старые sent/dead_letter записи (держит таблицу bounded). */
  outboxPrune({ olderThanMs, keepSent = 1000, keepDeadLetter = 200, eventIdPrefix = '' } = {}) {
    const scope = 'substr(event_id, 1, length(?)) = ?';
    const prefix = [eventIdPrefix, eventIdPrefix];
    let removed = 0;
    if (typeof olderThanMs === 'number' && Number.isFinite(olderThanMs)) {
      const cut = Date.now() - olderThanMs;
      removed += this.db
        .prepare(
          `DELETE FROM outbox WHERE ${scope} AND status IN ('sent','dead_letter') AND delivered_at IS NOT NULL AND delivered_at < ?`,
        )
        .run(...prefix, cut).changes;
    }
    for (const [status, keep] of [
      ['sent', keepSent],
      ['dead_letter', keepDeadLetter],
    ]) {
      removed += this.db
        .prepare(
          `DELETE FROM outbox WHERE ${scope} AND status=? AND id NOT IN (
          SELECT id FROM outbox WHERE ${scope} AND status=? ORDER BY id DESC LIMIT ?)`,
        )
        .run(...prefix, status, ...prefix, status, keep).changes;
    }
    return removed;
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Квотные пулы, наблюдения, резервы, расход (задача #818, этап 2)
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  /** Перестроить in-memory кэш пулов из SQLite (вызывается в конструкторе). */
  _rebuildQuotaPoolCache() {
    this._quotaPools.clear();
    const rows = this.db.prepare('SELECT * FROM quota_pools ORDER BY id').all();
    for (const row of rows) {
      this._quotaPools.set(row.id, {
        id: row.id,
        provider: row.provider,
        account: row.account,
        endpoint: row.endpoint,
        scope: row.scope,
        unit: row.unit,
        windowMs: row.window_ms,
        resetAt: row.reset_at,
        limit: row.limit,
        used: row.used,
        remaining: row.remaining,
        source: row.source,
        observedAt: row.observed_at,
        ttlMs: row.ttl_ms,
        trust: row.trust,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
  }

  /** Ключ уникальности пула: (provider, account, endpoint, scope). */
  _quotaPoolKey({ provider, account, endpoint, scope }) {
    return `${provider}\0${account}\0${endpoint}\0${scope ?? ''}`;
  }

  /** Создать или обновить квотный пул. Upsert по (provider, account, endpoint, scope). */
  setQuotaPool({
    provider,
    account,
    endpoint,
    scope = '',
    unit = 'tokens',
    limit = 0,
    windowMs = 0,
    resetAt = 0,
    source = 'estimated',
    trust = 'unknown',
    ttlMs = 0,
  } = {}) {
    if (!provider || !account || !endpoint) {
      throw Object.assign(new Error('setQuotaPool: provider, account и endpoint обязательны'), {
        statusCode: 400,
      });
    }
    const now = Date.now();
    const existing = this._findPoolByKey(provider, account, endpoint, scope);
    const row = {
      provider,
      account,
      endpoint,
      scope,
      unit,
      limit: Number(limit) || 0,
      windowMs: Number(windowMs) || 0,
      resetAt: Number(resetAt) || 0,
      used: existing ? existing.used : 0,
      remaining: existing ? existing.remaining : 0,
      source,
      observedAt: now,
      ttlMs: Number(ttlMs) || 0,
      trust,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    if (existing) {
      this.db
        .prepare(
          `UPDATE quota_pools SET
            unit=?, window_ms=?, reset_at=?, "limit"=?, used=?, remaining=?, source=?, observed_at=?, ttl_ms=?, trust=?, updated_at=?
          WHERE id=?`,
        )
        .run(
          row.unit,
          row.windowMs,
          row.resetAt,
          row.limit,
          row.used,
          row.remaining,
          row.source,
          row.observedAt,
          row.ttlMs,
          row.trust,
          row.updatedAt,
          existing.id,
        );
      this._quotaPools.set(existing.id, { ...row, id: existing.id });
      return { ...row, id: existing.id };
    }
    const info = this.db
      .prepare(
        `INSERT INTO quota_pools
          (provider,account,endpoint,scope,unit,window_ms,reset_at,"limit",used,remaining,source,observed_at,ttl_ms,trust,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.provider,
        row.account,
        row.endpoint,
        row.scope,
        row.unit,
        row.windowMs,
        row.resetAt,
        row.limit,
        row.used,
        row.remaining,
        row.source,
        row.observedAt,
        row.ttlMs,
        row.trust,
        row.createdAt,
        row.updatedAt,
      );
    const id = info.lastInsertRowid;
    this._quotaPools.set(id, { ...row, id });
    return { ...row, id };
  }

  /** Найти пул по ключу (provider, account, endpoint, scope) в кэше. */
  _findPoolByKey(provider, account, endpoint, scope) {
    for (const pool of this._quotaPools.values()) {
      if (
        pool.provider === provider &&
        pool.account === account &&
        pool.endpoint === endpoint &&
        pool.scope === (scope ?? '')
      ) {
        return pool;
      }
    }
    return null;
  }

  /** Получить квотный пул по ключу или null. */
  getQuotaPool(provider, account, endpoint, scope = '') {
    const pool = this._findPoolByKey(provider, account, endpoint, scope);
    if (!pool) return null;
    return this._poolSnapshot(pool);
  }

  /** Список всех квотных пулов. */
  listQuotaPools() {
    return [...this._quotaPools.values()].map((pool) => this._poolSnapshot(pool));
  }

  /** Удалить квотный пул по id. */
  removeQuotaPool(id) {
    const pool = this._quotaPools.get(Number(id));
    if (!pool) return false;
    this.db.prepare('DELETE FROM quota_pools WHERE id=?').run(Number(id));
    this._quotaPools.delete(Number(id));
    return true;
  }

  /** Краткая запись пула для отдачи наружу (без внутренних полей кэша). */
  _poolSnapshot(pool) {
    return {
      id: pool.id,
      provider: pool.provider,
      account: pool.account,
      endpoint: pool.endpoint,
      scope: pool.scope,
      unit: pool.unit,
      windowMs: pool.windowMs,
      resetAt: pool.resetAt,
      limit: pool.limit,
      used: pool.used,
      remaining: pool.remaining,
      source: pool.source,
      observedAt: pool.observedAt,
      ttlMs: pool.ttlMs,
      trust: pool.trust,
      createdAt: pool.createdAt,
      updatedAt: pool.updatedAt,
    };
  }

  /** Записать наблюдение расхода/остатка квоты для пула. */
  observeQuota(poolId, { kind = 'measured', tokens = {}, remaining = null, source = '', at = Date.now() } = {}) {
    const pool = this._quotaPools.get(Number(poolId));
    if (!pool) {
      throw Object.assign(new Error(`quota pool ${poolId} не найден`), { statusCode: 404 });
    }
    const total =
      Number(tokens.input ?? 0) +
      Number(tokens.output ?? 0) +
      Number(tokens.reasoning ?? 0) +
      Number(tokens.cacheRead ?? 0) +
      Number(tokens.cacheWrite ?? 0);
    this.db
      .prepare(
        `INSERT INTO quota_observations
          (pool_id,kind,tokens_json,total,remaining,source,at)
        VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        Number(poolId),
        kind,
        JSON.stringify(tokens),
        total,
        remaining === null ? null : Number(remaining),
        source,
        Number(at),
      );
    // Обновить observed_at/trust пула при fraîche наблюдении.
    if (source) {
      const trust = source === 'explicit' ? 'known' : source === 'observed' ? 'estimated' : pool.trust;
      this.db
        .prepare('UPDATE quota_pools SET observed_at=?, trust=COALESCE(?,trust), updated_at=? WHERE id=?')
        .run(Number(at), trust, Number(at), Number(poolId));
      pool.observedAt = Number(at);
      pool.trust = trust;
      pool.updatedAt = Number(at);
      this._quotaPools.set(Number(poolId), pool);
    }
    return { poolId: Number(poolId), kind, total, remaining, source, at: Number(at) };
  }

  /** Получить наблюдения пула с момента since (ms). */
  getQuotaObservation(poolId, since = 0) {
    const rows = this.db
      .prepare(`SELECT * FROM quota_observations WHERE pool_id=? AND at >= ? ORDER BY at ASC`)
      .all(Number(poolId), Number(since));
    return rows.map((row) => ({
      id: row.id,
      poolId: row.pool_id,
      kind: row.kind,
      tokens: row.tokens_json ? JSON.parse(row.tokens_json) : {},
      total: row.total,
      remaining: row.remaining,
      source: row.source,
      at: row.at,
    }));
  }

  /** Атомарно зарезервировать квоту пула. Бросает 409 при недостатке/неизвестном лимите. */
  reserveQuota({ poolId, taskId, attemptId = '', tokens = 0, ttlMs = 0 } = {}) {
    const pool = this._quotaPools.get(Number(poolId));
    if (!pool) {
      throw Object.assign(new Error(`quota pool ${poolId} не найден`), { statusCode: 404 });
    }
    const need = Number(tokens) || 0;
    if (need <= 0) {
      throw Object.assign(new Error('reserveQuota: токены должны быть больше 0'), { statusCode: 400 });
    }
    // Консервативная политика: неизвестный лимит — отказ.
    if (!Number.isFinite(pool.limit) || pool.limit <= 0) {
      throw Object.assign(new Error('Неизвестный лимит квоты — консервативный отказ резерва'), {
        statusCode: 409,
      });
    }
    const now = Date.now();
    const activeReserved = this._sumActiveReservations(Number(poolId));
    const available = pool.limit - pool.used - activeReserved;
    if (available < need) {
      throw Object.assign(new Error(`Недостаточно квоты: доступно ${available}, нужно ${need}`), {
        statusCode: 409,
      });
    }
    const expiresAt = ttlMs && Number.isFinite(ttlMs) ? now + Number(ttlMs) : 0;
    const info = this.db
      .prepare(
        `INSERT INTO quota_reservations
          (pool_id,task_id,attempt_id,tokens,status,created_at,settled_at,released_at,expires_at)
        VALUES (?,?,?,?,'active',?,NULL,NULL,?)`,
      )
      .run(Number(poolId), String(taskId ?? ''), String(attemptId ?? ''), need, now, expiresAt);
    const id = info.lastInsertRowid;
    const reservation = {
      id,
      poolId: Number(poolId),
      taskId: String(taskId ?? ''),
      attemptId: String(attemptId ?? ''),
      tokens: need,
      status: 'active',
      createdAt: now,
      settledAt: null,
      releasedAt: null,
      expiresAt,
    };
    return reservation;
  }

  /** Сумма активных резервов пула (токены). */
  _sumActiveReservations(poolId) {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(tokens),0) AS s FROM quota_reservations WHERE pool_id=? AND status='active'")
      .get(poolId);
    return Number(row?.s ?? 0);
  }

  /** Завершить резерв: статус settled, used пула уменьшается на actualTokens, разница释放. */
  settleQuota(reservationId, actualTokens) {
    const reservation = this.db.prepare('SELECT * FROM quota_reservations WHERE id=?').get(Number(reservationId));
    if (!reservation) {
      throw Object.assign(new Error(`reservation ${reservationId} не найден`), { statusCode: 404 });
    }
    if (reservation.status !== 'active') {
      throw Object.assign(new Error(`reservation ${reservationId} уже в статусе ${reservation.status}`), {
        statusCode: 409,
      });
    }
    const actual = Number(actualTokens) || 0;
    const pool = this._quotaPools.get(Number(reservation.pool_id));
    if (!pool) {
      throw Object.assign(new Error(`quota pool ${reservation.pool_id} не найден`), { statusCode: 404 });
    }
    const now = Date.now();
    this.db
      .prepare("UPDATE quota_reservations SET status='settled', settled_at=? WHERE id=?")
      .run(now, Number(reservationId));
    // Уменьшаем used пула на фактически израсходованное, а не на зарезервировано.
    pool.used = Math.max(0, pool.used + actual);
    pool.remaining = Math.max(0, pool.limit - pool.used);
    pool.updatedAt = now;
    this.db
      .prepare('UPDATE quota_pools SET used=?, remaining=?, updated_at=? WHERE id=?')
      .run(pool.used, pool.remaining, pool.updatedAt, pool.id);
    this._quotaPools.set(pool.id, pool);
    return {
      id: Number(reservationId),
      status: 'settled',
      actualTokens: actual,
      reservedTokens: reservation.tokens,
      releasedTokens: Math.max(0, reservation.tokens - actual),
    };
  }

  /** Освободить резерв: статус released, used не меняется. */
  releaseQuota(reservationId) {
    const reservation = this.db.prepare('SELECT * FROM quota_reservations WHERE id=?').get(Number(reservationId));
    if (!reservation) {
      throw Object.assign(new Error(`reservation ${reservationId} не найден`), { statusCode: 404 });
    }
    if (reservation.status !== 'active') {
      throw Object.assign(new Error(`reservation ${reservationId} уже в статусе ${reservation.status}`), {
        statusCode: 409,
      });
    }
    const now = Date.now();
    this.db
      .prepare("UPDATE quota_reservations SET status='released', released_at=? WHERE id=?")
      .run(now, Number(reservationId));
    return { id: Number(reservationId), status: 'released' };
  }

  /** Пометить истёкшие активные резервы как expired. */
  expireReservations(now = Date.now()) {
    const rows = this.db
      .prepare(`SELECT id FROM quota_reservations WHERE status='active' AND expires_at>0 AND expires_at<=?`)
      .all(Number(now));
    for (const row of rows) {
      this.db.prepare("UPDATE quota_reservations SET status='expired' WHERE id=?").run(row.id);
    }
    return rows.length;
  }

  /** Восстановление резервов после рестарта: активные резервы задач, которые не running
   *  и без результата попытки —释放 (expired). Живые не трогаем. */
  reconcileReservations({ liveAttempts = [] } = {}) {
    const live = new Set(liveAttempts.map(String));
    const rows = this.db
      .prepare(`SELECT r.id, r.task_id, r.attempt_id FROM quota_reservations r WHERE r.status='active'`)
      .all();
    const released = [];
    for (const row of rows) {
      const taskId = String(row.task_id);
      const attemptId = String(row.attempt_id);
      // Живой вызов — не трогаем (crash recovery без потери ещё работающего).
      if (live.has(`${taskId}#${attemptId}`) || live.has(taskId)) continue;
      // Проверяем, есть ли финализированный результат попытки — тогда резерв уже закрыт.
      let hasResult = false;
      if (attemptId) {
        const attempt = this.db
          .prepare('SELECT finalized_at FROM attempt_results WHERE task_id=? AND number=?')
          .get(taskId, Number(attemptId));
        if (attempt) hasResult = true;
      }
      if (hasResult) continue;
      this.db.prepare("UPDATE quota_reservations SET status='expired' WHERE id=?").run(row.id);
      released.push({ id: row.id, taskId, attemptId });
    }
    return released;
  }

  /** Записать расход квоты идемпотентно по physical_call_id (replay не удваивает). */
  recordQuotaUsage({ poolId, taskId, attemptId = '', physicalCallId, tokens = {}, kind = '', origin = 'live' } = {}) {
    if (!physicalCallId) {
      throw Object.assign(new Error('recordQuotaUsage: physical_call_id обязателен'), {
        statusCode: 400,
      });
    }
    const pool = this._quotaPools.get(Number(poolId));
    if (!pool) {
      throw Object.assign(new Error(`quota pool ${poolId} не найден`), { statusCode: 404 });
    }
    const total =
      Number(tokens.input ?? 0) +
      Number(tokens.output ?? 0) +
      Number(tokens.reasoning ?? 0) +
      Number(tokens.cacheRead ?? 0) +
      Number(tokens.cacheWrite ?? 0);
    const now = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO quota_usage
          (pool_id,task_id,attempt_id,physical_call_id,tokens_json,total,kind,origin,at)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(physical_call_id) DO NOTHING`,
      )
      .run(
        Number(poolId),
        String(taskId ?? ''),
        String(attemptId ?? ''),
        String(physicalCallId),
        JSON.stringify(tokens),
        total,
        kind,
        origin,
        now,
      );
    const inserted = info.changes > 0;
    if (inserted) {
      // Увеличить used пула только при новой записи (не при replay).
      pool.used = Math.max(0, pool.used + total);
      pool.remaining = Math.max(0, pool.limit - pool.used);
      pool.updatedAt = now;
      this.db
        .prepare('UPDATE quota_pools SET used=?, remaining=?, updated_at=? WHERE id=?')
        .run(pool.used, pool.remaining, pool.updatedAt, pool.id);
      this._quotaPools.set(pool.id, pool);
    }
    return { inserted, physicalCallId: String(physicalCallId), total, origin };
  }

  /** Суммарный расход пула с момента since (ms). */
  getQuotaUsage(poolId, since = 0) {
    const row = this.db
      .prepare(
        `SELECT
          COALESCE(SUM(total),0) AS total,
          SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.input') END) AS input,
          SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.output') END) AS output,
          SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.reasoning') END) AS reasoning,
          SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.cacheRead') END) AS cacheRead,
          SUM(CASE WHEN json_valid(tokens_json) THEN json_extract(tokens_json,'$.cacheWrite') END) AS cacheWrite
        FROM quota_usage WHERE pool_id=? AND at >= ?`,
      )
      .get(Number(poolId), Number(since));
    return {
      poolId: Number(poolId),
      total: Number(row?.total ?? 0),
      tokens: {
        input: Number(row?.input ?? 0),
        output: Number(row?.output ?? 0),
        reasoning: Number(row?.reasoning ?? 0),
        cacheRead: Number(row?.cacheRead ?? 0),
        cacheWrite: Number(row?.cacheWrite ?? 0),
      },
      since: Number(since),
    };
  }

  /** Снимок всех пулов для мониторинга: limit, used, remaining, trust, source, ttl, активные резервы, флаг unknown. */
  quotaSnapshot() {
    const pools = [];
    for (const pool of this._quotaPools.values()) {
      const activeReserved = this._sumActiveReservations(pool.id);
      const remaining = Math.max(0, pool.limit - pool.used - activeReserved);
      pools.push({
        id: pool.id,
        provider: pool.provider,
        account: pool.account,
        endpoint: pool.endpoint,
        scope: pool.scope,
        unit: pool.unit,
        limit: pool.limit,
        used: pool.used,
        remaining,
        source: pool.source,
        trust: pool.trust,
        observedAt: pool.observedAt,
        ttlMs: pool.ttlMs,
        expired: pool.ttlMs > 0 && pool.observedAt > 0 && Date.now() - pool.observedAt > pool.ttlMs,
        activeReservations: activeReserved,
        unknown: pool.trust === 'unknown' || pool.limit <= 0,
      });
    }
    return pools;
  }
}
