#!/usr/bin/env node
import fs from 'node:fs';
import { uploadTaskArtifact } from './task-artifact-client.mjs';
import os from 'node:os';
import path from 'node:path';
import { updaterRequest, updaterSocket, validateUpdateRequest, waitUpdateJob } from './updater-client.mjs';

/** Клиент к API воркера: общая проверка URL и токена. */
function clientConfig(flags) {
  let client = {};
  const file = flags.config ?? process.env.OCW_CLIENT_CONFIG ?? path.join(os.homedir(), '.config/ocw/client.json');
  if (fs.existsSync(file)) client = JSON.parse(fs.readFileSync(file, 'utf8'));
  const base = flags.url ?? process.env.OCW_URL ?? client.url ?? 'http://127.0.0.1:8790';
  const address = new URL(base);
  if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password)
    throw new Error('Неверный URL');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname);
  if (address.protocol === 'http:' && !local && !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address.hostname))
    throw new Error('HTTP без TLS разрешён только через loopback или Tailscale');
  const token = process.env.OCW_TOKEN ?? client.token;
  if (!token) throw new Error('Нужен OCW_TOKEN или клиентский файл с token');
  return { base, token };
}

/** Запрос к API воркера с общими правилами доступа; кидает ошибку с текстом из ответа. */
async function apiRequest(flags, pathname, { method = 'GET', body, timeoutMs = 120000 } = {}) {
  const { base, token } = clientConfig(flags);
  const response = await fetch(new URL(pathname, base), {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error ?? `HTTP ${response.status}`);
    error.httpStatus = response.status;
    throw error;
  }
  return result;
}

const modelCheckHttpTimeoutMs = 10000;
const modelCheckFinalHttpTimeoutMs = 2000;
const modelCheckJobPattern = /^[0-9a-f]{32}$/;

/** Проверяем адрес и поля job до того, как начать по ним опрос: чужой URL не должен получить токен. */
function validModelCheckJob(value) {
  const job = value && typeof value === 'object' ? value : {};
  if (!modelCheckJobPattern.test(job.jobId ?? '') || !['running', 'succeeded', 'failed'].includes(job.status))
    throw new Error('API воркера вернул неверный статус проверки моделей');
  const statusUrl = `/model/check/${job.jobId}`;
  if (job.statusUrl !== statusUrl || !Number.isFinite(job.deadlineAt) || !Number.isFinite(job.pollIntervalMs))
    throw new Error('API воркера вернул неполный статус проверки моделей');
  if (job.pollIntervalMs <= 0) throw new Error('API воркера вернул неверный интервал опроса проверки моделей');
  return job;
}

/**
 * Запуск без слепого повтора POST. Если ответ потерян, восстанавливаем текущий/последний checkJob через GET /model:
 * он может уже быть terminal; повторный POST в этой ситуации неизбежно создал бы новую проверку.
 */
async function startModelCheck(flags) {
  let job;
  try {
    job = validModelCheckJob(
      await apiRequest(flags, '/model/check', { method: 'POST', timeoutMs: modelCheckHttpTimeoutMs }),
    );
  } catch (error) {
    // HTTP-ответ — явный отказ маршрута, а не неизвестный исход отправленного запроса.
    if (error.httpStatus) throw error;
    let snapshot;
    try {
      snapshot = await apiRequest(flags, '/model', { timeoutMs: modelCheckHttpTimeoutMs });
    } catch (recoveryError) {
      throw new Error(
        `Ответ на запуск проверки не получен (${error.message}); восстановить job через GET /model не удалось (${recoveryError.message}). Повторный POST не выполнялся`,
      );
    }
    if (!snapshot?.checkJob)
      throw new Error(
        `Ответ на запуск проверки не получен (${error.message}), а GET /model не вернул checkJob. Исход запуска неизвестен; повторный POST не выполнялся`,
      );
    job = validModelCheckJob(snapshot.checkJob);
    console.error(
      `Ответ на запуск проверки не получен; наблюдаю текущий/последний jobId ${job.jobId}. Повторный POST не выполнялся`,
    );
  }
  return job;
}

/**
 * Опрос ограничен серверным deadlineAt, а каждый запрос — ещё и транспортным таймаутом. После дедлайна делается
 * ровно одно последнее короткое чтение: завершившийся только что job не будет ошибочно показан как running.
 */
async function waitModelCheck(flags, initial) {
  let current = initial;
  let finalRead = false;
  let lastReadFailed = false;
  while (true) {
    if (current.status !== 'running' && Object.hasOwn(current, 'result')) return { job: current, lastReadFailed };
    const remaining = current.deadlineAt - Date.now();
    if (remaining <= 0) {
      if (finalRead) return { job: current, lastReadFailed };
      finalRead = true;
    }
    try {
      const next = validModelCheckJob(
        await apiRequest(flags, current.statusUrl, {
          timeoutMs: finalRead
            ? modelCheckFinalHttpTimeoutMs
            : Math.max(1, Math.min(modelCheckHttpTimeoutMs, remaining)),
        }),
      );
      if (next.jobId !== current.jobId) throw new Error('API воркера сменил jobId во время опроса');
      current = next;
      lastReadFailed = false;
      if (current.status !== 'running') return { job: current, lastReadFailed };
    } catch (error) {
      // 404/401 и неверный контракт не маскируем ожиданием; временный обрыв чтения не отменяет серверный job.
      if ((error.httpStatus && error.httpStatus < 500) || /API воркера/.test(error.message)) throw error;
      lastReadFailed = true;
    }
    if (finalRead) return { job: current, lastReadFailed };
    const pauseMs = Math.min(current.pollIntervalMs, Math.max(0, current.deadlineAt - Date.now()));
    if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
}

/** model --check: success сохраняет прежний modelState; running и failed отдают наблюдаемый статус job. */
async function checkModel(flags) {
  const started = await startModelCheck(flags);
  if (!flags.json && started.status === 'running')
    console.error(`Проверка моделей запущена: jobId ${started.jobId}. Ожидаю завершения…`);
  const { job, lastReadFailed } = await waitModelCheck(flags, started);
  if (job.status === 'succeeded') {
    if (!job.result || typeof job.result !== 'object')
      throw new Error(`Проверка ${job.jobId} завершилась, но получить modelState по ${job.statusUrl} не удалось`);
    console.log(JSON.stringify(job.result, null, 2));
    return;
  }
  console.log(JSON.stringify(job, null, 2));
  if (job.status === 'failed') {
    console.error(`Проверка моделей не удалась: jobId ${job.jobId}. ${job.error ?? 'Неизвестная ошибка'}`);
    console.error(`Статус и результат: ${job.statusUrl}`);
    process.exitCode = 1;
    return;
  }
  console.error(`Проверка продолжается: jobId ${job.jobId}. Ожидание CLI завершено, серверная проверка не отменена.`);
  console.error(
    `Статус: ${job.statusUrl}${lastReadFailed ? ' (последнее чтение не удалось; показан прежний статус running)' : ''}`,
  );
}

/** Интервал «10s» / «15m» / «2h» / «1d» в миллисекундах. */
function parseDuration(text) {
  const m = /^(\d+)\s*([smhd])$/.exec(String(text).trim());
  if (!m) throw new Error(`Неверный интервал «${text}»: ожидается число с единицей s, m, h или d (например 15m)`);
  const unit = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2]];
  return Number(m[1]) * unit;
}

/** Момент запуска: ISO 8601, мс epoch или «+<интервал>» от текущего момента. */
function parseAt(text) {
  const s = String(text).trim();
  if (s.startsWith('+')) return Date.now() + parseDuration(s.slice(1));
  if (/^\d{10,15}$/.test(s)) return Number(s);
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`Неверная дата «${s}»: ожидается ISO 8601 (2026-12-08T10:00) или +30m`);
  return t;
}

const help = `Очередь OpenCode Worker
  ocw add --project tfc-plans --text 'Dev-задача #430 «…» — dev_get id=430 — URL'
  ocw add --project tfc-plans --file prompt.txt  (или --file - для stdin)
  ocw quality catalog | evaluate --file FILE --db FILE | show ID --db FILE — офлайн-проверка записанного ответа
  ocw quota show | refresh SOURCE — свежесть доверенных наблюдений, обновление только из защищённого источника
  ocw quality pipeline-fixture --file SCENARIO --db FILE --run-id ID — штатный pipeline с локальным transport
  ocw quality fixture --file SCENARIO --db FILE --run-id ID | recover ID --db FILE — только собственная HTTP-фикстура
  ocw list | current | history | status | resources
  ocw show ID | logs ID [--attempt N] [--offset B] [--limit B] [--filter TEXT] [--stream S] | cancel ID | retry ID [--resume] [--force]
  ocw diagnose ID — все попытки, последний полезный шаг, активная команда, длительность, артефакты, состояние dev-задачи
  ocw diff ID [--attempt N] — изменения попытки и связанные worktree
  ocw artifact upload FILE --artifact-url URL --task-ref REF --artifact-token-file FILE — вложение через отдельное право TaskService
  ocw export ID [--attempt N] [--out FILE] [--include-archive] — архив артефактов попытки
  ocw restore ID [--attempt N] — восстановить worktree отменённой попытки из её архива
  ocw model [--check] — модель NVIDIA и каталог провайдера; --check — запустить проверку или присоединиться к ней
  ocw admin update --revision SHA [--timeout N] — обновить worker отдельной службой и дождаться результата
  ocw admin self-update --revision SHA [--timeout N] — то же обновление через привилегированный сервис
  ocw add-next [--current ID] — поставить следующую задачу из очереди после указанной (или текущей running)
  ocw check — проверить подключение к API воркера (GET /status)
  ocw run [--timeout СЕК] [--cwd КАТ] [--] <команда> [аргументы…] — выполнить команду от имени воркера (защищённые пути запрещены)
  ocw schedule [--at ДАТА | --every ИНТЕРВАЛ] [--timeout СЕК] [--cwd КАТ] [--] <команда> [аргументы…] — запланировать (без --at/--every — сразу; вывод: ID задания)
  ocw schedule list — список запланированных заданий
  ocw schedule show ID | cancel ID — показать / отменить задание
  ocw pause | resume
  Интервал: 10s, 15m, 2h, 1d. Дата: ISO 8601 или +30m. Разделитель -- обязателен, если аргументы похожи на флаги.
  Общие флаги: --json, --url URL, --config PATH
  Потоки журнала: output (журнал агента), journal (стадии), tools (вызовы инструментов), system (журнал systemd).
  Ключ: OCW_TOKEN или token в ~/.config/ocw/client.json.
  Адрес: OCW_URL или url в клиентском файле (по умолчанию http://127.0.0.1:8790).
  pause запрещает новые запуски; текущая задача продолжает работу.`;

async function main() {
  const positional = [];
  // После команды для run/schedule всё остальное — аргументы самой команды, а не флаги ocw.
  const rawArgs = [];
  let raw = false;
  let rawForced = false;
  const flags = {};
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (raw) {
      rawArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      raw = true;
      rawForced = true;
      continue;
    }
    if (['--help', '-h'].includes(arg)) {
      console.log(help);
      return;
    }
    if (arg === '--json') flags.json = true;
    else if (arg === '--resume') flags.resume = true;
    else if (arg === '--check') flags.check = true;
    else if (arg === '--force') flags.force = true;
    else if (arg === '--include-archive') flags.includeArchive = true;
    else if (
      [
        '--artifact-url',
        '--task-ref',
        '--artifact-token-file',
        '--project',
        '--text',
        '--file',
        '--db',
        '--run-id',
        '--attempt',
        '--url',
        '--config',
        '--offset',
        '--limit',
        '--filter',
        '--stream',
        '--out',
        '--revision',
        '--socket',
        '--timeout',
        '--cwd',
        '--at',
        '--every',
        '--current',
      ].includes(arg)
    ) {
      if (process.argv[i + 1] === undefined) throw new Error(`Нет значения ${arg}`);
      flags[arg.slice(2)] = process.argv[++i];
    } else if (arg.startsWith('-')) throw new Error(`Неизвестный флаг ${arg}`);
    else positional.push(arg);
    // run/schedule: позиционный аргумент после имени команды — сама команда; дальнейшие слова — её аргументы.
    if (!raw && positional.length >= 2 && (positional[0] === 'run' || positional[0] === 'schedule')) {
      const sub = positional[1];
      const scheduleSubcommand = positional[0] === 'schedule' && !rawForced && ['list', 'show', 'cancel'].includes(sub);
      if (!scheduleSubcommand) {
        raw = true;
        rawArgs.push(...positional.slice(2));
        positional.length = 2;
      }
    }
  }
  const [command, id] = positional;
  if (!command) {
    console.log(help);
    return;
  }
  if (command === 'artifact') {
    if (
      id !== 'upload' ||
      positional.length !== 3 ||
      Object.keys(flags).some((k) => !['artifact-url', 'task-ref', 'artifact-token-file', 'json'].includes(k)) ||
      !flags['artifact-url'] ||
      !flags['task-ref'] ||
      !flags['artifact-token-file']
    )
      throw Error('Нужны artifact upload FILE --artifact-url URL --task-ref REF --artifact-token-file FILE');
    const result = await uploadTaskArtifact({
      url: flags['artifact-url'],
      ref: flags['task-ref'],
      file: positional[2],
      tokenFile: flags['artifact-token-file'],
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'quota') {
    if (
      Object.keys(flags).some((k) => !['url', 'config', 'json'].includes(k)) ||
      !['show', 'refresh'].includes(id) ||
      positional.length !== (id === 'show' ? 2 : 3)
    )
      throw new Error('Команды: ocw quota show | refresh SOURCE; числовой бюджет и путь не принимаются');
    console.log(
      JSON.stringify(
        await apiRequest(
          flags,
          id === 'show' ? '/quota' : '/quota/refresh',
          id === 'show' ? {} : { method: 'POST', body: { sourceId: positional[2] } },
        ),
        null,
        2,
      ),
    );
    return;
  }
  if (command === 'quality') {
    const { qualityCatalog, prepareQualityStorage, recordQualityRun, readQualityRun, finalizeQualityJournal } =
      await import('./quality-cases.mjs');
    if (Object.keys(flags).some((k) => !['file', 'db', 'run-id', 'json'].includes(k)))
      throw new Error('В quality не допускаются сетевые настройки и управляющие флаги');
    if (id === 'catalog') {
      console.log(JSON.stringify(qualityCatalog(), null, 2));
      return;
    }
    if (!['evaluate', 'show', 'fixture', 'pipeline-fixture', 'recover'].includes(id) || !flags.db)
      throw new Error(
        'Команды quality: catalog, evaluate, fixture, pipeline-fixture, show, recover; для записи и чтения нужен --db FILE',
      );
    const { DatabaseSync } = await import('node:sqlite');
    if (['evaluate', 'fixture', 'pipeline-fixture'].includes(id) && !flags.file)
      throw new Error('Нужен файл записанного прогона --file');
    let input;
    if (['evaluate', 'fixture', 'pipeline-fixture'].includes(id)) {
      const handle = fs.openSync(flags.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(handle);
        if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Нужен обычный JSON-файл не более 1 МБ');
        const buffer = Buffer.alloc(stat.size + 1);
        const bytes = fs.readSync(handle, buffer, 0, buffer.length, 0);
        if (bytes !== stat.size) throw new Error('Входной файл изменился во время чтения');
        input = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
      } finally {
        fs.closeSync(handle);
      }
    }
    if (['show', 'recover'].includes(id) && !positional[2]) throw new Error('Нужен ID прогона');
    const db = new DatabaseSync(flags.db, { readOnly: id === 'show' });
    try {
      if (id !== 'show') prepareQualityStorage(db);
      let result;
      if (id === 'evaluate') result = recordQualityRun(db, input);
      else if (id === 'recover') result = finalizeQualityJournal(db, positional[2], { recover: true });
      else if (id === 'fixture' || id === 'pipeline-fixture') {
        const runFixture =
          id === 'pipeline-fixture'
            ? (await import('./bench/quality-fixture.mjs')).runQualityFixturePipeline
            : (await import('./quality-runner.mjs')).runQualityFixture;
        const controller = new AbortController();
        const abort = () => controller.abort();
        process.once('SIGINT', abort);
        process.once('SIGTERM', abort);
        try {
          result = await runFixture(db, { scenario: input, runId: flags['run-id'], signal: controller.signal });
        } finally {
          process.off('SIGINT', abort);
          process.off('SIGTERM', abort);
        }
      } else result = readQualityRun(db, positional[2]);
      if (!result) throw new Error('Прогон не найден');
      console.log(JSON.stringify(result, null, 2));
    } finally {
      db.close();
    }
    return;
  }
  if (command === 'admin') {
    if (id !== 'update' && id !== 'self-update') {
      throw new Error('Подкоманды admin: update, self-update');
    }
    const request = validateUpdateRequest({
      revision: flags.revision,
      timeout: flags.timeout === undefined ? 60 : Number(flags.timeout),
    });
    let read;
    let job;
    const local =
      flags.socket || (!flags.url && !process.env.OCW_URL && !flags.config && !process.env.OCW_CLIENT_CONFIG);
    if (local) {
      const socketPath = flags.socket ?? updaterSocket;
      try {
        job = await updaterRequest('/jobs', { socketPath, method: 'POST', body: request });
        read = (jobId) => updaterRequest(`/jobs/${jobId}`, { socketPath });
      } catch (error) {
        // Эти ошибки соединения означают, что сервер не мог принять запрос; прочие POST не повторяем.
        if (flags.socket || !['ENOENT', 'EACCES', 'ECONNREFUSED'].includes(error.code)) throw error;
      }
    }
    if (!job) {
      job = await apiRequest(flags, '/admin/self-update', { method: 'POST', body: request, timeoutMs: 15000 });
      read = (jobId) => apiRequest(flags, `/admin/update/${jobId}`, { timeoutMs: 10000 });
    }
    if (!flags.json) console.error(`Обновление принято: ${job.jobId}. Ожидаю завершения…`);
    const completed = await waitUpdateJob(job, read);
    const result = { ...completed.result, jobId: completed.jobId, status: completed.status };
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) {
      console.log(`Обновление завершено: ревизия ${result.revision}, API готов, ревизия подтверждена`);
    } else console.error(`Ошибка обновления: ${result.error ?? 'неизвестная ошибка'}`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'run' || command === 'schedule') {
    const timeoutSec = flags.timeout === undefined ? undefined : Number(flags.timeout);
    if (
      command === 'run' &&
      timeoutSec !== undefined &&
      (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600)
    )
      throw new Error('Неверный --timeout: от 1 до 3600 секунд');
    if (
      command === 'schedule' &&
      timeoutSec !== undefined &&
      (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 86400)
    )
      throw new Error('Неверный --timeout: от 1 до 86400 секунд');
    const cmd = rawForced ? rawArgs[0] : positional[1];
    const cmdArgs = rawForced ? rawArgs.slice(1) : rawArgs;
    const cwd = flags.cwd ? path.resolve(flags.cwd) : undefined;
    // Подкоманды schedule: list | show ID | cancel ID
    if (command === 'schedule' && positional[1] && ['list', 'show', 'cancel'].includes(positional[1]) && !rawForced) {
      const sub = positional[1];
      if (sub === 'list') {
        const jobs = await apiRequest(flags, '/schedule');
        if (flags.json) {
          console.log(JSON.stringify(jobs, null, 2));
          return;
        }
        if (!jobs.length) console.log('Запланированных заданий нет.');
        for (const j of jobs)
          console.log(
            `${j.id}  ${j.status}  ${j.everyMs ? `каждые ${Math.round(j.everyMs / 1000)} с` : 'разовое'}  запуск ${new Date(j.runAt).toISOString()}  ${j.command} ${j.args.join(' ')}`,
          );
        return;
      }
      const id = positional[2];
      if (!id) throw new Error(`Нужно: ocw schedule ${sub} ID`);
      const job =
        sub === 'show'
          ? await apiRequest(flags, `/schedule/${encodeURIComponent(id)}`)
          : await apiRequest(flags, `/schedule/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      if (flags.json) console.log(JSON.stringify(job, null, 2));
      else if (sub === 'cancel') console.log(`Задание ${job.id}: ${job.status}`);
      else console.log(JSON.stringify(job, null, 2));
      return;
    }
    if (!cmd)
      throw new Error(
        command === 'run'
          ? 'Нужна команда: ocw run [--timeout СЕК] [--cwd КАТ] [--] <команда> [аргументы…]'
          : 'Нужна команда: ocw schedule [--at ДАТА | --every ИНТЕРВАЛ] [--timeout СЕК] [--cwd КАТ] [--] <команда> [аргументы…]',
      );
    if (command === 'run') {
      const timeout = timeoutSec ?? 120;
      const result = await apiRequest(flags, '/run', {
        method: 'POST',
        body: { command: cmd, args: cmdArgs, cwd, timeout },
        timeoutMs: (timeout + 30) * 1000,
      });
      if (flags.json) console.log(JSON.stringify(result, null, 2));
      else {
        if (result.stdout) process.stdout.write(result.stdout);
        if (result.stderr) process.stderr.write(result.stderr);
        if (result.timedOut) console.error(`Таймаут ${timeout} с — процесс остановлен`);
      }
      process.exitCode = result.timedOut ? 124 : (result.code ?? 1);
      return;
    }
    // schedule: создание задания
    if (flags.at !== undefined && flags.every !== undefined) throw new Error('Укажите только одно: --at или --every');
    const body = {
      command: cmd,
      args: cmdArgs,
      cwd,
      timeoutMs: timeoutSec === undefined ? undefined : Math.round(timeoutSec * 1000),
    };
    if (flags.at !== undefined) body.at = parseAt(flags.at);
    else if (flags.every !== undefined) body.everyMs = parseDuration(flags.every);
    if (body.everyMs !== undefined && body.everyMs < 60000)
      throw new Error('Интервал повторения — не меньше 60 секунд');
    const job = await apiRequest(flags, '/schedule', { method: 'POST', body });
    if (flags.json) console.log(JSON.stringify(job, null, 2));
    else
      console.log(
        `Задание ${job.id} запланировано: ${new Date(job.runAt).toISOString()}${job.everyMs ? `, далее каждые ${Math.round(job.everyMs / 1000)} с` : ''} — ${job.command} ${job.args.join(' ')}`,
      );
    return;
  }
  const { base, token } = clientConfig(flags);
  let route,
    method = 'GET',
    data;
  if (command === 'add') {
    let text = flags.text;
    if (flags.file) text = fs.readFileSync(flags.file === '-' ? 0 : flags.file, 'utf8');
    let clientProject;
    try {
      const f = flags.config ?? process.env.OCW_CLIENT_CONFIG ?? path.join(os.homedir(), '.config/ocw/client.json');
      clientProject = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).project : undefined;
    } catch {
      clientProject = undefined;
    }
    data = { project: flags.project ?? clientProject, text };
    route = '/tasks';
    method = 'POST';
  } else if (command === 'add-next') {
    data = { currentDevId: flags.current };
    route = '/tasks/next';
    method = 'POST';
  } else if (command === 'check') {
    route = '/status';
    method = 'GET';
  } else if (command === 'list') route = '/tasks?status=pending,blocked,running';
  else if (command === 'current') route = '/tasks?status=running';
  else if (command === 'history') route = '/tasks?status=completed,failed,cancelled';
  else if (['status', 'resources', 'pause', 'resume'].includes(command)) {
    route = '/' + command;
    if (['pause', 'resume'].includes(command)) method = 'POST';
  } else if (command === 'model') route = '/model';
  else if (['show', 'logs', 'cancel', 'retry', 'diagnose', 'diff', 'export', 'restore'].includes(command)) {
    if (!id) throw new Error('Нужен ID задачи очереди');
    route = '/tasks/' + encodeURIComponent(id) + (command === 'show' ? '' : '/' + command);
    const query = new URLSearchParams();
    if (flags.attempt) query.set('attempt', flags.attempt);
    if (command === 'logs') {
      if (flags.offset) query.set('offset', flags.offset);
      if (flags.limit) query.set('limit', flags.limit);
      if (flags.filter) query.set('filter', flags.filter);
      if (flags.stream) query.set('stream', flags.stream);
    }
    if (query.size) route += '?' + query.toString();
    if (['cancel', 'retry', 'export', 'restore'].includes(command)) method = 'POST';
    if (command === 'retry') data = { resume: !!flags.resume, force: !!flags.force };
    if (command === 'export')
      data = {
        attempt: flags.attempt ? Number(flags.attempt) : undefined,
        out: flags.out,
        includeArchive: !!flags.includeArchive,
      };
    if (command === 'restore') data = { attempt: flags.attempt ? Number(flags.attempt) : undefined };
  } else throw new Error(`Неизвестная команда ${command}`);
  if (command === 'model' && flags.check) {
    await checkModel(flags);
    return;
  }
  const response = await fetch(new URL(route, base), {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else if (command === 'logs') process.stdout.write(result.text ?? '');
  else if (Array.isArray(result)) {
    if (!result.length) console.log('Задач нет.');
    for (const t of result)
      console.log(`${t.id}  ${t.status}  ${t.project}  #${t.devId}  попыток ${t.attempts.length}`);
  } else if (command === 'diagnose') console.log(diagnoseText(result));
  else if (command === 'check') {
    const { paused, running, waiting, model, error } = result ?? {};
    console.log(
      `API воркера доступен. Пауза: ${paused ? 'да' : 'нет'}, запущено: ${running ? 'да' : 'нет'}, waiting: ${waiting ?? 0}`,
    );
    // selection — снимок выбора (объект): в строку идёт id, иначе печаталось «[object Object]».
    const picked = typeof model?.selection === 'object' && model.selection ? model.selection.id : model?.selection;
    if (model) console.log(`Модель: ${picked ?? model.model ?? '—'}`);
    if (error) console.error(`Ошибка: ${error}`);
  } else if (command === 'add-next') {
    if (result.queued) console.log(`Задача #${result.devId} поставлена в очередь: ${result.title ?? ''}`);
    else console.log(`Следующая задача не поставлена: ${result.message ?? 'неизвестно'}`);
  } else console.log(JSON.stringify(result, null, 2));
}

/** Человеческий вид диагностики: попытки, причины, полезный шаг, артефакты, состояние dev-задачи. */
function diagnoseText(data) {
  const lines = [];
  const task = data.task ?? {};
  lines.push(`Задача очереди ${task.id} — dev #${task.devId}, проект ${task.project}, статус ${task.status}`);
  if (task.error) lines.push(`Ошибка: ${task.error}`);
  if (task.result)
    lines.push(
      `Итог: попытка ${task.result.attempt}, ${task.result.outcome}${task.result.reason ? ` (${task.result.reason})` : ''}`,
    );
  if (data.dev) {
    lines.push(
      `Dev-задача: статус ${data.dev.status ?? '—'}, исполнитель ${data.dev.assignee ?? '—'}, ветка ${data.dev.branch ?? '—'}${
        data.dev.url ? ` — ${data.dev.url}` : ''
      }`,
    );
    if (data.dev.error) lines.push(`Dev-задача недоступна: ${data.dev.error}`);
  }
  lines.push(`Попыток: ${data.attempts?.length ?? 0}`);
  for (const attempt of data.attempts ?? []) {
    const duration = attempt.durationMs ? `${Math.round(attempt.durationMs / 1000)} с` : 'не завершена';
    lines.push(
      `— попытка ${attempt.number}: ${attempt.outcome ?? 'выполняется'}${attempt.reason ? ` (${attempt.reason})` : ''}, ${duration}, unit ${attempt.unit}, ветка ${attempt.branch}`,
    );
    if (attempt.error) lines.push(`    ошибка: ${attempt.error}`);
    if (attempt.network?.endpoint || attempt.network?.status)
      lines.push(
        `    сеть: ${attempt.network.operation ?? '—'}${attempt.network.endpoint ? ` ${attempt.network.endpoint}` : ''}${
          attempt.network.status ? ` HTTP ${attempt.network.status}` : ''
        }${attempt.network.cause?.code ? ` ${attempt.network.cause.code}` : ''}`,
      );
    const useful = attempt.lastUsefulStep;
    if (useful) lines.push(`    последний полезный шаг: ${useful.stage}/${useful.event} — ${useful.detail ?? ''}`);
    if (attempt.lastTool)
      lines.push(
        `    последний инструмент: ${attempt.lastTool.name}${attempt.lastTool.title ? ` — ${attempt.lastTool.title}` : ''}`,
      );
    lines.push(
      `    артефакты: ${(attempt.artifacts ?? []).map((a) => `${a.name} (${a.bytes} Б)`).join(', ') || 'нет'}`,
    );
  }
  if (data.current?.command)
    lines.push(`Активная команда: pid ${data.current.command.pid} — ${data.current.command.command}`);
  if (data.loop?.detected) lines.push(`Зацикливание: ${data.loop.reason}`);
  if (data.worktrees?.length) {
    lines.push('Worktree:');
    for (const w of data.worktrees) lines.push(`— ${w.project}: ${w.path} (${w.branch ?? '—'})`);
  }
  return lines.join('\n');
}
main().catch((e) => {
  console.error(`Ошибка: ${e.message}`);
  process.exitCode = 1;
});
