import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { onTelemetry } from './providers.mjs';

export const GENERATION_EVENT_PREFIX = 'g1:';
const tokenFields = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'];
const finiteCount = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
const stamp = (n) => (finiteCount(n) > 0 ? n : null);
const id = (v) => (typeof v === 'string' && v.length <= 512 && v.trim() && !/[\n\r]/.test(v) ? v : null);
const hash = (fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const tokens = (v) =>
  v && typeof v === 'object' && tokenFields.some((name) => finiteCount(v[name]) !== null)
    ? Object.fromEntries(tokenFields.map((name) => [name, finiteCount(v[name])]))
    : null;
const knownOutcome = (value) => (['completed', 'failed', 'cancelled'].includes(value) ? value : 'unknown');

export class Collector {
  constructor({ store, producerId = 'worker', outbound = () => null, log = () => {} } = {}) {
    this.store = store;
    this.producerId = producerId;
    this.outbound = outbound;
    this.log = log;
    this.nativeSnapshots = new Map();
  }

  subscribe() {
    this._unsubscribe ??= onTelemetry((event) => this.handleTelemetry(event));
  }

  unsubscribe() {
    this._unsubscribe?.();
    this._unsubscribe = null;
  }

  persist(record) {
    if (!this.store) return 'unavailable';
    if (!record) {
      this.log('collector: недостоверная идентичность или форма события; запись пропущена');
      return 'invalid';
    }
    try {
      return this.store.recordGenerationAndEnqueue(record, this.outbound(record)) ? 'stored' : 'duplicate';
    } catch (e) {
      const kind = e instanceof TypeError ? 'invalid' : 'unavailable';
      this.log(
        kind === 'invalid' ? 'collector: событие не прошло проверку схемы' : 'collector: локальная запись недоступна',
      );
      return kind;
    }
  }

  /** Физический вызов несёт ID от источника. Пробы не принадлежат ни одной текущей попытке. */
  handleTelemetry(event = {}) {
    // Dedicated probe history is local and never enters generation analytics or dispatch.
    if (event.kind === 'probe' && event.workload === 'speed-probe') return 'separate-speed-probe';
    const origin = event.origin ?? (event.kind === 'probe' ? 'probe' : null);
    const physical = id(event.physicalCallId);
    const model = id(event.model ?? event.key);
    const occurred = stamp(event.at);
    const type = event.eventType ?? 'end';
    const attempt = origin === 'live' ? id(event.attemptId) : null;
    const project = origin === 'live' ? id(event.project) : '';
    const session =
      origin === 'live' ? id(event.session) : (id(event.session) ?? (physical && 'probe:' + hash([physical])));
    const executor = origin === 'live' ? id(event.executor) : 'control';
    if (
      !physical ||
      !model ||
      !occurred ||
      !session ||
      !executor ||
      !['live', 'probe', 'benchmark'].includes(origin) ||
      !['start', 'update', 'end'].includes(type) ||
      (origin === 'live' && (!attempt || !project)) ||
      (type === 'update' && !id(event.id))
    )
      return this.persist(null);
    const eventId =
      GENERATION_EVENT_PREFIX + 'call:' + hash([attempt, physical, type, type === 'update' ? event.id : null]);
    return this.persist({
      producerId: this.producerId,
      eventId,
      eventType: type,
      occurredAt: occurred,
      receivedAt: Date.now(),
      project,
      taskId: attempt ? id(event.taskId) : null,
      attemptId: attempt,
      executor,
      sessionId: session,
      parentSessionId: id(event.parentSessionId),
      role: id(event.role) ?? '',
      logicalRequestId: id(event.logicalRequestId) ?? physical,
      physicalCallId: physical,
      retryIndex: finiteCount(event.retryIndex) ?? 0,
      model,
      origin,
      outcome: knownOutcome(
        event.outcome ?? (event.error ? 'failed' : event.kind === 'probe' && type === 'end' ? 'completed' : null),
      ),
      errorClass: id(event.error?.class),
      tokens: tokens(event.tokens),
      usageSemantics: id(event.usageSemantics),
      reportedEstimated: id(event.reportedEstimated),
      durationMs: finiteCount(event.durationMs),
      ttftMs: finiteCount(event.ttftMs),
      firstAnswerLatencyMs: finiteCount(event.firstAnswerLatencyMs),
      streamDurationMs: finiteCount(event.streamDurationMs),
      decodeDurationMs: finiteCount(event.decodeDurationMs),
      observationSource: id(event.observationSource),
      observationVersion: id(event.observationVersion),
    });
  }

  /** Снимок runner: только метаданные подтверждённых SDK-шагов, не physical-call. */
  async recordNativeGeneration({ attemptDir, context } = {}) {
    if (!this.store || !attemptDir || !context?.attemptId) return [];
    let rows, snapshot;
    try {
      const handle = await fs.open(
        path.join(attemptDir, 'generation.json'),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return [this.persist(null)];
        snapshot = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
        if (this.nativeSnapshots.get(context.attemptId) === snapshot) return [];
        const buffer = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== stat.size) return [this.persist(null)];
        rows = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
      } finally {
        await handle.close();
      }
    } catch (e) {
      return e.code === 'ENOENT' ? [] : [this.persist(null)];
    }
    if (!Array.isArray(rows) || rows.length > 4096) return [this.persist(null)];
    const results = rows.map((row) => {
      if (
        !id(row?.id) ||
        !id(row.sessionId) ||
        !id(row.model) ||
        !stamp(row.endedAt) ||
        row.observationSource !== 'opencode-sdk'
      )
        return this.persist(null);
      const eventId = GENERATION_EVENT_PREFIX + 'sdk-step:' + hash([context.attemptId, row.id]);
      const parent = id(row.parentSessionId);
      return this.persist({
        ...context,
        producerId: this.producerId,
        eventId,
        eventType: 'end',
        occurredAt: row.endedAt,
        receivedAt: Date.now(),
        sessionId: row.sessionId,
        parentSessionId: parent,
        role: parent ? 'исполнитель' : 'ведущий',
        logicalRequestId: row.id,
        physicalCallId: row.id,
        model: row.model,
        origin: 'live',
        outcome: knownOutcome(row.outcome),
        errorClass: id(row.errorClass),
        tokens: tokens(row.tokens),
        usageSemantics: 'sdk-reported-unknown-overlap',
        reportedEstimated: row.tokens ? 'reported' : null,
        durationMs: finiteCount(row.durationMs),
        ttftMs: finiteCount(row.ttftMs),
        firstAnswerLatencyMs: finiteCount(row.firstAnswerLatencyMs),
        streamDurationMs: finiteCount(row.streamDurationMs),
        decodeDurationMs: finiteCount(row.decodeDurationMs),
        observationSource: 'opencode-sdk',
        observationVersion: id(row.observationVersion),
        timingJson: JSON.stringify(
          Object.fromEntries(
            ['requestAt', 'firstTokenAt', 'firstAnswerAt', 'streamEndAt', 'endedAt'].map((k) => [k, stamp(row[k])]),
          ),
        ),
      });
    });
    if (!results.includes('unavailable')) {
      this.nativeSnapshots.set(context.attemptId, snapshot);
      if (this.nativeSnapshots.size > 256) this.nativeSnapshots.delete(this.nativeSnapshots.keys().next().value);
    }
    return results;
  }

  /** Итог по сессии из дерева OpenCode — не физический вызов и не доказательство приёмки. */
  async recordUsageTree({ attemptDir, context, terminalEvidence = false } = {}) {
    if (!this.store || !attemptDir || !context?.attemptId || !context.executor || !context.project) return [];
    let rows;
    try {
      const handle = await fs.open(
        path.join(attemptDir, 'usage.json'),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 1024 * 1024) return [this.persist(null)];
        const buffer = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== stat.size) return [this.persist(null)];
        rows = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
      } finally {
        await handle.close();
      }
    } catch (e) {
      return e.code === 'ENOENT' ? [] : [this.persist(null)];
    }
    if (!Array.isArray(rows) || rows.length > 256) return [this.persist(null)];
    return rows.map((row) => {
      const sessionId = id(row?.sessionId);
      const model = id(row?.model);
      const started = stamp(row?.startedAt);
      const finished = stamp(row?.finishedAt);
      const occurredAt = finished ?? started;
      if (!sessionId || !model || !occurredAt) return this.persist(null);
      const eventId = GENERATION_EVENT_PREFIX + 'session:' + hash([context.attemptId, sessionId]);
      const parent = id(row.parentSessionId);
      return this.persist({
        ...context,
        producerId: this.producerId,
        eventId,
        eventType: 'end',
        occurredAt,
        receivedAt: Date.now(),
        sessionId,
        parentSessionId: parent,
        role: parent ? 'исполнитель' : 'ведущий',
        model,
        origin: 'live',
        logicalRequestId: context.attemptId,
        physicalCallId: eventId, // историческое обязательное поле sink; тип образца отделён в /stats
        outcome: terminalEvidence ? knownOutcome(row.status) : 'unknown',
        tokens: tokens(row.tokens),
        usageSemantics: 'reported',
        reportedEstimated: 'reported',
        durationMs: started && finished && finished >= started ? finished - started : null,
      });
    });
  }
}

export function attemptContext({ project, taskId, attemptNumber, attempt } = {}) {
  const executor = attempt?.executorId ?? { nvidia: 'main', freellmapi: 'freellmapi' }[attempt?.provider];
  if (!id(project) || !id(taskId) || !stamp(attemptNumber) || !id(executor)) return null;
  return { project, taskId, attemptId: taskId + '#' + attemptNumber, executor };
}
