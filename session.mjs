/**
 * Сообщения сессии для сайта (dev #491): канал «воркер — сервер сборки — сайт» по запросу. Демон держит SSE от
 * сервера (кто смотрит задачу, запросы «отдай лог») и шлёт наверх пачки — хвост session.jsonl попытки (пишет
 * runner.mjs: текст ассистента и вызовы инструментов уже без секретов) и итог попытки. Соединение только исходящее:
 * у воркера нет входящего адреса. Смотрящих нет — по сети ничего не ходит, кроме keepalive.
 */
import fs from 'node:fs';
import path from 'node:path';
import { compactEvents } from './opencode-events.mjs';

/** Новый зритель получает столько последних событий попытки (в последних 512 КиБ файла) */
const TAIL_EVENTS = 300;
const BATCH_EVENTS = 200;
/** …и до стольких байт: сервер ограничивает тело запроса */
const BATCH_BYTES = 256 * 1024;
/** Итоговый транскрипт попытки на сервере сборки: завершённые сессии читаются без воркера */
const FINAL_BYTES = 1024 * 1024;
const TICK_MS = 1000;
const CHUNK = 256 * 1024;
const EVENT_KINDS = new Set(['text', 'reasoning', 'tool', 'activity', 'session', 'step', 'error']);
const key = (queueId, number) => `${queueId}#${number}`;
/** Секреты убирает runner (redact по списку) — здесь только явные виды ключей: подстраховка от старого runner */
const mask = (text) => String(text).replace(/(?:nvapi-|gh[pousr]_)[A-Za-z0-9_-]+/g, '[скрыто]');

/** Событие из файла: текст и заголовок — с подстраховкой от явных ключей */
function clean(event) {
  const out = { ...event };
  if (typeof out.text === 'string') out.text = mask(out.text);
  for (const field of ['title', 'name', 'input', 'output', 'error', 'agent', 'model', 'tierNotice'])
    if (typeof out[field] === 'string') out[field] = mask(out[field]);
  return out;
}

/**
 * Итог по сессиям дерева из usage.json попытки (пишет runner.mjs): прикладывается к финальному транскрипту.
 * Старый runner файла не оставлял — тогда поля usage в запросе нет. Ведущая сессия получает исход попытки.
 */
function readUsage(attempt) {
  if (!attempt?.dir) return undefined;
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(path.join(attempt.dir, 'usage.json'), 'utf8'));
  } catch {
    return undefined;
  }
  if (!Array.isArray(rows)) return undefined;
  const fields = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite'];
  const out = [];
  for (const row of rows.slice(0, 256)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const tokens = {};
    for (const field of fields) {
      const value = row.tokens?.[field];
      tokens[field] = Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
    }
    out.push({
      role: typeof row.role === 'string' ? row.role.slice(0, 40) : '',
      title: typeof row.title === 'string' ? mask(row.title).slice(0, 200) : '',
      model: typeof row.model === 'string' ? mask(row.model).slice(0, 200) : null,
      status: typeof row.status === 'string' ? row.status.slice(0, 24) : null,
      startedAt: Number.isFinite(row.startedAt) ? Math.round(row.startedAt) : null,
      finishedAt: Number.isFinite(row.finishedAt) ? Math.round(row.finishedAt) : null,
      tokens,
      steps: Number.isInteger(row.steps) && row.steps >= 0 ? row.steps : 0,
    });
  }
  if (!out.length) return undefined;
  // Исход попытки — точнее последнего события дерева: сбой снаружи (таймаут, память) тоже виден.
  const root = out.find((row) => row.role === 'ведущий') ?? out[0];
  root.status = attempt.outcome;
  if (root.startedAt === null && Number.isFinite(attempt.startedAt)) root.startedAt = attempt.startedAt;
  root.finishedAt = attempt.finishedAt ?? Date.now();
  return out;
}

/** Строки буфера с байтовыми смещениями: [{ offset, line }]; последний элемент — текст после последнего \n */
function linesOf(buffer, base) {
  const out = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i++)
    if (buffer[i] === 10) {
      out.push({ offset: base + start, line: buffer.toString('utf8', start, i) });
      start = i + 1;
    }
  out.push({ offset: base + start, line: buffer.toString('utf8', start) });
  return out;
}

/** Последние maxEvents целых строк файла, смещение за его последней целой строкой и её недописанный остаток */
function tailOf(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return { lines: [], pos: 0, carry: '', dropped: 0 };
  }
  try {
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    const from = Math.max(0, size - 4 * 1024 * 1024);
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    const lines = linesOf(buf, from);
    const whole = lines.slice(0, -1);
    const last = whole.at(-1);
    let dropped = 0;
    const values = [];
    for (const { line } of whole.slice(from > 0 ? 1 : 0)) {
      try {
        const event = JSON.parse(line);
        if (event.k === 'cut') dropped += Number(event.dropped) || 0;
        else values.push(event);
      } catch {
        /* Незаконченная строка после аварии. */
      }
    }
    const compact = compactEvents(values);
    return {
      lines: compact.slice(-TAIL_EVENTS).map((event) => JSON.stringify(event)),
      dropped: dropped + Math.max(0, compact.length - TAIL_EVENTS),
      pos: last ? last.offset + Buffer.byteLength(last.line) + 1 : from,
      carry: '',
      identity: `${stat.dev}:${stat.ino}`,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export class SessionChannel {
  /**
   * @param tracker клиент трекера (tracker.mjs): SSE stream() и request()
   * @param store очередь (store.mjs): задачи с попытками (attempts: dir, number, outcome, finishedAt)
   * @param unsubscribeMs сколько хвост держится после того, как задачу перестали смотреть
   * @param readLog (queueId, number) → последние 256 КиБ output.log попытки
   */
  constructor({ tracker, store, unsubscribeMs = 30_000, readLog, tickMs = TICK_MS, error = console.error }) {
    this.tracker = tracker;
    this.store = store;
    this.unsubscribeMs = unsubscribeMs;
    this.readLog = readLog;
    this.tickMs = tickMs;
    this.error = error;
    /** devId → хвост попытки: что читаем и что ещё не отправили */
    this.tails = new Map();
    /** Смотрят (сейчас или в пределах дебаунса): devId → момент отписки или null */
    this.watching = new Map();
    /** Итоги попыток, ждущие заливки: «запись#попытка» → { taskId, number } */
    this.finals = new Map();
    this.stopped = true;
    this.busy = false;
    this.pending = new Set();
    this.lastError = null;
    this.lastErrorAt = 0;
  }

  start() {
    this.stopped = false;
    // Итоги, не залитые до перезапуска (сервер был недоступен, попытку убили)
    for (const t of this.store.list())
      for (const a of t.attempts)
        if (a.outcome && !a.transcript) this.finals.set(key(t.id, a.number), { taskId: t.id, number: a.number });
    this.track(this.loop());
    this.interval = setInterval(() => this.track(this.tick()), this.tickMs);
  }

  track(promise) {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => {});
  }

  stop() {
    this.stopped = true;
    this.ctrl?.abort();
    clearTimeout(this.timer);
    this.wake?.();
    clearInterval(this.interval);
    return Promise.allSettled(this.pending);
  }

  /** Одна и та же ошибка печатается не чаще раза в минуту */
  fail(message) {
    if (this.lastError === message && Date.now() - this.lastErrorAt < 60_000) return;
    this.lastError = message;
    this.lastErrorAt = Date.now();
    this.error(message);
  }

  /** Соединение с сервером с экспоненциальной паузой; перед остановкой сервер закрывает его сам */
  async loop() {
    let delay = 1000;
    while (!this.stopped) {
      const opened = Date.now();
      const ctrl = new AbortController();
      this.ctrl = ctrl;
      try {
        await this.tracker.stream('worker/stream', (name, data) => this.command(name, data), ctrl.signal);
        if (!this.stopped) this.fail('Канал сессий закрыт сервером — переподключаюсь');
      } catch (e) {
        if (this.stopped) return;
        this.fail(`Канал сессий: ${e.message}`);
      }
      if (this.stopped) return;
      // Долго держалось — сети просто моргнула, пауза снова короткая
      if (Date.now() - opened > 30_000) delay = 1000;
      await new Promise((resolve) => {
        this.wake = resolve;
        this.timer = setTimeout(resolve, delay);
      });
      delay = Math.min(delay * 2, 60_000);
    }
  }

  command(name, data) {
    if (this.stopped) return;
    if (name === 'hello') {
      // Снимок подписок сервера; он мог перезапуститься и потерять кольца — хвосты начинаем заново
      this.tails.clear();
      this.watching = new Map((data.watch ?? []).map((devId) => [devId, null]));
      // Незакрытые запросы сервер повторяет при подключении
      for (const r of data.requests ?? []) if (r.kind === 'log') this.track(this.answerLog(r.id, r.devId));
      return;
    }
    if (name === 'watch') {
      if (data.on) this.watching.set(data.devId, null);
      else if (this.watching.has(data.devId)) this.watching.set(data.devId, Date.now() + this.unsubscribeMs);
      return;
    }
    if (name === 'request' && data.kind === 'log') this.track(this.answerLog(data.id, data.devId));
  }

  /** Один такт: подержать хвосты смотрящих задач и залить итоги; такты не накладываются */
  async tick() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      const now = Date.now();
      for (const [devId, offAt] of this.watching) {
        if (offAt !== null && offAt <= now) {
          this.watching.delete(devId);
          this.tails.delete(devId);
        }
      }
      if (this.watching.size) {
        const tasks = this.store.list();
        for (const devId of this.watching.keys()) await this.pump(devId, tasks);
      }
      await this.flushFinals();
    } catch (e) {
      this.fail(`Канал сессий: ${e.message}`);
    } finally {
      this.busy = false;
    }
  }

  /** Последняя запись очереди задачи и её последняя попытка */
  attemptOf(tasks, devId) {
    const task = tasks.filter((t) => t.devId === devId).at(-1);
    return task && { task, attempt: task.attempts.at(-1) };
  }

  /** Строка файла → событие в очередь; маркер усечения считает, что файл терял старое */
  push(tail, line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return; // недописанная строка после сбоя
    }
    if (event.k === 'cut') tail.dropped += Number(event.dropped) || 0;
    else if (EVENT_KINDS.has(event.k)) {
      const value = clean(event);
      const at = value.v === 2 && value.id ? tail.queue.findIndex((e) => e.v === 2 && e.id === value.id) : -1;
      if (at >= 0) tail.queue[at] = value;
      else tail.queue.push(value);
    }
    // Сервер давно не принимает: чтобы не копить, оставляем столько, сколько держит сам сервер
    if (tail.queue.length > 2 * TAIL_EVENTS) {
      tail.queue.splice(0, tail.queue.length - TAIL_EVENTS);
      tail.reset = true;
    }
  }

  /** Хвост заново — с последних событий файла */
  restart(tail) {
    const back = tailOf(tail.file);
    Object.assign(tail, {
      queue: [],
      dropped: back.dropped,
      reset: true,
      carry: back.carry,
      pos: back.pos,
      identity: back.identity,
      decoder: new TextDecoder(),
    });
    for (const line of back.lines) this.push(tail, line);
  }

  /** Новые строки session.jsonl → очередь отправки; false — файл переписан заново (стал меньше) */
  collect(tail) {
    let fd;
    try {
      fd = fs.openSync(tail.file, 'r');
    } catch {
      return true;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (tail.identity !== `${stat.dev}:${stat.ino}`) return false;
      const size = stat.size;
      if (size < tail.pos) return false;
      const buf = Buffer.alloc(Math.min(size - tail.pos, CHUNK));
      if (!buf.length) return true;
      const n = fs.readSync(fd, buf, 0, buf.length, tail.pos);
      const lines = (tail.carry + tail.decoder.decode(buf.subarray(0, n), { stream: true })).split('\n');
      tail.carry = lines.pop();
      // Недописанная строка остаётся в carry: её дочитаем, когда она закроется
      tail.pos += n;
      for (const line of lines) this.push(tail, line);
      return true;
    } finally {
      fs.closeSync(fd);
    }
  }

  async pump(devId, tasks) {
    const found = this.attemptOf(tasks, devId);
    if (!found?.attempt) return;
    const { task, attempt } = found;
    let tail = this.tails.get(devId);
    // Другая попытка той же задачи — хвост заново
    if (tail && (tail.queueId !== task.id || tail.number !== attempt.number)) tail = null;
    if (tail?.done) return;
    if (!tail) {
      tail = {
        queueId: task.id,
        number: attempt.number,
        file: path.join(attempt.dir, 'session.jsonl'),
        done: false,
        endSent: false,
      };
      this.tails.set(devId, tail);
      this.restart(tail);
    } else if (!this.collect(tail)) this.restart(tail);
    // Перед концом дочитываем все накопленные чанки: большой последний вывод не теряется между тактами.
    if (attempt.outcome) {
      while (fs.existsSync(tail.file) && fs.statSync(tail.file).size > tail.pos) {
        const before = tail.pos;
        if (!this.collect(tail)) this.restart(tail);
        if (tail.pos === before) break;
      }
    }
    // Попытка закончилась (любой исход): зрителям уходит конец транскрипта
    if (attempt.outcome && !tail.endSent) {
      tail.queue.push({ k: 'end', t: attempt.finishedAt ?? Date.now(), outcome: attempt.outcome });
      tail.endSent = true;
    }
    while (tail.queue.length && !this.stopped) {
      const events = [];
      let bytes = 0;
      for (const event of tail.queue) {
        const size = Buffer.byteLength(JSON.stringify(event)) + 1;
        if (events.length && (events.length >= BATCH_EVENTS || bytes + size > BATCH_BYTES)) break;
        events.push(event);
        bytes += size;
      }
      await this.tracker.request('POST', 'worker/session', {
        devId,
        attempt: tail.number,
        reset: tail.reset,
        dropped: tail.dropped,
        events,
      });
      tail.queue.splice(0, events.length);
      tail.reset = false;
    }
    if (tail.endSent) tail.done = true;
  }

  /** Запрос сайта: последние 256 КиБ журнала попытки задачи */
  async answerLog(id, devId) {
    let answer;
    try {
      const { task, attempt } = this.attemptOf(this.store.list(), devId) ?? {};
      if (!attempt) throw new Error('нет попытки этой задачи');
      answer = { id, text: this.readLog(task.id, attempt.number) };
    } catch (e) {
      answer = { id, error: `Воркер: ${e.message}` };
    }
    try {
      await this.tracker.request('POST', 'worker/session', answer);
    } catch (e) {
      this.fail(`Ответ на запрос журнала: ${e.message}`);
    }
  }

  /** Попытка закончилась — её транскрипт уйдёт на сервер сборки ближайшим тактом */
  finished(queueId, number) {
    this.finals.set(key(queueId, number), { taskId: queueId, number });
  }

  /** Итоги: транскрипт с событием конца, хвост до FINAL_BYTES; попытка старого runner (без session.jsonl) помечается */
  async flushFinals() {
    for (const [k, item] of this.finals) {
      const task = this.store.get(item.taskId);
      const attempt = task.attempts[item.number - 1];
      if (!attempt || attempt.transcript) {
        this.finals.delete(k);
        continue;
      }
      const usage = readUsage(attempt);
      const file = attempt.dir && path.join(attempt.dir, 'session.jsonl');
      if (!file || !fs.existsSync(file)) {
        await this.tracker.request('POST', 'worker/session', {
          final: true,
          devId: task.devId,
          number: item.number,
          queueId: task.id,
          startedAt: attempt.startedAt,
          finishedAt: attempt.finishedAt,
          outcome: attempt.outcome,
          ...(usage ? { usage } : {}),
          events: [{ k: 'end', t: attempt.finishedAt ?? Date.now(), outcome: attempt.outcome }],
        });
        this.mark(task, item.number, 'done');
        this.finals.delete(k);
        continue;
      }
      let dropped = 0;
      const updates = [];
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        try {
          const event = JSON.parse(line);
          if (event.k === 'cut') dropped += Number(event.dropped) || 0;
          else if (EVENT_KINDS.has(event.k)) updates.push(clean(event));
        } catch {
          /* пустая или недописанная строка */
        }
      }
      const events = compactEvents(updates);
      events.push({ k: 'end', t: attempt.finishedAt ?? Date.now(), outcome: attempt.outcome });
      const sizes = events.map((e) => Buffer.byteLength(JSON.stringify(e)) + 1);
      let start = events.length - 1;
      for (let bytes = sizes[start]; start > 0 && bytes + sizes[start - 1] <= FINAL_BYTES; start--)
        bytes += sizes[start - 1];
      await this.tracker.request('POST', 'worker/session', {
        final: true,
        devId: task.devId,
        number: item.number,
        queueId: task.id,
        startedAt: attempt.startedAt,
        finishedAt: attempt.finishedAt,
        outcome: attempt.outcome,
        ...(usage ? { usage } : {}),
        dropped: dropped + start,
        events: events.slice(start),
      });
      this.mark(task, item.number, 'done');
      this.finals.delete(k);
    }
  }

  /** Помечаем попытку в очереди: итог не заливается дважды */
  mark(task, number, value) {
    const current = this.store.get(task.id);
    this.store.update(task.id, {
      attempts: current.attempts.map((a) => (a.number === number ? { ...a, transcript: value } : a)),
    });
  }
}
