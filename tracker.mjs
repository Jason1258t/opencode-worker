/**
 * Клиент dev-трекера на сервере сборки. Очередь воркера живёт в трекере:
 * задача в статусе queued («В очереди воркера») ждёт воркер, он сам её забирает (pull — у воркера нет
 * входящего адреса) и сам возвращает статус. Одним клиентом пользуются очередь (worker.mjs, serve.mjs)
 * и запуск попытки (runner.mjs). Задачи в трекере показываются на сайте /dev.
 *
 * siteUrl передаётся из конфига (trackerSiteUrl) — нет жёсткой привязки к сайту tfc-plans.
 */
import { retryAfter } from './retry.mjs';
import { networkFailure } from './net.mjs';

/** Сервер шлёт keepalive каждые 20 с; дольше тишины соединение считается мёртвым */
const IDLE_MS = 90_000;

/** null — трекер не настроен (нет TFC_PACK_URL/TFC_PACK_TOKEN): очередь работает локально без него */
export function createTrackerClient({ url, token, agentName, siteUrl }) {
  if (!url || !token) return null;
  async function request(method, endpoint, body) {
    const target = url.replace(/\/$/, '') + '/dev/' + endpoint;
    const started = Date.now();
    let response;
    try {
      response = await fetch(target, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify({ ...body, by: agentName }) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      // Сеть без адреса, статуса и кода причины — «fetch failed» ничего не объясняет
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
        {
          network: failure,
        },
      );
    }
    const out = await response.json().catch(() => ({}));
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
  return {
    url,
    siteUrl,
    request,
    /** Задачи в статусе queued в порядке очереди (queued_at) — то, что воркер забирает */
    async queued() {
      return (await request('GET', 'tasks?status=queued&order=queue')).tasks;
    },
    async prepareDependencies(devId, { projects } = {}) {
      return request('POST', `tasks/${devId}/prepare`, { projects });
    },
    /** Поставить задачу dev-трекера в очередь воркера; уже queued — без изменений */
    async queue(devId, note) {
      return request('PATCH', `tasks/${devId}`, { status: 'queued', ...(note && { note }) });
    },
    /**
     * Вернуть задачу в общий список: из queued — todo без исполнителя; из doing под этим же воркером —
     * тоже todo: дроп задачи из-за ошибки не оставляет её «В работе». Ведёт другой агент или задача
     * закрыта — поля не трогаем, остаётся только запись в журнале. Исключение: задача снова в очереди по
     * постановке, сделанной позже решённого возврата (unlessQueuedAfter — момент решения), — её не
     * возвращаем, повтор с сайта важнее отложенного итога прошлой попытки.
     */
    async release(devId, note, { unlessQueuedAfter = 0 } = {}) {
      const { task } = await request('GET', `tasks/${devId}`);
      const own =
        String(task.assignee ?? '')
          .trim()
          .toLowerCase() === String(agentName).trim().toLowerCase();
      if (task.status === 'queued' && (task.queuedAt ?? 0) > unlessQueuedAfter)
        return request('POST', `tasks/${devId}/notes`, { text: note });
      if (task.status === 'queued' || (task.status === 'doing' && own))
        return request('PATCH', `tasks/${devId}`, { status: 'todo', assignee: null, note });
      return request('POST', `tasks/${devId}/notes`, { text: note });
    },
    async note(devId, text) {
      return request('POST', `tasks/${devId}/notes`, { text });
    },
    async start(devId, branch, note) {
      return request('POST', `tasks/${devId}/start`, { branch, note });
    },
    /** Опубликовать живой снимок воркера: сайт читает его с сервера сборки, к воркеру напрямую не ходит */
    publish(snapshot) {
      return request('PUT', 'worker', snapshot);
    },
    /**
     * SSE-канал сервера (GET /dev/<endpoint>) с обычным заголовком Authorization — EventSource его не передаёт.
     * onEvent(name, data) — каждое событие; обещание держится, пока сервер держит соединение, и разрешается, когда
     * сервер его закрыл; обрыв сети, тишина дольше IDLE_MS и сигнал signal — ошибка. Соединение только исходящее.
     */
    async stream(endpoint, onEvent, signal) {
      const base = url.replace(/\/$/, '') + '/dev/' + endpoint;
      const ctrl = new AbortController();
      const idle = setTimeout(() => ctrl.abort(new Error('канал молчит дольше 90 с')), IDLE_MS);
      const stop = () => ctrl.abort(signal.reason);
      signal?.addEventListener('abort', stop, { once: true });
      try {
        const response = await fetch(base, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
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
            // «: ping» — комментарий держания соединения, данных в нём нет
            if (data) onEvent(name, JSON.parse(data));
          }
        }
      } finally {
        clearTimeout(idle);
        signal?.removeEventListener('abort', stop);
      }
    },
  };
}

/** Текст задачи очереди из карточки трекера — тем же видом, что и ручная постановка */
export function taskText(task, siteUrl) {
  return `Dev-задача #${task.id} «${task.title}» — dev_get id=${task.id} — ${siteUrl}?task=${task.id}`;
}
