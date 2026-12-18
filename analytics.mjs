/**
 * Клиент доставки событий генерации в analysis repo adapter #761 (Supabase).
 *
 * Доставка через HTTP POST на `ocwAnalyticsUrl` с autorзацией service-role ключа.
 * Ключ хранится только на сервере воркера: не попадает в браузер, не пишется в логи.
 * Nunca не блокирует runner/задачу: при сбое событие уходит в локальную durable outbox
 * (store.outboxWrite) и доставляется фоново с backoff.
 *
 * Интерфейс Supabase не жёстко задан задачей #761 в этом репозитории, поэтому клиент
 * шлет события generación в теле JSON по одной; при наличии специального эндпоинта
 * batch-адаптера — можно заменить transport без изменения вызовов.
 */

/** Максимальное тело одного запроса (байт). */
const MAX_BODY_BYTES = 256 * 1024;

/** Секретные поля, которые не попадают в тело/логи. */
const SECRET_FIELDS = new Set(['serviceRoleKey', 'ocwAnalyticsServiceRoleKey', 'apiKey', 'token', 'key']);

/** Обрезать/скрыть секреты в объекте перед логированием (не в теле запроса — тело не секретное). */
function redactForLog(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return String(value).replace(/(?:nvapi-|gh[pousr]_)[A-Za-z0-9_-]+/g, '[скрыто]');
  }
  if (Array.isArray(value)) return value.map(redactForLog);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_FIELDS.has(k.toLowerCase())) out[k] = '[скрыто]';
      else out[k] = redactForLog(v);
    }
    return out;
  }
  return value;
}

export class AnalysisClient {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl — базовый URL analysis repo adapter #761 в Supabase (https).
   * @param {string} opts.serviceRoleKey — service-role ключ (только сервер ворка).
   * @param {object} opts.store — Store (для outboxWrite при сбое доставки).
   * @param {string} opts.producerId — идентификатоProducenta (например, хост:instanse).
   * @param {number} opts.retryBaseMs — базовая задержка повтора.
   * @param {number} opts.retryMaxMs — максимальная задержка повтора.
   * @param {function} opts.log — функция логирования (без секретов).
   */
  constructor({
    baseUrl,
    serviceRoleKey,
    store,
    producerId = 'worker',
    retryBaseMs = 5000,
    retryMaxMs = 3600000,
    log = () => {},
  } = {}) {
    this.baseUrl = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    this.serviceRoleKey = typeof serviceRoleKey === 'string' ? serviceRoleKey : '';
    this.store = store ?? null;
    this.producerId = producerId || 'worker';
    this.retryBaseMs = Number.isFinite(retryBaseMs) ? retryBaseMs : 5000;
    this.retryMaxMs = Number.isFinite(retryMaxMs) ? retryMaxMs : 3600000;
    this.log = typeof log === 'function' ? log : () => {};
    this.delivering = false;
  }

  /** Настроена ли доставка (есть URL и ключ). Без credentials — работа не блокируется. */
  enabled() {
    return Boolean(this.baseUrl && this.serviceRoleKey);
  }

  /** Статус для снимка/лога (без ключа). */
  status() {
    return {
      configured: this.enabled(),
      url: this.baseUrl ? this.baseUrl.slice(0, 200) : null,
    };
  }

  /** Доставить сводку оценки исполнителя (#683) как отдельное событие аналитики.
   * Не бросает: сбой → outbox. task_id/executor несут личность исполнителя,
   * а поля оценки (firstPassRate, utility, статус, n, coverage и т.п.) — в теле.
   */
  async deliverExecutorSummary({ executor, assessment, producerId = 'worker', taskId = null, attemptId = null } = {}) {
    const event = {
      eventId: `${producerId}:executor-summary:${executor}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      eventType: 'end',
      occurredAt: Date.now(),
      receivedAt: Date.now(),
      executor,
      taskId,
      attemptId,
      origin: 'live',
      outcome: assessment.status,
      errorClass: null,
      tokens: null,
      usageSemantics: 'estimated',
      reportedEstimated: 'estimated',
      durationMs: null,
      ttftMs: null,
      // Поля оценки исполнителя #683 (не секреты).
      _assessment: {
        policyVersion: assessment.policyVersion,
        executor: assessment.executor,
        harness: assessment.harness,
        taskBucket: assessment.taskBucket,
        configVersion: assessment.configVersion,
        taskProfile: assessment.taskProfile,
        complexity: assessment.complexity,
        status: assessment.status,
        n: assessment.n,
        nAccepted: assessment.nAccepted,
        nFirstPass: assessment.nFirstPass,
        nRegressed: assessment.nRegressed,
        firstPassRate: assessment.firstPassRate,
        acceptanceRate: assessment.acceptanceRate,
        regressionRate: assessment.regressionRate,
        avgAttempts: assessment.avgAttempts,
        tokensPerAccepted: assessment.tokensPerAccepted,
        timePerAcceptedMs: assessment.timePerAcceptedMs,
        avgModelMs: assessment.avgModelMs,
        avgToolMs: assessment.avgToolMs,
        avgQueueMs: assessment.avgQueueMs,
        qLocal: assessment.qLocal,
        qLocalLower: assessment.qLocalLower,
        rRaw: assessment.rRaw,
        rLower: assessment.rLower,
        utility: assessment.utility,
        passesGate: assessment.passesGate,
        stableEnough: assessment.stableEnough,
        confidence: assessment.confidence,
        coverage: assessment.coverage,
        measuredAt: assessment.measuredAt,
        dataAsOf: assessment.dataAsOf,
        stale: assessment.stale,
        sources: assessment.sources,
      },
    };
    return this.deliver(event);
  }

  /** Доставить одно событие. Nunca не бросает: сбой → outbox, runner не прерывается. */
  async deliver(event = {}) {
    if (!this.enabled()) {
      this.store?.outboxWrite({
        producerId: this.producerId,
        eventId: event.eventId ?? event.id ?? `${this.producerId}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
        payload: JSON.stringify(event),
        nextAt: Date.now(),
      });
      return { ok: false, reason: 'no_credentials', outbox: true };
    }
    try {
      await this._send(event);
      return { ok: true, reason: 'delivered' };
    } catch (e) {
      this.store?.outboxWrite({
        producerId: this.producerId,
        eventId: event.eventId ?? event.id ?? `${this.producerId}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
        payload: JSON.stringify(event),
        nextAt: Date.now() + this.retryBaseMs,
      });
      this.log(`analytika: доставка не удалась, событие в outbox: ${redactForLog(String(e?.message ?? e))}`);
      return { ok: false, reason: 'outbox', error: String(e?.message ?? e) };
    }
  }

  /** Доставить все pending события из outbox (фоновый дренаж с backoff). */
  async drainOutbox({ limit = 50, now = Date.now(), eventIdPrefix = '' } = {}) {
    if (!this.enabled() || !this.store) return { drained: 0, sent: 0, deadLetter: 0 };
    if (this.delivering) return { drained: 0, sent: 0, deadLetter: 0, busy: true };
    this.delivering = true;
    let sent = 0,
      deadLetter = 0,
      drained = 0;
    try {
      let batch;
      while (
        drained < limit &&
        (batch = this.store.outboxPending({ limit: limit - drained, now, eventIdPrefix })).length
      ) {
        drained += batch.length;
        for (const row of batch) {
          let event;
          try {
            event = JSON.parse(row.payload);
          } catch {
            event = { id: row.event_id, payload: row.payload };
          }
          try {
            await this._send(event);
            this.store.outboxMarkSent(row.id);
            sent++;
          } catch (e) {
            const action = this.store.outboxMarkAttempt(row.id, {
              error: String(e?.message ?? e),
              nextAt: now + Math.max(1, Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (row.attempts ?? 0))),
            });
            if (action === 'dead_letter') deadLetter++;
          }
        }
      }
    } finally {
      this.delivering = false;
    }
    // Хранить outbox bounded: удалить старые terminal записи.
    try {
      this.store.outboxPrune({ olderThanMs: 7 * 24 * 60 * 60 * 1000, eventIdPrefix });
    } catch {
      /* prune не блокирует доставку. */
    }
    return { drained, sent, deadLetter };
  }

  async _send(event = {}) {
    const body = JSON.stringify({
      producer_id: this.producerId,
      schema_version: event.schemaVersion ?? 1,
      event_id: event.eventId ?? event.id,
      event_type: event.eventType ?? 'end',
      occurred_at: event.occurredAt ?? event.at ?? Date.now(),
      received_at: event.receivedAt ?? Date.now(),
      project: event.project ?? '',
      task_id: event.taskId ?? null,
      task_revision: event.taskRevision ?? null,
      attempt_id: event.attemptId ?? null,
      executor: event.executor ?? 'worker',
      config_json: event.configJson ?? null,
      session_id: event.sessionId ?? '',
      parent_session_id: event.parentSessionId ?? null,
      role: event.role ?? '',
      logical_request_id: event.logicalRequestId ?? '',
      physical_call_id: event.physicalCallId ?? '',
      retry_index: event.retryIndex ?? 0,
      model: event.model ?? '',
      subprovider: event.subprovider ?? '',
      endpoint: event.endpoint ?? '',
      origin: event.origin ?? 'live',
      outcome: event.outcome ?? '',
      error_class: event.errorClass ?? null,
      tokens_json: (event.tokensJson ?? event.tokens) ? JSON.stringify(event.tokens) : null,
      usage_semantics: event.usageSemantics ?? null,
      reported_estimated: event.reportedEstimated ?? null,
      tokenizer_id: event.tokenizerId ?? null,
      duration_ms: event.durationMs ?? null,
      ttft_ms: event.ttftMs ?? null,
    });
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('событие превышает лимит тела');
    const response = await fetch(new URL('/v1/analytics/events', this.baseUrl), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.serviceRoleKey}`,
        'Content-Type': 'application/json',
        apikey: this.serviceRoleKey,
      },
      body,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
  }
}

/** Неокритичный лог без секретов. */
export function makeLog(prefix = 'analytika') {
  return (message) => console.log(`${prefix}: ${redactForLog(message)}`);
}
