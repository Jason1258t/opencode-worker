/** Только подтверждённое дерево ведущей сессии: у каждого исполнителя свой durable cursor. */
import { SessionProjection } from './opencode-events.mjs';
import { SessionFailureGuard } from './loop.mjs';
import { TokenUsage } from './token-usage.mjs';

export class OpenCodeTree {
  constructor({ sessionId, request, readLog, onStalled = () => {}, onUsage, ...options }) {
    this.root = sessionId;
    this.usage = new TokenUsage(sessionId, onUsage);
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
    this.usage.accept(event);
    this.projection.accept(event);
    this.checkFailure(event);
    const child = d.metadata?.sessionID;
    if (typeof child === 'string' && !this.projection.sessions.has(child)) void this.ensureOwned(child);
  }

  checkFailure(event) {
    const stalled = this.failureGuard.accept(event);
    if (!stalled) return;
    const info = { ...stalled, parentId: this.projection.sessions.get(stalled.sessionId)?.parentID };
    if (this.replaying) this.replayStalls.set(stalled.sessionId, info);
    else this.onStalled(info);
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
            this.projection.accept(event, { replay: true });
            this.checkFailure(event);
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
