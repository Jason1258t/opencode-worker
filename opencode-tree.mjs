/** Только подтверждённое дерево ведущей сессии: у каждого исполнителя свой durable cursor. */
import { NativeGeneration } from './native-generation.mjs';
import { SessionProjection } from './opencode-events.mjs';
import { SessionFailureGuard, SessionSilenceGuard } from './loop.mjs';
import { TokenUsage, totalTokens } from './token-usage.mjs';

const USAGE_FIELDS = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'];
const USAGE_TEXT_MAX = 200;

export class OpenCodeTree {
  constructor({
    sessionId,
    request,
    readLog,
    onStalled = () => {},
    onUsage,
    onGeneration,
    observationVersion,
    childIdleTimeoutMs = 600000,
    ...options
  }) {
    this.root = sessionId;
    this.generation = new NativeGeneration({ version: observationVersion, onChange: onGeneration });
    this.usage = new TokenUsage(sessionId, onUsage);
    this.redact = typeof options.redact === 'function' ? options.redact : (value) => String(value);
    /** Итоговый статус сессии дерева: completed/failed; ставится последним событием этой сессии. */
    this.sessionStatus = new Map();
    this.request = request;
    this.readLog = readLog;
    this.projection = new SessionProjection({ sessionId, ...options });
    this.cursors = new Map([[sessionId, 0]]);
    this.pending = new Map();
    this.ctrl = new AbortController();
    this.closed = false;
    this.boundary = 0;
    this.seedable = new Set();
    this.failureGuard = new SessionFailureGuard();
    this.silenceGuard = new SessionSilenceGuard({ timeoutMs: childIdleTimeoutMs });
    this.onStalled = onStalled;
    this.replayStalls = new Map();
    this.replaying = false;
    /** Лимит контекста модели, полученный от OpenCode API /api/model, ключ — "providerID/modelId". */
    this.contextLimitByModel = new Map();
    /** Ключ текущей моделиleading сессии, чтобы не запрашивать лимит повторно. */
    this.currentModelKey = null;
  }

  /** Лимит контекста текущей модели из данных OpenCode (не дублируем свою таблицу лимитов). */
  async contextLimitFor(model) {
    if (!model || typeof model.id !== 'string') return null;
    const key = `${model.providerID ?? ''}/${model.id}`;
    if (this.contextLimitByModel.has(key)) return this.contextLimitByModel.get(key);
    let limit = null;
    try {
      const { data } = await this.request('/api/model');
      const entry = Array.isArray(data)
        ? data.find((m) => String(m.id ?? '') === model.id && String(m.providerID ?? '') === (model.providerID ?? ''))
        : null;
      limit = entry?.limit?.context ?? null;
    } catch {
      /* OpenCode не отдал каталог моделей — лимит остаётся неизвестным. */
    }
    this.contextLimitByModel.set(key, limit);
    return limit;
  }

  /** При смене моделиleading сессии запрашиваем у OpenCode её лимит контекста. */
  noteModel(model) {
    if (!model || typeof model.id !== 'string') return;
    const key = `${model.providerID ?? ''}/${model.id}`;
    if (key === this.currentModelKey) return;
    this.currentModelKey = key;
    void this.contextLimitFor(model).then((limit) => {
      if (!this.closed) this.usage.setContextLimit(limit);
    });
  }

  register(info) {
    if (!this.projection.registerSession(info)) return false;
    if (info.id !== this.root) this.silenceGuard.register(info.id);
    if (!this.cursors.has(info.id)) this.cursors.set(info.id, 0);
    return true;
  }

  /** Ссылка из subagent metadata — подсказка; право на дочернюю сессию подтверждает API parentID. */
  ensureOwned(id, depth = 0) {
    if (this.closed || typeof id !== 'string' || !id.startsWith('ses') || depth > 8) return Promise.resolve(false);
    if (this.projection.sessions.has(id)) return Promise.resolve(true);
    if (this.pending.has(id)) return this.pending.get(id);
    const result = (async () => {
      try {
        const { data } = await this.request(`/api/session/${encodeURIComponent(id)}`, { signal: this.ctrl.signal });
        if (data?.id !== id || !data.parentID || data.parentID === id) return false;
        if (!(await this.ensureOwned(data.parentID, depth + 1))) return false;
        return this.register(data);
      } catch {
        return false;
      } finally {
        this.pending.delete(id);
      }
    })();
    this.pending.set(id, result);
    return result;
  }

  accept(event) {
    if (this.closed) return;
    const d = event?.data;
    if (!d) return;
    if (event.type === 'session.created' && this.register({ ...d, id: d.sessionID })) this.seedable.add(d.sessionID);
    if (d.model) this.noteModel(d.model);
    if (!this.projection.sessions.has(d.sessionID)) return;
    const seq = event?.durable?.seq;
    // До первого обрыва видим самое начало новой работы: этот настоящий seq безопасно пропускает старый журнал.
    if (this.boundary && this.seedable.has(d.sessionID) && Number.isInteger(seq)) {
      this.cursors.set(d.sessionID, seq);
      this.seedable.delete(d.sessionID);
    }
    if (!this.boundary || event.created >= this.boundary)
      this.generation.accept(event, { parentSessionId: this.projection.sessions.get(d.sessionID)?.parentID ?? null });
    this.usage.accept(event);
    this.noteStatus(event);
    this.projection.accept(event);
    this.checkFailure(event);
    this.silenceGuard.accept(event);
    const child = d.metadata?.sessionID;
    if (typeof child === 'string' && !this.projection.sessions.has(child)) void this.ensureOwned(child);
  }

  /** Последнее состояние сессии по её событиям: успешный шаг — completed, сбой шага/исполнения — failed. */
  noteStatus(event) {
    const id = event?.data?.sessionID;
    const type = event?.type;
    if (typeof id !== 'string' || typeof type !== 'string') return;
    if (['session.step.failed', 'session.execution.failed', 'session.error'].includes(type))
      this.sessionStatus.set(id, 'failed');
    else if (type === 'session.execution.started') this.sessionStatus.set(id, 'running');
    else if (type === 'session.execution.interrupted') this.sessionStatus.set(id, 'cancelled');
    else if (['session.step.ended', 'session.execution.ended', 'session.execution.succeeded'].includes(type))
      this.sessionStatus.set(id, 'completed');
  }

  usageText(value, max = USAGE_TEXT_MAX) {
    return this.redact(String(value)).replace(/\s+/g, ' ').trim().slice(0, max);
  }

  /**
   * Итог по сессиям дерева для финального транскрипта: роль, название, модель, статус, границы,
   * токены по категориям и число шагов. Пустые сессии без шагов и токенов не попадают.
   */
  usageRows() {
    const totals = this.usage.sessionTotals();
    const rows = [];
    for (const [id, info] of this.projection.sessions) {
      const sum = totals.get(id);
      if (!sum || (!sum.steps && !totalTokens(sum.tokens))) continue;
      const tokens = {};
      for (const field of USAGE_FIELDS) tokens[field] = sum.tokens[field] ?? 0;
      const root = !info.parentID;
      rows.push({
        sessionId: id,
        parentSessionId: info.parentID ?? null,
        role: root ? 'ведущий' : 'исполнитель',
        title: this.usageText(root ? 'Ведущая сессия' : info.title || 'Сессия исполнителя'),
        model: info.model ? this.usageText(info.model) : null,
        status: this.sessionStatus.get(id) ?? 'unknown',
        startedAt: Number.isFinite(sum.startedAt) ? sum.startedAt : null,
        finishedAt: Number.isFinite(sum.finishedAt) ? sum.finishedAt : null,
        tokens,
        steps: sum.steps,
      });
    }
    rows.sort((a, b) => (a.role === b.role ? (a.startedAt ?? 0) - (b.startedAt ?? 0) : a.role === 'ведущий' ? -1 : 1));
    return rows;
  }

  checkFailure(event) {
    const stalled = this.failureGuard.accept(event);
    if (!stalled) return;
    const info = { ...stalled, parentId: this.projection.sessions.get(stalled.sessionId)?.parentID };
    if (this.replaying) this.replayStalls.set(stalled.sessionId, info);
    else this.onStalled(info);
  }

  /** Только тишина модели у подтверждённых потомков; ожидающий инструмент таймер не расходует. */
  checkSilence() {
    if (this.closed || this.replaying) return;
    for (const stalled of this.silenceGuard.check())
      this.onStalled({ ...stalled, parentId: this.projection.sessions.get(stalled.sessionId)?.parentID });
  }

  async discover(signal) {
    // BFS включает возобновлённых потомков без нового session.created и не доверяет одному имени агента.
    const visited = new Set();
    for (const parent of this.cursors.keys()) {
      if (visited.has(parent)) continue;
      visited.add(parent);
      let cursor;
      do {
        const params = new URLSearchParams({ parentID: parent, limit: '100' });
        if (cursor) params.set('cursor', cursor);
        const page = await this.request(`/api/session?${params}`, { signal });
        for (const info of page?.data ?? []) if (info.parentID === parent) this.register(info);
        cursor = page?.cursor?.next;
      } while (cursor && this.cursors.size < 256);
    }
  }

  async replay(apply, signal) {
    this.replaying = true;
    try {
      await this.discover(signal);
      for (const [id, cursor] of this.cursors) {
        await this.readLog(id, cursor, signal, (event) => {
          if (event?.data?.sessionID !== id) return;
          if (apply) this.usage.accept(event);
          if (apply && (!this.boundary || event.created >= this.boundary)) {
            if (event.type === 'session.created') this.register({ ...event.data, id });
            this.generation.accept(event, {
              replay: true,
              parentSessionId: this.projection.sessions.get(id)?.parentID ?? null,
            });
            this.projection.accept(event, { replay: true });
            this.checkFailure(event);
            this.silenceGuard.accept(event, { replay: true });
          }
          const seq = event?.durable?.seq;
          if (Number.isInteger(seq)) this.cursors.set(id, Math.max(this.cursors.get(id) ?? 0, seq));
        });
      }
      this.flush();
    } finally {
      this.replaying = false;
      // История может содержать уже преодолённый сбой: решаем только после всего replay.
      for (const [id, info] of this.replayStalls)
        if (!this.closed && this.failureGuard.sessions.get(id)?.notified) this.onStalled(info);
      this.replayStalls.clear();
    }
  }

  liveLost() {
    this.seedable.clear();
  }

  activity(status) {
    this.projection.activity(status);
  }
  flush() {
    this.projection.flush();
  }
  close() {
    this.closed = true;
    this.ctrl.abort();
  }
}
