import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Worker, workerData, isMainThread } from 'node:worker_threads';
import { Store } from './store.mjs';
import { passiveStats } from './passive-stats.mjs';
import { qualitySummary } from './quality-cases.mjs';

export const statisticsProtocol = 'statistics-v1';
export const frameLimit = 8 * 1024 * 1024;

// Только чтение в отдельном потоке. Снимок согласован, транзакция заканчивается до отправки.
export function readStatistics(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('BEGIN');
    const asOf = Math.floor(Date.now() / 60000) * 60000;
    return {
      stats: Store.readModelStats(db),
      passiveStats: passiveStats(db, { asOf }),
      qualityCases: qualitySummary(db),
    };
  } finally {
    db.close();
  }
}

// Кадры заменяют состояние целиком. Вместо очереди устаревших измерений — один неподтверждённый кадр.
export function statisticsConnection(socket, { workerId, workerEpoch }, read, done) {
  let seq = 0,
    waiting = false,
    ready = false,
    closed = false;
  const streamId = randomUUID();
  let timer = setTimeout(stop, 10000);
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    socket.close();
    done();
  }
  function send() {
    if (closed) return;
    try {
      if (socket.bufferedAmount || waiting) return stop();
      const body = JSON.stringify({
        schemaVersion: 1,
        workerId,
        workerEpoch,
        streamId,
        seq: ++seq,
        eventId: randomUUID(),
        occurredAt: Date.now(),
        type: 'statistics',
        payload: read(),
      });
      if (Buffer.byteLength(body) > frameLimit) return stop();
      waiting = true;
      clearTimeout(timer);
      timer = setTimeout(stop, 8000);
      socket.send(body);
    } catch {
      stop();
    }
  }
  socket.onclose = socket.onerror = stop;
  socket.onmessage = ({ data }) => {
    if (closed) return;
    try {
      if (typeof data !== 'string' || data.length > 4096) return stop();
      const msg = JSON.parse(data);
      if (!ready) {
        if (socket.protocol !== 'ocw' || msg.type !== 'hello' || msg.payload?.statisticsProtocol !== statisticsProtocol)
          return stop();
        ready = true;
        send();
      } else if (msg.type === 'ack' && waiting && msg.seq === seq) {
        waiting = false;
        clearTimeout(timer);
        timer = setTimeout(send, 60000);
      } else stop();
    } catch {
      stop();
    }
  };
  return stop;
}

// При таймауте закрываем весь поток вместе с сокетом, затем создаём новый с полным снимком.
export function startStatistics(options) {
  let stopped = false,
    thread,
    timer;
  function start() {
    if (stopped) return;
    try {
      thread = new Worker(new URL(import.meta.url), {
        workerData: { ...options, statisticsProtocol },
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      thread.on('error', () => {});
      thread.once('exit', retry);
    } catch {
      retry();
    }
  }
  function retry() {
    if (!stopped) timer = setTimeout(start, 5000);
  }
  start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    void thread?.terminate();
  };
}

if (!isMainThread && workerData?.statisticsProtocol === statisticsProtocol) {
  const { url, token, file } = workerData;
  const socket = new WebSocket(new URL('/ocw/statistics', url), ['ocw', token]);
  statisticsConnection(
    socket,
    workerData,
    () => readStatistics(file),
    () => process.exit(0),
  );
}
