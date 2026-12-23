import { qualitySummary, readQualityRun } from './quality-cases.mjs';
import { passiveStats } from './passive-stats.mjs';
import http from 'node:http';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { parseTaskText } from './store.mjs';
// Само обновление выполняет внешний процесс или привилегированная служба: вызов update()
// из HTTP-маршрута обрывал бы ответ, потому что systemctl restart гасит саму службу API.
// Установку Open Code CLI выполняет отдельная root-служба; API только передаёт узкий запрос и читает результат.
import { updaterRequest, validateUpdateRequest } from './updater-client.mjs';
import { OPENCODE_UPDATE_KIND, OPENCODE_UPDATE_STATUSES } from './scheduler.mjs';
import { checkCommand } from './protected-paths.mjs';
import { runScoped } from './process.mjs';
import { parseQueueAssignment, parseQueueAssignmentPath } from './queue-assignment.mjs';

function authorised(header, token) {
  const actual = Buffer.from(header ?? '');
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
async function body(req) {
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 70000) throw Object.assign(new Error('Запрос слишком большой'), { statusCode: 413 });
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString() || '{}');
  } catch {
    throw new Error('Неверный JSON');
  }
}
export function createApi(worker, scheduler = null) {
  const { config, store } = worker;
  // Планировщик нужен и worker'у: в нём ставятся задания обновления Open Code CLI.
  worker.attachScheduler(scheduler);
  const readBody = async (req) => {
    const value = await body(req);
    if (worker.stopping) throw Object.assign(new Error('Контроллер останавливается'), { statusCode: 503 });
    return value;
  };
  const pending = new Set();
  const handle = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const reply = (code, value) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    if (worker.stopping) return reply(503, { error: 'Контроллер останавливается' });
    if (!authorised(req.headers.authorization, config.token)) return reply(401, { error: 'Нужен Bearer token' });
    // Браузерный доступ появится отдельным этапом вместе с интерфейсом сайта.
    if (req.headers.origin) return reply(403, { error: 'Запросы из браузера пока отключены' });
    try {
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);
      if (config.ordinaryTaskService?.observeOnly && req.method !== 'GET')
        return reply(403, { error: 'Режим наблюдения: только чтение' });
      if (req.method === 'PUT' && (req.url.startsWith('/queue/') || parts[0] === 'queue')) {
        if (config.ordinaryTaskService?.engineering)
          return reply(403, { error: 'Инженерная очередь управляется защищённой миграцией и TaskService' });
        const queueId = parseQueueAssignmentPath(req.url);
        if (!queueId) return reply(400, { error: 'Некорректная запись очереди' });
        return reply(200, await worker.assignExecutor(queueId, parseQueueAssignment(await readBody(req))));
      }
      if (req.method === 'GET') {
        const screenshot =
          /^\/tasks\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/attempts\/([1-9][0-9]{0,8})\/trusted-screenshot$/.exec(
            url.pathname,
          );
        if (screenshot && !url.search) {
          const [, id, number] = screenshot;
          const ready = store.attemptResult(id, Number(number))?.result?.trustedScreenshot?.status === 'captured';
          const png = ready ? worker.trustedScreenshot.png(id, Number(number)) : null;
          if (!png) return reply(404, { error: 'Доверенный снимок не найден' });
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': png.length,
            'Content-Disposition': 'attachment; filename="trusted-screenshot.png"',
          });
          return res.end(png);
        }
        if (url.pathname === '/status') return reply(200, worker.status());
        if (url.pathname === '/migration/queue' && worker.engineeringMigration)
          return reply(200, worker.engineeringMigration.inspect());
        if (url.pathname === '/quota' && !url.search) return reply(200, worker.trustedQuota.snapshot());
        if (url.pathname === '/resources') return reply(200, worker.resources());
        if (url.pathname === '/model') return reply(200, worker.modelState());
        const history = /^\/model\/probe\/(main|freellmapi)$/.exec(url.pathname);
        if (history) {
          const inputs = [...url.searchParams.entries()];
          if (
            inputs.length > 1 ||
            (inputs.length === 1 && (inputs[0][0] !== 'limit' || !/^(?:[1-9][0-9]?|100)$/.test(inputs[0][1])))
          )
            return reply(400, { error: 'Некорректный лимит истории замеров' });
          return reply(200, {
            executorId: history[1],
            samples: store.probeSamples(history[1], +(inputs[0]?.[1] ?? 20)),
          });
        }
        if (parts[0] === 'model' && parts[1] === 'check' && parts.length === 3) {
          const job = worker.modelCheckState(parts[2]);
          if (!job) return reply(404, { error: 'Проверка моделей не найдена' });
          return reply(200, job);
        }
        if (url.pathname === '/stats/quality') return reply(200, qualitySummary(store.db));
        if (parts[0] === 'stats' && parts[1] === 'quality' && parts.length === 3) {
          const run = readQualityRun(store.db, decodeURIComponent(parts[2]));
          return reply(run ? 200 : 404, run ?? { error: 'Прогон не найден' });
        }
        if (url.pathname === '/stats/passive') return reply(200, passiveStats(store.db));
        if (url.pathname === '/stats') return reply(200, worker.store.generationAggregates());
        if (url.pathname === '/tasks') {
          const status = url.searchParams.get('status');
          return reply(
            200,
            store.list().filter((t) => !status || status.split(',').includes(t.status)),
          );
        }
        if (parts[0] === 'tasks' && parts.length === 2) return reply(200, store.get(parts[1]));
        if (parts[0] === 'tasks' && parts.length === 3 && parts[2] === 'logs') {
          const attempt = url.searchParams.get('attempt');
          return reply(
            200,
            worker.logs(parts[1], {
              attempt: attempt === null ? null : Number(attempt),
              offset: Number(url.searchParams.get('offset') ?? 0),
              limit: Number(url.searchParams.get('limit') ?? 262144),
              filter: url.searchParams.get('filter'),
              stream: url.searchParams.get('stream') ?? 'output',
            }),
          );
        }
        if (parts[0] === 'tasks' && parts.length === 3 && parts[2] === 'diagnose')
          return reply(200, await worker.diagnose(parts[1]));
        if (parts[0] === 'tasks' && parts.length === 3 && parts[2] === 'diff') {
          const attempt = url.searchParams.get('attempt');
          return reply(200, await worker.diff(parts[1], attempt === null ? null : Number(attempt)));
        }
        if (url.pathname === '/schedule') {
          if (!scheduler) return reply(503, { error: 'Планировщик не настроен' });
          return reply(200, scheduler.list());
        }
        if (parts[0] === 'schedule' && parts.length === 2) {
          if (!scheduler) return reply(503, { error: 'Планировщик не настроен' });
          const job = scheduler.get(parts[1]);
          if (!job) return reply(404, { error: 'Задание не найдено' });
          return reply(200, job);
        }
        if (parts[0] === 'admin' && parts[1] === 'update' && parts.length === 3) {
          const job = await updaterRequest(`/jobs/${parts[2]}`, { socketPath: config.updaterSocket });
          return reply(200, job);
        }
        if (url.pathname === '/admin/opencode-update') {
          // Состояние проверки версии CLI и задания обновления в очереди владельца.
          return reply(200, {
            ...worker.opencodeUpdateState(),
            updates: scheduler ? scheduler.opencodeUpdates() : [],
          });
        }
      }
      if (req.method === 'POST') {
        if (config.ordinaryTaskService?.engineering && parts[0] === 'tasks')
          return reply(403, { error: 'Инженерная очередь управляется защищённой миграцией и TaskService' });
        const scopedControl = /^\/executors\/(main|freellmapi)\/(pause|resume)$/.exec(url.pathname);
        // Локальный прокси не отличим от оператора по адресу. Произвольная команда
        // от UID службы также могла бы обратиться к аварийному сокету.
        if (
          config.strictDirectPanel &&
          (scopedControl ||
            ['/pause', '/resume', '/run', '/schedule', '/admin/update', '/admin/self-update'].includes(url.pathname))
        )
          return reply(403, { error: 'Команда недоступна в строгом режиме прямой панели' });
        if (url.pathname === '/run') {
          const data = await readBody(req);
          const args = data?.args ?? [];
          if (typeof data?.command !== 'string' || !data.command.trim())
            throw Object.assign(new Error('Нужна команда'), { statusCode: 400 });
          if (!Array.isArray(args) || args.some((a) => typeof a !== 'string') || args.length > 200)
            throw Object.assign(new Error('args должен быть массивом строк (не более 200)'), { statusCode: 400 });
          const timeoutSec = data.timeout ?? 120;
          if (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600)
            throw Object.assign(new Error('timeout: от 1 до 3600 секунд'), { statusCode: 400 });
          const cwd = data.cwd;
          if (cwd !== undefined && (typeof cwd !== 'string' || !path.isAbsolute(cwd)))
            throw Object.assign(new Error('cwd должен быть абсолютным путём'), { statusCode: 400 });
          const verdict = checkCommand({ command: data.command, args, cwd });
          if (!verdict.ok) throw Object.assign(new Error(`Команда отклонена: ${verdict.error}`), { statusCode: 403 });
          // Долгие команды не должны упираться в серверный таймаут сокета.
          req.socket.setTimeout((timeoutSec + 30) * 1000);
          try {
            // Команда живёт во временном scope: её потомки (демоны, MCP-серверы) не остаются в
            // ограниченном cgroup API (dev #751).
            const result = await runScoped(data.command, args, {
              timeout: timeoutSec * 1000,
              cwd,
              allowFailure: true,
            });
            return reply(200, {
              code: result.code,
              signal: result.signal ?? null,
              timedOut: result.timedOut === true,
              scoped: result.scoped === true,
              stdout: result.stdout,
              stderr: result.stderr,
            });
          } catch (e) {
            return reply(400, { error: `Не удалось выполнить: ${e.message}` });
          }
        }
        if (url.pathname === '/schedule') {
          if (!scheduler) return reply(503, { error: 'Планировщик не настроен' });
          const data = await readBody(req);
          const args = data?.args ?? [];
          if (typeof data?.command !== 'string' || !data.command.trim())
            throw Object.assign(new Error('Нужна команда'), { statusCode: 400 });
          if (!Array.isArray(args) || args.some((a) => typeof a !== 'string') || args.length > 200)
            throw Object.assign(new Error('args должен быть массивом строк (не более 200)'), { statusCode: 400 });
          // at: ISO-строка или мс epoch; everyMs: интервал повторения в миллисекундах (мин. 60 с)
          try {
            const job = scheduler.add({
              command: data.command,
              args,
              cwd: data.cwd,
              at: data.at,
              everyMs: data.everyMs ?? null,
              timeoutMs: data.timeoutMs,
            });
            return reply(201, job);
          } catch (e) {
            const status = /отклонена/.test(e.message) ? 403 : 400;
            return reply(status, { error: e.message });
          }
        }
        if (url.pathname === '/tasks') {
          const data = await readBody(req);
          if (!Object.hasOwn(config.projects, data.project ?? '')) throw new Error('Неизвестный project');
          // Задача очереди живёт в dev-трекере (статус queued): сначала помечаем её там, потом запись локально
          const devId = parseTaskText(data.text);
          if (worker.tracker) {
            try {
              await worker.tracker.queue(devId, 'Постановка в очередь воркера');
            } catch (e) {
              throw Object.assign(new Error(`Трекер не принял задачу в очередь: ${e.message}`), { statusCode: 409 });
            }
          }
          return reply(201, store.add(data.project, data.text));
        }
        if (scopedControl) {
          const [, id, action] = scopedControl;
          return reply(200, worker.setExecutorPaused(id, action === 'pause'));
        }
        if (url.pathname === '/pause' || url.pathname === '/resume') {
          if (url.pathname === '/resume') worker.cancelSpeedProbe?.();
          store.pause(url.pathname === '/pause');
          return reply(200, worker.status());
        }
        if (url.pathname === '/model/check') {
          // Проверка продолжается после ответа; повтор присоединяется к активному job внутри worker.
          return reply(202, worker.startModelCheck());
        }
        const speedProbe = /^\/model\/probe(?:\/(main|freellmapi))?$/.exec(url.pathname);
        if (speedProbe && !url.search) {
          // Existing Bearer-authenticated control; no caller-supplied model, endpoint, or credentials.
          return reply(200, await worker.runSpeedProbe(speedProbe[1] ?? 'main'));
        }
        if (url.pathname === '/quota/refresh' && !url.search) {
          const data = await readBody(req);
          if (
            !data ||
            typeof data !== 'object' ||
            Array.isArray(data) ||
            Object.keys(data).length !== 1 ||
            typeof data.sourceId !== 'string'
          )
            return reply(400, { error: 'Нужен только sourceId защищённого источника' });
          return reply(200, worker.trustedQuota.refresh(data.sourceId));
        }
        if (['/admin/update', '/admin/self-update'].includes(url.pathname)) {
          const data = validateUpdateRequest(await readBody(req));
          const job = await updaterRequest('/jobs', {
            socketPath: config.updaterSocket,
            signal: worker.shutdownController?.signal,
            method: 'POST',
            body: data,
          });
          return reply(202, job);
        }
        if (url.pathname === '/admin/opencode-update') {
          const data = await readBody(req);
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw Object.assign(new Error('Тело запроса должно быть JSON-объектом'), { statusCode: 400 });
          }
          if (
            data.version !== undefined &&
            data.version !== null &&
            (typeof data.version !== 'string' || !data.version.trim())
          ) {
            throw Object.assign(new Error('version: непустая строка (например, 2.1.4) или тег latest'), {
              statusCode: 400,
            });
          }
          if (data.force !== undefined && typeof data.force !== 'boolean') {
            throw Object.assign(new Error('force должен быть boolean'), { statusCode: 400 });
          }
          // Задание только ставится в очередь: npm install требует root, выполняет владелец установки.
          const result = await worker.requestOpencodeUpdate({
            version: data.version ? data.version.trim() : null,
            force: data.force === true,
          });
          return reply(result.status === 'current' ? 200 : 202, result);
        }
        if (parts[0] === 'admin' && parts[1] === 'opencode-update' && parts.length === 4 && parts[3] === 'applied') {
          const jobId = parts[2];
          // Validate jobId: hex 32 characters
          if (!/^[0-9a-fA-F]{32}$/.test(jobId)) {
            return reply(400, { error: 'jobId должен быть хешем из 32-х шестнадцатеричных символов' });
          }
          const data = await readBody(req);
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw Object.assign(new Error('Тело запроса должно быть JSON-объектом'), { statusCode: 400 });
          }
          const version = data.version ?? null;
          // Проверяем задание ДО применения: уже примененное — 409.
          const existing = scheduler ? scheduler.get(jobId) : null;
          if (!existing || existing.kind !== OPENCODE_UPDATE_KIND) return reply(404, { error: 'Задание не найдено' });
          if (existing.status === OPENCODE_UPDATE_STATUSES.applied) return reply(409, { error: 'Уже применено' });
          // Mark as applied in scheduler
          const job = scheduler.markOpencodeUpdateApplied(jobId, { version });
          if (!job) return reply(404, { error: 'Задание не найдено' });
          // Send note to dev task #611 if tracker is configured
          if (worker.tracker) {
            const steps = (job.analysis?.steps ?? []).join(' || ');
            const noteText = `Отчёт об обновлении Open Code CLI: версия ${version ?? 'обновлена'} применена владельцем. Требуется анализ агента: не требуются ли доработки OCW или инфраструктуры после обновления. Шаги: ${steps}`;
            try {
              await worker.noteOpencodeUpdate(noteText);
            } catch (e) {
              console.error('Failed to send note to tracker:', e);
            }
          }
          return reply(200, { status: 'applied', jobId, version });
        }
        if (parts[0] === 'schedule' && parts.length === 3 && parts[2] === 'cancel') {
          if (!scheduler) return reply(503, { error: 'Планировщик не настроен' });
          const job = scheduler.cancel(parts[1]);
          if (!job) return reply(404, { error: 'Задание не найдено' });
          return reply(200, job);
        }
        if (parts[0] === 'tasks' && parts.length === 2 && parts[1] === 'next') {
          const data = await readBody(req);
          const currentDevId = data?.currentDevId;
          if (!currentDevId) throw new Error('Нужен currentDevId тела запроса');
          const next = await worker.queueNext(currentDevId);
          if (!next) return reply(200, { queued: false, message: 'Следующая задача не найдена или уже в очереди' });
          return reply(200, { queued: true, ...next });
        }
        if (parts[0] === 'tasks' && parts.length === 3) {
          if (parts[2] === 'cancel') return reply(200, await worker.cancel(parts[1]));
          if (parts[2] === 'retry') {
            const data = await readBody(req);
            if (!data || typeof data !== 'object' || (data.resume !== undefined && typeof data.resume !== 'boolean'))
              throw new Error('resume должен быть boolean');
            if (data.force !== undefined && typeof data.force !== 'boolean')
              throw new Error('force должен быть boolean');
            return reply(
              200,
              await worker.retry(parts[1], { resume: data.resume === true, force: data.force === true }),
            );
          }
          if (parts[2] === 'export') {
            const data = await readBody(req);
            const number = Number(data?.attempt ?? 0) || null;
            return reply(
              200,
              await worker.export(parts[1], number, { out: data?.out, includeArchive: data?.includeArchive === true }),
            );
          }
          if (parts[2] === 'restore') {
            const data = await readBody(req);
            const number = Number(data?.attempt ?? 0) || null;
            return reply(200, await worker.restore(parts[1], number));
          }
        }
      }
      reply(404, { error: 'Маршрут не найден' });
    } catch (e) {
      reply(e.statusCode ?? 400, { error: e.message });
    }
  };
  const server = http.createServer((req, res) => {
    const request = handle(req, res);
    pending.add(request);
    void request.finally(() => pending.delete(request)).catch(() => {});
  });
  server.drainRequests = async () => {
    server.closeAllConnections();
    await Promise.allSettled(pending);
  };
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.timeout = 120000;
  return server;
}
