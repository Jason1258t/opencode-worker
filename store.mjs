import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assessTask, eligiblePairs, FREE_LLM_QUOTA_RESERVE } from './assessment.mjs';

export const ACTIVE = ['pending', 'blocked', 'running'];
export const TERMINAL = ['completed', 'failed', 'cancelled'];

export const SLOT_NVIDIA = 'nvidia';
export const SLOT_FREELLM = 'freellmapi';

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
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, dev_id INTEGER NOT NULL,
        status TEXT NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL, queue_at INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS active_dev ON tasks(project,dev_id)
        WHERE status IN ('pending','blocked','running');
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempt_results (task_id TEXT NOT NULL, number INTEGER NOT NULL,
        outcome TEXT NOT NULL, reason TEXT, result TEXT NOT NULL, finalized_at INTEGER NOT NULL,
        PRIMARY KEY (task_id, number));`);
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
    this._nvidiaKey = opts.nvidiaKey ?? null;
    this._freellmapiKey = opts.freellmapiKey ?? null;
    // Локальный учёт зарезервированного бюджета FreeLLMAPI (токены). Не складывается с NVIDIA.
    this._freellmapiReservedTokens = 0;
    this._quotas = opts.quotas ?? {};
    this._readiness = opts.readiness ?? {};
    this._providers = opts.providers ?? null;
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
    const { provider, providers, quotas, readiness } = options;
    const now = Date.now();
    const candidates = this.list().filter(
      (t) => ['pending', 'blocked'].includes(t.status) && (t.notBefore ?? 0) <= now,
    );
    if (!provider) return candidates[0] ?? null;

    const effProviders = providers ?? this._defaultProviders();
    const effQuotas = quotas ?? this._quotas;
    const effReadiness = readiness ?? this._readiness;
    const busy = this._busyProviders();

    for (const task of candidates) {
      let assessment;
      try {
        assessment = assessTask({ task });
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
        assessment,
        providers: effProviders,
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
      .prepare('SELECT data FROM tasks ORDER BY COALESCE(queue_at, created), rowid')
      .all()
      .map((r) => JSON.parse(r.data));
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
    this.db.prepare('UPDATE tasks SET status=?,data=? WHERE id=?').run(task.status, JSON.stringify(task), id);
    return task;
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
    const rows = this.db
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
}
