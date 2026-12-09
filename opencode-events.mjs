/** Нативные события OpenCode 2 → ограниченные снимки блоков; provider/native поля не покидают процесс. */
import { redactStream } from './stream-redaction.mjs';
import { stepTokens, totalTokens } from './token-usage.mjs';

const LIMITS = {
  text: 65536,
  input: 32768,
  output: 98304,
  error: 8192,
  title: 300,
  name: 60,
  agent: 120,
  model: 240,
  tierNotice: 1200,
};

/** Последний снимок id заменяет прежний; старый append-протокол остаётся читаемым. */
export function compactEvents(events) {
  const out = [],
    positions = new Map();
  for (const event of events) {
    const id = event.v === 2 ? event.id : undefined;
    if (id && positions.has(id)) out[positions.get(id)] = event;
    else {
      if (id) positions.set(id, out.length);
      out.push(event);
    }
  }
  return out.sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
}

const describe = (value) => (typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2));
export const modelName = (model) =>
  typeof model === 'string' ? model : model?.id ? `${model.providerID ? model.providerID + '/' : ''}${model.id}` : '';
const errorText = (error) =>
  String(
    error?.message ??
      error?.data?.message ??
      error?.cause?.message ??
      error?.name ??
      (typeof error === 'string' ? error : 'Ошибка OpenCode'),
  );
const contentText = (content) =>
  (Array.isArray(content) ? content : [])
    .map((item) =>
      item?.type === 'text'
        ? String(item.text ?? '')
        : item?.type === 'file'
          ? `[Файл: ${item.name ?? item.mime ?? 'вложение'}]`
          : '',
    )
    .filter(Boolean)
    .join('\n');

export class SessionProjection {
  constructor({ sessionId, emit, redact, secrets = () => [], identity = {}, delegation = {} }) {
    this.sessionId = sessionId;
    this.currentSessionId = sessionId;
    this.sessions = new Map([[sessionId, { ...identity, id: sessionId, model: modelName(identity.model) }]]);
    this.delegation = delegation;
    this.announced = new Set();
    this.emit = emit;
    this.redact = redact;
    this.secrets = secrets;
    this.raw = new Map();
    this.blocks = new Map();
    this.dirty = new Set();
    this.seen = new Set();
    this.tools = new Set();
    this.streaming = false;
    this.streamingMessages = new Set();
    this.activityAt = -Infinity;
    this.activitySeq = -1;
    this.phases = new Map();
    this.activity('starting', -Infinity);
    this.describeSession(sessionId);
  }

  activity(status, at) {
    if (Number.isFinite(at)) {
      if (at < this.activityAt) return;
      this.activityAt = at;
    }
    const active =
      status === 'generating'
        ? [...this.streamingMessages].at(-1)?.split(':')[0]
        : status === 'tool'
          ? [...this.tools].at(-1)?.split(':')[0]
          : undefined;
    this.put({
      v: 2,
      id: 'activity',
      k: 'activity',
      sessionID: active ?? this.currentSessionId,
      t: Number.isFinite(at) ? at : Date.now(),
      status,
    });
  }

  registerSession(info) {
    if (!info || typeof info.id !== 'string' || (info.id !== this.sessionId && !this.sessions.has(info.parentID)))
      return false;
    if (this.sessions.has(info.id)) return true;
    if (this.sessions.size >= 256) {
      if (!this.sessionLimitShown) {
        this.sessionLimitShown = true;
        this.put({
          v: 2,
          id: 'session-limit',
          k: 'error',
          sessionID: this.sessionId,
          t: Date.now(),
          text: 'Число сессий превысило лимит просмотра (256). Дополнительные сессии доступны в журнале OpenCode.',
          truncated: true,
        });
      }
      return false;
    }
    this.sessions.set(info.id, {
      id: info.id,
      parentID: info.parentID,
      title: info.title,
      agent: info.agent,
      model: modelName(info.model),
      at: 0,
    });
    return true;
  }

  describeSession(id, at = Date.now()) {
    const info = this.sessions.get(id);
    if (!info) return;
    this.announced.add(id);
    const tier = /^ocw-tier-([sabc])$/.exec(info.agent ?? '')?.[1]?.toUpperCase();
    const selection = tier ? this.delegation[tier] : null;
    const expected = selection?.id;
    const matches = expected && [expected, `nvidia/${expected}`].includes(info.model);
    const notice = selection?.detail
      ? matches
        ? selection.detail
        : `Фактическая модель сессии: ${info.model || 'неизвестна'}. Для новых сессий: ${selection.detail}`
      : info.tierNotice;
    this.put({
      v: 2,
      id: `${id}:session`,
      k: 'session',
      sessionID: id,
      t: Math.min(this.blocks.get(`${id}:session`)?.t ?? at, at),
      title: info.title ?? (info.parentID ? 'Сессия исполнителя' : 'Ведущая сессия'),
      tierNotice: notice ?? '',
    });
  }

  put(event) {
    const sid = event.sessionID ?? this.currentSessionId;
    const info = this.sessions.get(sid) ?? {};
    if (!['session', 'activity'].includes(event.k) && !this.announced.has(sid)) this.describeSession(sid, event.t);
    const safe = { sessionID: sid, parentID: info.parentID, agent: info.agent, model: info.model, ...event };
    for (const [field, max] of Object.entries(LIMITS)) {
      if (typeof safe[field] !== 'string') continue;
      const value = this.redact(safe[field]);
      if (Buffer.byteLength(value) > max) {
        safe[field] = Buffer.from(value)
          .subarray(0, max)
          .toString('utf8')
          .replace(/\uFFFD$/, '');
        safe.truncated = true;
      } else safe[field] = value;
    }
    this.blocks.set(safe.id, safe);
    this.dirty.add(safe.id);
    // Память проекции ограничена; журнал хранит уже отправленные блоки отдельно.
    while (this.blocks.size > 400) {
      let key = [...this.blocks.keys()].find((id) => !this.dirty.has(id) && id !== 'activity' && !this.tools.has(id));
      if (!key) {
        this.flush();
        key = [...this.blocks.keys()].find((id) => id !== 'activity');
      }
      if (!key) break;
      this.blocks.delete(key);
      this.phases.delete(key);
      this.raw.delete(key);
      this.tools.delete(key);
    }
  }

  flush() {
    for (const id of this.dirty) {
      const event = this.blocks.get(id);
      if (event) this.emit(event);
    }
    this.dirty.clear();
  }

  accept(event, { replay = false } = {}) {
    const d = event?.data;
    if (!d || typeof event.type !== 'string' || !this.sessions.has(d.sessionID)) return;
    const sid = d.sessionID;
    this.currentSessionId = sid;
    if (event.id && this.seen.has(event.id)) return;
    if (event.id) this.seen.add(event.id);
    if (this.seen.size > 20000) this.seen.delete(this.seen.values().next().value);
    const t = Number.isFinite(event.created) ? event.created : Date.now();
    const seq = event.durable?.seq;
    const recent =
      t > this.activityAt || (t === this.activityAt && (!replay || (Number.isInteger(seq) && seq > this.activitySeq)));
    const activity = (status) => {
      if (!recent) return;
      this.activity(status, t);
      if (Number.isInteger(seq)) this.activitySeq = seq;
    };
    const type = event.type.replace(/^session\./, '');
    const message = String(d.assistantMessageID ?? 'session');
    const info = this.sessions.get(sid);
    if (['created', 'agent.selected', 'model.selected', 'step.started'].includes(type)) {
      if (t >= (info.at ?? 0)) {
        if (typeof d.agent === 'string') info.agent = d.agent;
        if (d.model) info.model = modelName(d.model);
        if (typeof d.title === 'string') info.title = d.title;
        info.at = t;
      }
      this.describeSession(sid, t);
      if (type !== 'step.started') return;
    }
    if (/^(text|reasoning)\./.test(type)) {
      const [kind, phase] = type.split('.');
      const id = `${sid}:${message}:${kind}:${d.ordinal ?? 0}`;
      const previous = this.blocks.get(id);
      // Durable replay может догнать уже завершённый live-блок: начало/дельта его не откатывают.
      if (previous?.status === 'completed' && phase !== 'ended') {
        if (t < previous.t) this.put({ ...previous, t });
        return;
      }
      const raw =
        phase === 'ended'
          ? String(d.text ?? '')
          : phase === 'delta'
            ? (this.raw.get(id) ?? '') + String(d.delta ?? '')
            : (this.raw.get(id) ?? '');
      // Дополнительное окно позволяет редактору распознать секрет на границе лимита видимого блока.
      const bounded = raw.slice(0, LIMITS.text + 65536);
      if (phase === 'ended') this.raw.delete(id);
      else this.raw.set(id, bounded);
      const text = phase === 'ended' ? this.redact(raw) : redactStream(bounded, this.redact, this.secrets());
      this.put({
        ...previous,
        v: 2,
        id,
        k: kind,
        t: previous?.t ?? t,
        text,
        ...(raw.length > LIMITS.text ? { truncated: true } : {}),
        status: phase === 'ended' ? 'completed' : 'running',
      });
      if (phase !== 'ended' && !replay) activity(kind === 'reasoning' ? 'reasoning' : 'generating');
    } else if (type.startsWith('tool.')) {
      const id = `${sid}:${message}:tool:${d.id}`;
      const previous = this.blocks.get(id) ?? { v: 2, id, k: 'tool', t, name: '?', title: '', input: '' };
      const block = { ...previous, t: Math.min(previous.t ?? t, t) };
      const rank = ['tool.success', 'tool.failed'].includes(type)
        ? 3
        : type === 'tool.called' || type === 'tool.progress'
          ? 2
          : 1;
      const previousRank = this.phases.get(id) ?? 0;
      if (rank < previousRank) {
        if (type === 'tool.input.started' && (!block.name || block.name === '?')) block.name = d.name;
        if (type === 'tool.called') {
          block.input = describe(d.input);
          this.raw.delete(id);
          block.title ||= String(d.input?.command ?? d.input?.filePath ?? d.input?.path ?? d.input?.url ?? '');
        }
        if (type === 'tool.input.ended') block.input = String(d.text ?? '');
        this.put(block);
        return;
      }
      this.phases.set(id, rank);
      if (type === 'tool.input.started') {
        block.name = d.name;
        block.status = 'pending';
      }
      if (type === 'tool.input.delta') {
        const raw = (this.raw.get(id) ?? '') + String(d.delta ?? '');
        this.raw.set(id, raw.slice(0, LIMITS.input + 65536));
        block.input = redactStream(this.raw.get(id), this.redact, this.secrets());
        if (raw.length > LIMITS.input) block.truncated = true;
        block.status = 'pending';
      }
      if (type === 'tool.input.ended') {
        block.input = String(d.text ?? '');
        this.raw.delete(id);
      }
      if (type === 'tool.called') {
        block.input = describe(d.input);
        this.raw.delete(id);
        block.title = String(d.input?.command ?? d.input?.filePath ?? d.input?.path ?? d.input?.url ?? '');
        block.status = 'running';
        this.tools.add(id);
      }
      if (type === 'tool.progress') {
        if (typeof d.metadata?.title === 'string') block.title = d.metadata.title;
        if (typeof d.metadata?.output === 'string')
          block.output = redactStream(d.metadata.output, this.redact, this.secrets());
      }
      if (['tool.success', 'tool.failed'].includes(type)) {
        block.status = type === 'tool.success' ? 'completed' : 'error';
        if (d.content) block.output = contentText(d.content);
        else if (typeof d.metadata?.output === 'string') block.output = this.redact(d.metadata.output);
        if (typeof d.metadata?.title === 'string') block.title = d.metadata.title;
        if (d.error) block.error = errorText(d.error);
        this.raw.delete(id);
        this.tools.delete(id);
      }
      this.put(block);
      activity(this.streaming ? 'generating' : this.tools.size ? 'tool' : 'idle');
    } else if (type.startsWith('step.')) {
      const id = `${sid}:${message}:step`;
      const old = this.blocks.get(id);
      if (type === 'step.started' && old && old.status !== 'running') return;
      if (type === 'step.started') {
        this.streamingMessages.add(`${sid}:${message}`);
        this.streaming = this.streamingMessages.size > 0;
        this.put({ v: 2, id, k: 'step', t, status: 'running', title: 'Запрос к модели' });
        activity('generating');
      } else if (type === 'step.streamed') {
        this.streamingMessages.delete(`${sid}:${message}`);
        this.streaming = this.streamingMessages.size > 0;
        activity(this.streaming ? 'generating' : this.tools.size ? 'tool' : 'idle');
      } else if (['step.ended', 'step.failed'].includes(type)) {
        const tokens = stepTokens(d.tokens);
        this.put({
          ...old,
          v: 2,
          id,
          k: 'step',
          t: old?.t ?? t,
          status: type === 'step.failed' ? 'error' : 'completed',
          title: type === 'step.failed' ? 'Ошибка шага' : 'Шаг завершён',
          ...(tokens ? { tokens: totalTokens(tokens) } : {}),
        });
        this.streamingMessages.delete(`${sid}:${message}`);
        this.streaming = this.streamingMessages.size > 0;
        activity(this.streaming ? 'generating' : this.tools.size ? 'tool' : type === 'step.failed' ? 'error' : 'idle');
      }
    } else if (type.startsWith('execution.')) {
      if (recent)
        for (const key of this.streamingMessages) if (key.startsWith(`${sid}:`)) this.streamingMessages.delete(key);
      this.streaming = this.streamingMessages.size > 0;
      activity(
        this.streaming
          ? 'generating'
          : this.tools.size
            ? 'tool'
            : type === 'execution.started'
              ? 'starting'
              : type === 'execution.failed'
                ? 'error'
                : 'idle',
      );
      if (d.error) this.put({ v: 2, id: `${sid}:error:${event.id}`, k: 'error', t, text: errorText(d.error) });
    }
  }
}
