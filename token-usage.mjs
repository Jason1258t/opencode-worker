/** Расход дерева сессии из нативных шагов OpenCode 2; повтор live/replay не удваивает суммы. */
const fields = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'];

export function stepTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const values = [
    tokens.input,
    tokens.output,
    tokens.reasoning,
    tokens.cache?.read ?? tokens.cacheRead,
    tokens.cache?.write ?? tokens.cacheWrite,
  ];
  const out = {};
  for (const [i, value] of values.entries()) if (Number.isFinite(value) && value >= 0) out[fields[i]] = value;
  return Object.keys(out).length ? out : null;
}

export const totalTokens = (tokens) => fields.reduce((sum, field) => sum + (tokens?.[field] ?? 0), 0);

export class TokenUsage {
  constructor(root, onChange = () => {}) {
    this.root = root;
    this.onChange = onChange;
    this.steps = new Map();
    this.compactions = new Map();
    this.tokens = null;
    this.contextTokens = null;
    this.contextLimit = null;
    this.contextAt = -Infinity;
    this.contextId = null;
  }

  /** Лимит контекста текущей модели, полученный от OpenCode (не дублируем свою таблицу лимитов). */
  setContextLimit(limit) {
    const value = Number.isFinite(limit) && limit > 0 ? limit : null;
    if (this.contextLimit === value) return;
    this.contextLimit = value;
    this.onChange({
      tokenUsageScope: 'session',
      tokens: this.tokens ? { ...this.tokens } : null,
      contextTokens: this.contextTokens,
      contextLimit: this.contextLimit,
      steps: this.steps.size,
    });
  }

  accept(event) {
    const compaction = ['session.compaction.ended', 'session.compaction.failed'].includes(event.type);
    if (!compaction && !['session.step.ended', 'session.step.failed'].includes(event.type)) return;
    const data = event.data;
    if (!data?.sessionID) return;
    const identity = compaction ? event.id : data.assistantMessageID;
    if (typeof identity !== 'string' || !identity) return;
    // У суммаризации нет assistantMessageID; durable event.id сохраняется при повторе live/replay.
    const id = `${data.sessionID}:${identity}`;
    const records = compaction ? this.compactions : this.steps;
    const old = records.get(id);
    const next = stepTokens(data.tokens);
    if (compaction && !next) return;
    let changed = !old;
    const tokens = { ...old?.tokens };
    // Граница шага неизменна в durable log; неполный повтор не откатывает уже полученные поля.
    for (const field of fields) {
      if (next?.[field] === undefined || next[field] <= (tokens[field] ?? -1)) continue;
      this.tokens ??= {};
      this.tokens[field] = (this.tokens[field] ?? 0) + next[field] - (tokens[field] ?? 0);
      tokens[field] = next[field];
      changed = true;
    }
    // Повтор шага приходит с тем же временем; выбираем самое раннее событие, чтобы границы не откатывались
    const at = Number.isFinite(event.created)
      ? Math.min(Number.isFinite(old?.at) ? old.at : Infinity, event.created)
      : (old?.at ?? -Infinity);
    records.set(id, { tokens, at, sessionID: data.sessionID });
    if (
      !compaction &&
      data.sessionID === this.root &&
      Object.keys(tokens).length &&
      (at > this.contextAt || id === this.contextId || this.contextId === null)
    ) {
      this.contextTokens = { ...tokens };
      this.contextAt = Math.max(this.contextAt, at);
      this.contextId = id;
      changed = true;
    }
    if (changed)
      this.onChange({
        tokenUsageScope: 'session',
        tokens: this.tokens ? { ...this.tokens } : null,
        contextTokens: this.contextTokens,
        contextLimit: this.contextLimit,
        steps: this.steps.size,
      });
  }

  /**
   * Итог по каждой сессии дерева: токены по категориям, шаги и границы событий.
   * Повтор live/replay не удваивает суммы; суммаризация входит в токены, но не в число шагов.
   */
  sessionTotals() {
    const out = new Map();
    const add = (records, countSteps) => {
      for (const { tokens, at, sessionID } of records.values()) {
        if (typeof sessionID !== 'string' || !sessionID) continue;
        let row = out.get(sessionID);
        if (!row) out.set(sessionID, (row = { tokens: {}, steps: 0, startedAt: null, finishedAt: null }));
        for (const field of fields)
          if (tokens[field] !== undefined) row.tokens[field] = (row.tokens[field] ?? 0) + tokens[field];
        if (countSteps) row.steps++;
        if (Number.isFinite(at)) {
          if (row.startedAt === null || at < row.startedAt) row.startedAt = at;
          if (row.finishedAt === null || at > row.finishedAt) row.finishedAt = at;
        }
      }
    };
    add(this.steps, true);
    add(this.compactions, false);
    return out;
  }
}
