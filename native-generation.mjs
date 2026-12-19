/** Метаданные шагов SDK OpenCode: без содержимого и без предположений о сетевых повторах. */
import { createHash } from 'node:crypto';
import { modelName } from './opencode-events.mjs';
import { stepTokens } from './token-usage.mjs';

const time = (n) => (Number.isSafeInteger(n) && n > 0 ? n : null);
const interval = (a, b) => (a !== null && b !== null && b >= a ? b - a : null);
const minimum = (a, b) => (a === null ? b : b === null ? a : Math.min(a, b));
function errorClass(error) {
  const status = error?.statusCode ?? error?.status ?? error?.data?.statusCode;
  if (status === 429) return 'rate-limit';
  if (status >= 500 && status <= 599) return 'server';
  const code = error?.code ?? error?.name ?? error?.type;
  if (['TimeoutError', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(code)) return 'timeout';
  if (['AbortError', 'Abort'].includes(code)) return 'cancelled';
  if (['ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'NetworkError'].includes(code)) return 'network';
  return 'unknown';
}

export class NativeGeneration {
  constructor({ version = null, onChange = () => {} } = {}) {
    this.version = version;
    this.onChange = onChange;
    this.steps = new Map();
  }

  accept(event, { replay = false, parentSessionId = null } = {}) {
    const d = event?.data;
    if (!d?.sessionID || typeof event.type !== 'string') return;
    if (['session.execution.failed', 'session.execution.interrupted'].includes(event.type)) {
      for (const row of this.steps.values()) {
        if (row.sessionId !== d.sessionID || row.endedAt !== null) continue;
        row.endedAt = time(event.created);
        row.outcome = event.type.endsWith('interrupted') ? 'cancelled' : 'failed';
        row.errorClass = row.outcome === 'cancelled' ? 'cancelled' : errorClass(d.error);
      }
      this.changed();
      return;
    }
    if (!d.assistantMessageID) return;
    const kind = event.type.replace(/^session\./, '');
    if (!/^(step\.|text\.delta$|reasoning\.delta$|tool\.input\.delta$)/.test(kind)) return;
    const key = d.sessionID + ':' + d.assistantMessageID;
    let row = this.steps.get(key);
    if (!row) {
      if (this.steps.size >= 4096) return;
      row = {
        id: 'sdk:' + createHash('sha256').update(key).digest('hex'),
        sessionId: d.sessionID,
        parentSessionId,
        model: null,
        requestAt: null,
        firstTokenAt: null,
        firstAnswerAt: null,
        streamEndAt: null,
        endedAt: null,
        outcome: 'unknown',
        errorClass: null,
        tokens: null,
        observationSource: 'opencode-sdk',
        observationVersion: this.version,
      };
      this.steps.set(key, row);
    }
    const at = time(event.created);
    if (kind === 'step.started') {
      row.requestAt = minimum(row.requestAt, time(d.started));
      row.model ||= modelName(d.model) || null;
    }
    // В 2.1.4 дельты эфемерны. Полный текст из replay не восстанавливает первое появление.
    if (
      !replay &&
      /^(text|reasoning|tool\.input)\.delta$/.test(kind) &&
      typeof d.delta === 'string' &&
      d.delta.length
    ) {
      row.firstTokenAt = minimum(row.firstTokenAt, at);
      if (kind === 'text.delta' && d.delta.trim()) row.firstAnswerAt = minimum(row.firstAnswerAt, at);
    }
    if (kind === 'step.streamed') row.streamEndAt = minimum(row.streamEndAt, at);
    if (['step.ended', 'step.failed'].includes(kind)) {
      row.endedAt = minimum(row.endedAt, at);
      row.outcome = kind === 'step.ended' ? 'completed' : 'failed';
      row.errorClass = kind === 'step.failed' ? errorClass(d.error) : null;
      row.tokens = stepTokens(d.tokens) ?? row.tokens;
    }
    if (row.endedAt !== null && row.model) this.changed();
  }

  changed() {
    const rows = this.rows();
    const signature = JSON.stringify(rows);
    if (signature === this.signature) return;
    this.signature = signature;
    this.onChange(rows);
  }

  rows() {
    return [...this.steps.values()]
      .filter((r) => r.endedAt !== null && r.model)
      .map((r) => ({
        ...r,
        ttftMs: interval(r.requestAt, r.firstTokenAt),
        firstAnswerLatencyMs: interval(r.requestAt, r.firstAnswerAt),
        streamDurationMs: interval(r.requestAt, r.streamEndAt),
        decodeDurationMs: interval(r.firstTokenAt, r.streamEndAt),
        // step.ended ждёт инструменты; это не граница ответа модели.
        durationMs: interval(r.requestAt, r.streamEndAt),
      }));
  }
}
