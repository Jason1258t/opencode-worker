#!/usr/bin/env node
import { installQuotaMonitor } from './quota-monitor.mjs';
import { loadConfig, readEnvironment } from './config.mjs';
import {
  ordinaryTaskService,
  fenceOrdinarySource,
  validateOrdinaryProjects,
  preflightOrdinaryObservation,
} from './ordinary-task-service.mjs';
import { configuredChannel } from './direct-channel.mjs';
import { Worker } from './worker.mjs';
import { startOperatorControl } from './operator-control.mjs';
import { createApi } from './api.mjs';
import { createV1DiagnosticApi } from './v1-diagnostic.mjs';
import { applyProxyEnv } from './model.mjs';
import { createTfcPlansTracker } from './tracker-tfc-plans.mjs';
import { Scheduler } from './scheduler.mjs';
import { readFileSync } from 'node:fs';
import { exportDailyInput } from './daily-report-input.mjs';
import { previousCivilDate } from './daily-report-publisher.mjs';
import { currentCandidatePolicy } from './src/app/dynamic-pool-policy.mjs';
import { openPoolMembershipLedger } from './src/storage/index.mjs';

process.umask(0o077);
const config = loadConfig(process.argv[2]);
if (config.pullProject && !config.projects[config.pullProject]) throw new Error('Неизвестный pullProject');
// Прокси из worker.env нужен до первого запроса worker: каталог NVIDIA иначе недоступен.
let env = {};
try {
  env = readEnvironment(config.environmentFile);
} catch {
  console.error(`Нет файла окружения ${config.environmentFile}: очередь без трекера`);
}
// Если токенов нет в файле окружения — возьмём из переменных окружения процесса (запуск вручную без worker.env).
if (!env.TFC_PACK_URL) env.TFC_PACK_URL = process.env.TFC_PACK_URL;
if (!env.TFC_PACK_TOKEN) env.TFC_PACK_TOKEN = process.env.TFC_PACK_TOKEN;
applyProxyEnv(env);
// Очередь задач живёт в dev-трекере; без worker.env (TFC_PACK_URL/TFC_PACK_TOKEN) — только локальная очередь
const directChannel = configuredChannel(process.env);
let tracker = null;
if (config.ordinaryTaskService !== undefined) {
  if (!directChannel) throw Error('Нужен WSS для ordinaryTaskService');
  validateOrdinaryProjects(config);
  if (config.ordinaryTaskService.observeOnly && process.env.OCW_SUPERVISED_POOL_FILE !== undefined)
    throw Error('Режим наблюдения несовместим с пулом supervisor');
  if (
    config.ordinaryTaskService.engineering &&
    process.env.OCW_SUPERVISED_POOL_FILE !== '/var/lib/ocw-supervised/pool.json'
  )
    throw Error('Для инженерного источника нужен точный защищённый supervisor');
  tracker = ordinaryTaskService(config, env);
} else
  try {
    tracker = createTfcPlansTracker({
      url: env.TFC_PACK_URL,
      token: env.TFC_PACK_TOKEN,
      agentName: config.agentName,
      siteUrl: config.trackerSiteUrl,
      privateRoute: config.trackerPrivateRoute,
    });
  } catch (error) {
    if (config.trackerPrivateRoute !== undefined) throw error;
    console.error(`Не удалось подключить трекер: только локальная очередь`);
  }
const observeOnly = config.ordinaryTaskService?.observeOnly === true;
const engineeringMigration = preflightOrdinaryObservation(config, process.env.OCW_ENGINEERING_MIGRATION_MANIFEST);
const worker = new Worker(config, undefined, undefined, tracker, { directChannel });
worker.store.lock();
worker.engineeringMigration = engineeringMigration;
if (config.passiveQuotaJournal === true) installQuotaMonitor(worker.store.db);
fenceOrdinarySource(worker.store, config.ordinaryTaskService);
const pool = process.env.OCW_SUPERVISED_POOL_FILE;
if (
  (!engineeringMigration || engineeringMigration.gate.mode !== 'hold') &&
  (pool !== undefined || worker.store.getSetting('supervised-pool') !== undefined)
) {
  const { openSupervisedRuntime } = await import('./supervised-runtime.mjs');
  worker.supervisedRuntime = await openSupervisedRuntime(worker, pool, {
    candidatePolicyFresh: currentCandidatePolicy,
    poolLedger: openPoolMembershipLedger(worker.store),
  });
}
await directChannel?.start(worker, process.env);
const operator = config.strictDirectPanel ? await startOperatorControl(config.stateDir, directChannel) : null;
if (operator) console.log('Локальное аварийное управление:', operator.address());
const scheduler = new Scheduler(config, () => worker.store.list());
const server = createApi(worker, scheduler);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(config.port, config.host, resolve);
});
// Отдельный read-only диагностический API v1: только по явному включению, только loopback,
// 자신의 токен, ошибка запуска не роняет основной API.
let v1Server;
if (config.v1Diagnostic.enabled) {
  const v1StartedAt = Date.now();
  try {
    v1Server = createV1DiagnosticApi(worker, { startedAt: v1StartedAt });
    await new Promise((resolve, reject) => {
      v1Server.once('error', reject);
      v1Server.listen(config.v1Diagnostic.port, '127.0.0.1', resolve);
    });
    console.log(`OpenCode Worker v1 diagnostic: http://127.0.0.1:${config.v1Diagnostic.port}`);
  } catch (e) {
    console.error(`Ошибка запуска v1 диагностического API: ${e.message}`);
  }
}
const background = new Set();
const track = (promise) => {
  background.add(promise);
  void promise.finally(() => background.delete(promise)).catch(() => {});
  return promise;
};
let timer;
let lastCycleError = null;
async function cycle() {
  try {
    await track(worker.tick());
    lastCycleError = null;
  } catch (e) {
    // Стек в журнал — один раз на новую ошибку: повтор каждые pollMs завалил бы systemd-журнал.
    const same = e.message === lastCycleError;
    worker.error = e.message;
    lastCycleError = e.message;
    console.error(`Ошибка цикла worker: ${same ? e.message : (e.stack ?? e.message)}`);
  }
  if (!worker.stopping) timer = setTimeout(cycle, config.pollMs);
}
void cycle();
// Очередь трекера сверяется своим циклом: он медленный (сеть), тик ресурсов — быстрый и локальный
let trackerTimer;
function trackerCycle() {
  track(worker.syncTracker())
    .catch((e) => {
      worker.error = e.message;
      console.error(`Ошибка сверки очереди: ${e.message}`);
    })
    .finally(() => {
      if (!worker.stopping) trackerTimer = setTimeout(trackerCycle, config.trackerPollMs);
    });
}
trackerCycle();
// Живой снимок воркера для сайта — своим циклом: он сетевой, тик ресурсов — быстрый и локальный
let snapshotTimer;
function snapshotCycle() {
  track(worker.publishSnapshot())
    .catch((e) => console.error(`Ошибка публикации снимка: ${e.message}`))
    .finally(() => {
      if (!worker.stopping) snapshotTimer = setTimeout(snapshotCycle, config.snapshotPollMs);
    });
}
snapshotCycle();
// Проверка обновления самого воркера: сверка с origin/main и авто-задание в updater — свой цикл, тик ресурсов не ждёт
let updateTimer;
const updateCheckMs = config.workerUpdate?.checkMs ?? 3600000;
function updateCycle() {
  track(worker.checkWorkerUpdate())
    .catch((e) => console.error(`Ошибка проверки обновления воркера: ${e.message}`))
    .finally(() => {
      if (!worker.stopping) updateTimer = setTimeout(updateCycle, updateCheckMs);
    });
}
if (!worker.supervisedRuntime && !observeOnly) updateCycle();
// Планировщик заданий (ocw schedule): локальный цикл, без сети
let scheduleTimer;
function scheduleCycle() {
  track(scheduler.runDue())
    .catch((e) => console.error(`Ошибка планировщика: ${e.message}`))
    .finally(() => {
      if (!worker.stopping) scheduleTimer = setTimeout(scheduleCycle, config.schedulePollMs);
    });
}
if (!observeOnly) scheduleCycle();
// Зонд скорости моделей (#673): отдельный таймер между задачами,
// не прерывает работающую попытку.
let speedProbeTimer;
let speedProbeRunning = false;
function speedProbeCycle() {
  if (worker.stopping) return;
  const running = worker.store.list().find((t) => t.status === 'running');
  if (running || speedProbeRunning) {
    // Пропускаем этот запуск: есть работающая попытка или зонд уже идёт.
  } else {
    speedProbeRunning = true;
    track(worker.speedProbe.run())
      .catch((e) => console.error(`Ошибка зонда скорости: ${e.message}`))
      .finally(() => {
        speedProbeRunning = false;
      });
  }
  if (!worker.stopping) speedProbeTimer = setTimeout(speedProbeCycle, config.speedProbeIntervalMs);
}
if (!worker.supervisedRuntime && !observeOnly) speedProbeCycle();
// Metadata only, fixed local handoff. No token, HTTP, or new installer defaults in the controller.
let dailyExportTimer;
const dailyExportTimeZone = process.env.OCW_DAILY_EXPORT_TZ;
if (dailyExportTimeZone && !observeOnly) {
  let exportedDate;
  let exportError = false;
  const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version;
  function dailyExportCycle() {
    try {
      const now = Date.now();
      if (previousCivilDate(now, dailyExportTimeZone) !== exportedDate)
        exportedDate = exportDailyInput(worker.store.db, { timeZone: dailyExportTimeZone, now, version });
      exportError = false;
    } catch {
      if (!exportError) console.error('Офис OCW: снимок метаданных недоступен');
      exportError = true;
    }
    if (!worker.stopping) dailyExportTimer = setTimeout(dailyExportCycle, 60_000);
  }
  dailyExportCycle();
}
// Канал сессий для сайта: соединение с выбранным сервером и хвосты транскриптов смотрящих задач (session.mjs)
worker.sessions?.start();
console.log(`OpenCode Worker: http://${config.host}:${config.port}${tracker ? ', трекер подключён' : ''}`);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  worker.stopping = true;
  operator?.close();
  directChannel?.server.stop();
  clearTimeout(timer);
  clearTimeout(trackerTimer);
  clearTimeout(snapshotTimer);
  clearTimeout(scheduleTimer);
  clearTimeout(updateTimer);
  clearTimeout(speedProbeTimer);
  clearTimeout(dailyExportTimer);
  server.close();
  server.closeIdleConnections();
  if (v1Server) {
    v1Server.close();
    v1Server.closeIdleConnections();
  }
  await worker.shutdown({
    background: [...background],
    beforeStoreClose: async () => {
      // Активные API streams закрываются после сохранения результатов безопасных мутаций.
      await server.drainRequests();
      v1Server?.closeAllConnections();
    },
  });
}
process.on('SIGTERM', () =>
  shutdown().catch(() => {
    process.exitCode = 1;
  }),
);
process.on('SIGINT', () =>
  shutdown().catch(() => {
    process.exitCode = 1;
  }),
);
