#!/usr/bin/env node
/** Root-служба вне ocw.service: принимает только закреплённый выпуск worker, не команды агента. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { selfUpdate } from './update.mjs';
import { updaterSocket, updateJobPattern, validateUpdateRequest } from './updater-client.mjs';

const stateDirectory = '/var/lib/ocw-updater';

/** Параметры фабрики нужны изолированному смоуку; HTTP-клиент не может их задавать. */
export function createUpdater({ stateDir = stateDirectory, performUpdate = selfUpdate, afterJob = () => {} } = {}) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let active = null;
  const file = (id) => path.join(stateDir, `job-${id}.json`);
  const save = (job) => {
    fs.writeFileSync(file(job.jobId) + '.tmp', JSON.stringify(job), { mode: 0o600 });
    fs.renameSync(file(job.jobId) + '.tmp', file(job.jobId));
  };
  // После аварии root-службы ничего не запускаем повторно: код/rollback должен проверить владелец.
  for (const name of fs.readdirSync(stateDir)) {
    if (!/^job-[0-9a-f]{32}\.json$/.test(name)) continue;
    const job = JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'));
    if (!['accepted', 'running'].includes(job.status)) continue;
    save({
      ...job,
      status: 'interrupted',
      finishedAt: new Date().toISOString(),
      result: { ok: false, error: 'Обновляющий сервис был прерван; проверьте выпуск, паузу и rollback перед повтором' },
    });
  }
  const server = http.createServer(async (req, res) => {
    const reply = (code, value) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.headers.origin) return reply(403, { error: 'Браузерный доступ запрещён' });
      if (req.method === 'GET' && req.url.startsWith('/jobs/')) {
        const id = req.url.slice('/jobs/'.length);
        if (!updateJobPattern.test(id) || !fs.existsSync(file(id))) return reply(404, { error: 'Задание не найдено' });
        return reply(200, JSON.parse(fs.readFileSync(file(id), 'utf8')));
      }
      if (req.method !== 'POST' || req.url !== '/jobs') return reply(404, { error: 'Маршрут не найден' });
      let text = '';
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 4096) return reply(413, { error: 'Запрос слишком большой' });
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return reply(400, { error: 'Неверный JSON' });
      }
      const request = validateUpdateRequest(data);
      if (active) return reply(409, { error: 'Другое обновление уже выполняется', jobId: active });
      const job = {
        ...request,
        jobId: randomBytes(16).toString('hex'),
        status: 'accepted',
        createdAt: new Date().toISOString(),
      };
      active = job.jobId;
      save(job);
      res.once('finish', () =>
        setImmediate(async () => {
          try {
            job.status = 'running';
            job.startedAt = new Date().toISOString();
            save(job);
            // Адрес API не задаём: update.mjs берёт его из клиентского файла воркера — демон может слушать
            // не loopback (например, адрес Tailscale), и тогда константа не находит работающий API.
            job.result = await performUpdate({
              revision: request.revision,
              timeout: request.timeout,
              sudo: false,
            });
            job.status = job.result?.ok ? 'succeeded' : 'failed';
          } catch (error) {
            job.result = { ok: false, error: String(error.message ?? error).slice(0, 2000) };
            job.status = 'failed';
          } finally {
            job.finishedAt = new Date().toISOString();
            save(job);
            active = null;
            afterJob(job);
          }
        }),
      );
      reply(202, { ...job, statusUrl: `/admin/update/${job.jobId}` });
    } catch (error) {
      reply(error.statusCode ?? 500, { error: error.message });
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.maxConnections = 32;
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  if (process.getuid?.() !== 0) throw new Error('Обновляющий сервис запускается только root systemd unit');
  if (process.argv.length !== 2) throw new Error('Обновляющий сервис не принимает аргументы');
  process.umask(0o077);
  for (const dir of [stateDirectory, path.dirname(updaterSocket), path.dirname(fileURLToPath(import.meta.url))]) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== 0 || stat.mode & 0o022)
      throw new Error(`Каталог должен принадлежать root и быть недоступен для записи другим: ${dir}`);
  }
  // Новый root-код применяется только после сохранения результата текущего задания.
  const revisionFile = new URL('./REVISION', import.meta.url);
  const loadedRevision = fs.readFileSync(revisionFile, 'utf8').trim();
  const server = createUpdater({
    afterJob: () => {
      if (fs.readFileSync(revisionFile, 'utf8').trim() !== loadedRevision) server.close(() => process.exit(0));
    },
  });
  server.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(updaterSocket, () => fs.chmodSync(updaterSocket, 0o660));
}
