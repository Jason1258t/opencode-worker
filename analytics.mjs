import { createHash } from 'node:crypto';

// Separate from all pre-existing g1:/legacy rows. Namespace is scoped to the exact approved endpoint.
export const APPROVED_ANALYTICS_PREFIX = 'g1-approved:';
const MAX_BODY_BYTES = 256 * 1024;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const canonicalEvent = /^g1:(?:call|session):[0-9a-f]{64}$/;

function exactReceiver(baseUrl, approvedReceiver) {
  try {
    const base = new URL(baseUrl);
    if (
      base.protocol !== 'https:' ||
      base.username ||
      base.password ||
      base.pathname !== '/' ||
      base.search ||
      base.hash
    )
      return null;
    const endpoint = new URL('/v1/analytics/events', base).href;
    return endpoint === approvedReceiver ? endpoint : null;
  } catch {
    return null;
  }
}

function eligible(event) {
  return (
    event?.origin === 'live' &&
    event.eventType === 'end' &&
    canonicalEvent.test(event.eventId ?? '') &&
    ['main', 'freellmapi'].includes(event.executor) &&
    Boolean(event.attemptId && event.taskId && event.sessionId)
  );
}

export class AnalysisClient {
  constructor({
    baseUrl,
    approvedReceiver,
    sendEnabled = false,
    serviceRoleKey,
    store,
    producerId = 'worker',
    outboxMax = 10000,
    retryBaseMs = 5000,
    retryMaxMs = 3600000,
    fetcher = globalThis.fetch,
  } = {}) {
    this.receiver = exactReceiver(baseUrl, approvedReceiver);
    this.sendEnabled = sendEnabled === true;
    this.serviceRoleKey = typeof serviceRoleKey === 'string' ? serviceRoleKey.trim() : '';
    this.store = store ?? null;
    this.producerId = producerId || 'worker';
    this.outboxMax = Number.isSafeInteger(outboxMax) && outboxMax > 0 ? Math.min(outboxMax, 10000) : 10000;
    this.retryBaseMs = Number.isFinite(retryBaseMs) ? retryBaseMs : 5000;
    this.retryMaxMs = Number.isFinite(retryMaxMs) ? retryMaxMs : 3600000;
    this.fetcher = fetcher;
    this.delivering = false;
    this.abort = new AbortController();
  }

  get queuePrefix() {
    return this.receiver
      ? APPROVED_ANALYTICS_PREFIX + createHash('sha256').update(this.receiver).digest('hex') + ':'
      : null;
  }
  stop() {
    this.abort.abort();
  }
  enabled() {
    return Boolean(
      !this.abort.signal.aborted && this.sendEnabled && this.receiver && this.serviceRoleKey && this.store,
    );
  }
  status() {
    return {
      configured: this.enabled(),
      localGeneration: Boolean(this.store),
      delivery: !this.sendEnabled ? 'local-only' : this.enabled() ? 'approved' : 'blocked',
      pending: this.queuePrefix ? (this.store?.outboxScopedCount(this.queuePrefix, 'pending') ?? 0) : 0,
      maxApprovedRows: this.outboxMax,
      retentionMs: RETENTION_MS,
    };
  }
  queueOptions(event) {
    if (!this.enabled() || !eligible(event) || event.producerId !== this.producerId) return null;
    return {
      prefix: APPROVED_ANALYTICS_PREFIX,
      eventId: this.queuePrefix + event.eventId,
      maxRows: this.outboxMax,
      retainAfter: Date.now() - RETENTION_MS,
    };
  }

  /** Maintenance applies to new approved rows even while delivery is disabled or misconfigured. */
  async drainOutbox({ limit = 50, now = Date.now() } = {}) {
    const result = { drained: 0, sent: 0, deadLetter: 0 };
    if (!this.store || this.delivering) return result;
    this.store.retainApprovedOutbox({
      prefix: APPROVED_ANALYTICS_PREFIX,
      retainAfter: now - RETENTION_MS,
      maxRows: this.outboxMax,
    });
    if (!this.enabled()) return result;
    this.delivering = true;
    try {
      const rows = this.store.outboxPending({
        limit: Math.max(0, Math.min(50, Number.isSafeInteger(limit) ? limit : 50)),
        now,
        eventIdPrefix: this.queuePrefix,
      });
      for (const row of rows) {
        if (this.abort.signal.aborted) break;
        result.drained++;
        try {
          const event = JSON.parse(row.payload);
          if (
            !eligible(event) ||
            event.producerId !== this.producerId ||
            row.producer_id !== this.producerId ||
            row.event_id !== this.queuePrefix + event.eventId
          ) {
            this.store.outboxMarkAttempt(row.id, { error: 'invalid-approved-envelope', maxAttempts: 1 });
            result.deadLetter++;
            continue;
          }
          await this._send(event);
          this.store.outboxMarkSent(row.id);
          result.sent++;
        } catch (error) {
          if (this.abort.signal.aborted) break;
          const action = this.store.outboxMarkAttempt(row.id, {
            error: /^HTTP [0-9]{3}$/.test(error?.message ?? '') ? error.message : 'delivery-failed',
            nextAt: now + Math.max(1, Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (row.attempts ?? 0))),
          });
          if (action === 'dead_letter') result.deadLetter++;
        }
      }
    } finally {
      this.delivering = false;
    }
    return result;
  }

  async _send(event) {
    if (!this.enabled() || !eligible(event)) throw new Error('delivery-not-approved');
    const body = JSON.stringify({
      producer_id: this.producerId,
      schema_version: 1,
      event_id: event.eventId,
      event_type: 'end',
      occurred_at: event.occurredAt,
      received_at: event.receivedAt,
      project: event.project,
      task_id: event.taskId,
      attempt_id: event.attemptId,
      executor: event.executor,
      session_id: event.sessionId,
      parent_session_id: event.parentSessionId ?? null,
      role: event.role,
      logical_request_id: event.logicalRequestId,
      physical_call_id: event.physicalCallId,
      retry_index: event.retryIndex ?? 0,
      model: event.model,
      origin: 'live',
      outcome: event.outcome,
      error_class: event.errorClass ?? null,
      tokens_json: event.tokens ? JSON.stringify(event.tokens) : null,
      usage_semantics: event.usageSemantics ?? null,
      reported_estimated: event.reportedEstimated ?? null,
      duration_ms: event.durationMs ?? null,
      ttft_ms: event.ttftMs ?? null,
    });
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new Error('body-too-large');
    const response = await this.fetcher(this.receiver, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${this.serviceRoleKey}`,
        'Content-Type': 'application/json',
        apikey: this.serviceRoleKey,
      },
      body,
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
  }
}
