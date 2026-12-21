import { trackerTransport } from './tracker-private-route.mjs';
/**
 * Адаптер dev-трекера над HTTP API сервера сборки tfc-plans (GET/POST/PATCH/PUT /dev/...).
 * Реализует интерфейс TrackerClient (tracker-client.mjs).
 *
 * Конфигурация: { url, token, agentName, siteUrl }.
 * siteUrl берётся из конфига воркера (trackerSiteUrl) — нет жёсткой привязки к сайту tfc-plans.
 * Сетевые ошибки обрабатываются через ./retry.mjs и ./net.mjs.
 * SSE-поток через fetch с Accept: text/event-stream.
 */
import { TrackerClient } from './tracker-client.mjs';
import { retryAfter } from './retry.mjs';
import { networkFailure } from './net.mjs';

/** Сервер шлёт keepalive каждые 20 с; дольше тишины соединение считается мёртвым */
const IDLE_MS = 90_000;

export class TfcPlansTracker extends TrackerClient {
  constructor({ url, token, agentName, siteUrl, privateRoute, enabled = false } = {}) {
    super({ enabled });
    this.url = url.replace(/\/$/, '');
    this.token = token;
    this.privateRoute = privateRoute !== undefined;
    this.transport = trackerTransport(this.url, privateRoute);
    this.agentName = agentName;
    this.siteUrl = siteUrl ?? '';
    this.enabled = Boolean(enabled && url && token);
  }

  async request(method, endpoint, body) {
    const target = this.url + '/dev/' + endpoint;
    const started = Date.now();
    let response;
    try {
      response = await this.transport(target, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify({ ...body, by: this.agentName }) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      const failure = networkFailure({
        operation: `tracker ${method}`,
        url: target,
        error: e,
        durationMs: Date.now() - started,
      });
      throw Object.assign(
        new Error(
          `Dev tracker недоступен: ${failure.operation} · ${failure.endpoint} · ${failure.cause.code ?? failure.cause.message}`,
        ),
        { network: failure },
      );
    }
    const out = await response.json().catch((error) => {
      if (this.privateRoute && response.ok) throw error;
      return {};
    });
    if (!response.ok)
      throw Object.assign(new Error(`Dev tracker HTTP ${response.status}: ${out.error ?? 'ошибка'}`), {
        retryAfterMs: retryAfter(response.headers.get('retry-after')),
        network: networkFailure({
          operation: `tracker ${method}`,
          url: target,
          status: response.status,
          durationMs: Date.now() - started,
        }),
      });
    return out;
  }

  async queued() {
    // Старый Pack игнорирует параметр. Новый отличает этот вызов от списка в панели и сверяет ключ публикатора.
    return (await this.request('GET', 'tasks?status=queued&order=queue&ocwQueuePoll=1')).tasks;
  }

  /** Атомарно добавляет разрешённую цепочку в начало очереди. Ничего не запускает. */
  async prepareDependencies(devId, { projects } = {}) {
    return this.request('POST', `tasks/${devId}/prepare`, { projects });
  }

  /** Создать dev-задачу в трекере: title, body, kind, area, status, priority, assignee, branch, note, by */
  async create(devTask) {
    return this.request('POST', 'tasks', devTask);
  }

  /** Завершить dev-задачу с отчётом: report обязателен, status done|dropped, takeover */
  async finish(devId, report, { status = 'done', takeover = false, by } = {}) {
    return this.request('POST', `tasks/${devId}/finish`, { report, status, takeover, by });
  }

  async queue(devId, note) {
    return this.request('PATCH', `tasks/${devId}`, { status: 'queued', ...(note && { note }) });
  }

  async release(devId, note, { unlessQueuedAfter = 0 } = {}) {
    const { task } = await this.request('GET', `tasks/${devId}`);
    const own =
      String(task.assignee ?? '')
        .trim()
        .toLowerCase() === String(this.agentName).trim().toLowerCase();
    if (task.status === 'queued' && (task.queuedAt ?? 0) > unlessQueuedAfter)
      return this.request('POST', `tasks/${devId}/notes`, { text: note });
    if (task.status === 'queued' || (task.status === 'doing' && own))
      return this.request('PATCH', `tasks/${devId}`, { status: 'todo', assignee: null, note });
    return this.request('POST', `tasks/${devId}/notes`, { text: note });
  }

  async note(devId, text) {
    return this.request('POST', `tasks/${devId}/notes`, { text });
  }

  async start(devId, branch, note) {
    return this.request('POST', `tasks/${devId}/start`, { branch, note });
  }

  async publish(snapshot) {
    return this.request('PUT', 'worker', snapshot);
  }

  async stream(endpoint, onEvent, signal) {
    const base = this.url + '/dev/' + endpoint;
    const ctrl = new AbortController();
    const idle = setTimeout(() => ctrl.abort(new Error('канал молчит дольше 90 с')), IDLE_MS);
    const stop = () => ctrl.abort(signal.reason);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    try {
      const response = await this.transport(base, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      if (!response.ok)
        throw Object.assign(new Error(`Dev tracker HTTP ${response.status}`), { status: response.status });
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of response.body) {
        idle.refresh();
        buf += decoder.decode(chunk, { stream: true }).replace(/\r/g, '');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let name = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) name = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data) onEvent(name, JSON.parse(data));
        }
      }
    } finally {
      clearTimeout(idle);
      signal?.removeEventListener('abort', stop);
    }
  }
}

/**
 * Фабрика трекера tfc-plans. Возвращает null, если нет url/token (трекер не настроен — локальная очередь).
 * Это точка входа для serve.mjs.
 */
export function createTfcPlansTracker({ url, token, agentName, siteUrl, privateRoute }) {
  if (!url || !token) {
    if (privateRoute !== undefined) throw new Error('Tracker private route requires tracker settings');
    return null;
  }
  return new TfcPlansTracker({ url, token, agentName, siteUrl, privateRoute, enabled: true });
}
