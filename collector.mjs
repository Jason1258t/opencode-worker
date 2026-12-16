import fs from 'node:fs';
import path from 'node:path';
import { onTelemetry } from './providers.mjs';

/**
 * Коллектор событий генерации (задача #672, doc:118).
 *
 * Подписывается на хук telemetry (`providers.onTelemetry`) и собирает события из:
 *  - usage.json попытки — дерево сессий с ролями (ведущий, исполнители) и фактической моделью;
 *  - progress.json — общий прогресс попытки;
 *  - событий onTelemetry — физические обращения к модели (контрольный запрос, шаг, токены, ошибка, Retry-After).
 *
 * Каждый шаг модели/сессия записывается отдельной строкой generation_events с actual model,
 * sessionId, role, physicalCallId/logicalRequestId/retryIndex, затем дублируется в локальную
 * durable outbox (store.outboxWrite) для фоновой доставки в Supabase (analysis repo adapter #761).
 * Не блокирует runner/задачу: ошибки записи/доставки пишутся в outbox, не в outcome задачи.
 */

export class Collector {
  /**
   * @param {object} opts
   * @param {import('./store.mjs').Store} opts.store — Store (recordGenerationEvent, outboxWrite).
   * @param {import('./analytics.mjs').AnalysisClient} opts.analysisClient — клиент доставки в Supabase.
   * @param {string} opts.producerId — идентификатоProducenta (хост:инстанс).
   * @param {function} opts.contextFor — (telemetryEvent) => {project, taskId, taskRevision, attemptId, sessionId, parentSessionId, role, logicalRequestId, physicalCallId, retryIndex, executor, origin}
   * @param {function} opts.log — функция логирования (без секретов).
   */
  constructor({ store, analysisClient, producerId = 'worker', contextFor = () => ({}), log = () => {} } = {}) {
    this.store = store ?? null;
    this.analysisClient = analysisClient ?? null;
    this.producerId = producerId || 'worker';
    this.contextFor = typeof contextFor === 'function' ? contextFor : () => ({});
    this.log = typeof log === 'function' ? log : () => {};
    this.subscribed = false;
    this.enabled = Boolean(this.store);
  }

  /** Подписаться на хук telemetry. Вызвать один раз при старте воркера. */
  subscribe() {
    if (this.subscribed) return;
    const unsubscribe = onTelemetry((event) => this.handleTelemetry(event));
    this._unsubscribe = unsubscribe;
    this.subscribed = true;
    this.log('collector: подписка на telemetry оформлена');
  }

  /** Отписаться. */
  unsubscribe() {
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
      this.subscribed = false;
    }
  }

  /** Обработчик события telemetry: не бросает исключений. */
  async handleTelemetry(event = {}) {
    if (!this.enabled) return;
    try {
      const ctx = this.contextFor(event) ?? {};
      const record = this._buildRecord(event, ctx);
      if (!record) return;
      // Идемпотентная запись в génération events (UNIQUE producer_id, event_id).
      const inserted = this.store.recordGenerationEvent(record);
      // В outbox на доставку — всегда (даже при дубле, outboxWrite идемпотентен).
      this.store.outboxWrite({
        producerId: this.producerId,
        eventId: record.eventId,
        payload: JSON.stringify(record),
        nextAt: Date.now(),
      });
      // Прямая доставка (если настроены credentials); сбой → outbox уже содержит событие.
      if (this.analysisClient) {
        void this.analysisClient.deliver(record).catch(() => {
          /* доставка в фоне; не прерываем вызов telemetry. */
        });
      }
      if (!inserted) this.log(`collector: дубль события ${record.eventId} пропущен (идемпотентность)`);
    } catch (e) {
      // Коллектор nunca не ломает вызов провайдера/раннера.
      this.log(`collector: ошибка обработки telemetry: ${String(e?.message ?? e).slice(0, 300)}`);
    }
  }

  /** Записать итог по дереву сессий из usage.json (вызывается runner'ом при завершении попытки). */
  async recordUsageTree({ attemptDir, context } = {}) {
    if (!this.enabled || !attemptDir) return;
    let rows;
    try {
      rows = JSON.parse(fs.readFileSync(path.join(attemptDir, 'usage.json'), 'utf8'));
    } catch {
      return; // usage.json нет — не ошибка задачи
    }
    if (!Array.isArray(rows) || !rows.length) return;
    let progress = {};
    try {
      progress = JSON.parse(fs.readFileSync(path.join(attemptDir, 'progress.json'), 'utf8'));
    } catch {
      /* progress.json опционален. */
    }
    for (const row of rows.slice(0, 256)) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      const record = {
        eventId: `${context.attemptId ?? ''}:${row.role ?? 'session'}:${row.startedAt ?? 0}:${Math.random().toString(36).slice(2, 8)}`,
        eventType: 'end',
        occurredAt: row.finishedAt ?? row.startedAt ?? Date.now(),
        receivedAt: Date.now(),
        ...context,
        executor: context.executor ?? 'worker',
        sessionId: row.sessionId ?? context.sessionId ?? '',
        parentSessionId: context.parentSessionId ?? null,
        role: row.role ?? (row.sessionId && row.sessionId !== context.sessionId ? 'исполнитель' : 'ведущий'),
        model: row.model ?? context.model ?? '',
        subprovider: '',
        endpoint: '',
        origin: 'live',
        outcome: row.status ?? 'completed',
        tokens: {
          input: row.tokens?.input ?? 0,
          output: row.tokens?.output ?? 0,
          reasoning: row.tokens?.reasoning ?? 0,
          cacheRead: row.tokens?.cacheRead ?? 0,
          cacheWrite: row.tokens?.cacheWrite ?? 0,
        },
        usageSemantics: 'reported',
        reportedEstimated: 'reported',
        durationMs:
          Number.isFinite(row.startedAt) && Number.isFinite(row.finishedAt) ? row.finishedAt - row.startedAt : null,
        ttftMs: null,
      };
      // logical_request_id / physical_call_id — из контекста попытки.
      if (!record.logicalRequestId) record.logicalRequestId = context.attemptId ?? '';
      if (!record.physicalCallId) record.physicalCallId = `${context.attemptId ?? ''}:${record.sessionId}`;
      this.handleTelemetry(record);
    }
    // Агрегированный прогресс попытки как отдельное событие.
    if (progress && progress.model) {
      this.handleTelemetry({
        ...context,
        eventId: `${context.attemptId ?? ''}:progress:${Date.now()}`,
        eventType: 'end',
        occurredAt: progress.updatedAt ?? Date.now(),
        receivedAt: Date.now(),
        sessionId: context.sessionId ?? progress.sessionId ?? '',
        role: context.role ?? 'ведущий',
        model: progress.model,
        origin: 'live',
        outcome: progress.state === 'error' ? 'failed' : 'completed',
        tokens: progress.tokens ?? null,
        usageSemantics: 'estimated',
        reportedEstimated: 'estimated',
        durationMs: progress.durationMs ?? null,
        errors: progress.errors,
        toolCalls: progress.toolCalls,
        toolErrors: progress.toolErrors,
        delays: progress.delays,
      });
    }
  }

  /** Построить génération-запись из события telemetry + контекста. */
  _buildRecord(event, ctx) {
    const eventId = event.id || ctx.eventId || `${this.producerId}:${event.at ?? Date.now()}`;
    if (!eventId) return null;
    const tokens = event.tokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    return {
      schemaVersion: 1,
      producerId: this.producerId,
      eventId,
      eventType: event.eventType ?? (event.kind === 'probe' ? 'end' : 'end'),
      occurredAt: event.at ?? Date.now(),
      receivedAt: Date.now(),
      project: ctx.project ?? '',
      taskId: ctx.taskId ?? null,
      taskRevision: ctx.taskRevision ?? null,
      attemptId: ctx.attemptId ?? null,
      executor: ctx.executor ?? event.executor ?? 'worker',
      configJson: ctx.configJson ?? null,
      sessionId: ctx.sessionId ?? event.session ?? '',
      parentSessionId: ctx.parentSessionId ?? null,
      role: ctx.role ?? event.role ?? '',
      logicalRequestId: ctx.logicalRequestId ?? event.logicalRequestId ?? event.session ?? '',
      physicalCallId: ctx.physicalCallId ?? event.physicalCallId ?? event.id ?? '',
      retryIndex: ctx.retryIndex ?? event.retryIndex ?? 0,
      model: ctx.model ?? event.key ?? event.model ?? '',
      subprovider: ctx.subprovider ?? '',
      endpoint: ctx.endpoint ?? '',
      origin: ctx.origin ?? event.origin ?? 'live',
      outcome: ctx.outcome ?? (event.error ? 'failed' : 'completed'),
      errorClass: event.error?.class ?? ctx.errorClass ?? null,
      tokens,
      usageSemantics: ctx.usageSemantics ?? null,
      reportedEstimated: ctx.reportedEstimated ?? null,
      tokenizerId: ctx.tokenizerId ?? null,
      durationMs: event.durationMs ?? null,
      ttftMs: event.ttftMs ?? null,
    };
  }
}

/** Создать контекст из попытки воркера (вызывать на каждом шаге/завершении). */
export function attemptContext({
  project,
  taskId,
  taskRevision,
  attemptNumber,
  attempt,
  sessionId,
  role,
  origin = 'live',
} = {}) {
  const provider = attempt?.provider ?? '';
  const model = attempt?.model ?? '';
  return {
    project,
    taskId,
    taskRevision: String(taskRevision ?? ''),
    attemptId: `${taskId ?? ''}#${attemptNumber ?? ''}`,
    executor: 'worker',
    sessionId: sessionId ?? '',
    parentSessionId: null,
    role: role ?? 'ведущий',
    logicalRequestId: `${taskId ?? ''}#${attemptNumber ?? ''}`,
    physicalCallId: `${provider ?? ''}:${model ?? ''}:${attemptNumber ?? ''}`,
    retryIndex: attempt?.retryCount ?? 0,
    model,
    subprovider: '',
    endpoint: '',
    origin,
  };
}
