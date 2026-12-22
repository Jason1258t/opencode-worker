import { startStatistics, statisticsProtocol } from './statistics-channel.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { controlServer, createControl } from './worker-control.mjs';

// Канал живёт столько же, сколько подписка SessionChannel. Он же отвечает за повторное соединение.
export class DirectChannel {
  constructor({ url, token, workerId = 'main' }) {
    const target = new URL(url);
    if (
      target.protocol !== 'wss:' ||
      target.username ||
      target.password ||
      target.search ||
      target.hash ||
      !workerId ||
      !token ||
      token === 'ocw' ||
      !/^[a-zA-Z0-9._~-]+$/.test(token)
    )
      throw Error('Неверные параметры канала OCW');
    this.url = target.href;
    this.token = token;
    this.workerId = workerId;
  }
  async start(worker, env) {
    this.worker = worker;
    this.control = createControl(worker, this.workerId);
    const port = Number(env.OCW_CONTROL_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Неверный порт управления OCW');
    this.server = controlServer(this.control, {
      key: readFileSync(env.OCW_CONTROL_KEY),
      cert: readFileSync(env.OCW_CONTROL_CERT),
      ca: readFileSync(env.OCW_CONTROL_CA),
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, env.OCW_CONTROL_HOST || '127.0.0.1', resolve);
    });
  }
  // Окно повторов живёт в памяти процесса. После перезапуска меняется эпоха.
  pending = new Map();
  bytes = 0;
  seq = 0;
  acknowledged = 0;
  resetStream() {
    for (const entry of this.pending.values()) entry.fail();
    this.pending.clear();
    this.bytes = this.seq = this.acknowledged = 0;
    this.streamId = randomUUID();
  }
  acknowledge(seq) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.seq) throw Error('Неверная позиция OCW');
    if (seq <= this.acknowledged) return;
    for (const [number, entry] of this.pending) {
      if (number > seq) break;
      this.bytes -= entry.size;
      entry.ok();
      this.pending.delete(number);
    }
    this.acknowledged = seq;
  }
  restore(cursor, socket) {
    if (cursor && (cursor.workerId !== this.workerId || cursor.workerEpoch > this.control.workerEpoch))
      throw Error('Другой воркер или новая эпоха OCW');
    if (
      !cursor ||
      cursor.workerEpoch !== this.control.workerEpoch ||
      cursor.streamId !== this.streamId ||
      cursor.seq < this.acknowledged
    ) {
      this.resetStream();
      return;
    }
    this.acknowledge(cursor.seq);
    for (const entry of this.pending.values()) socket.send(entry.body);
  }
  stream(_, command, signal) {
    return new Promise((resolve) => {
      const socket = new WebSocket(this.url, ['ocw', this.token]);
      const deferred = [];
      let stopStatistics;
      let ready = false,
        finished = false;
      const stop = () => {
        if (finished) return;
        finished = true;
        clearTimeout(connectTimer);
        signal.removeEventListener('abort', stop);
        stopStatistics?.();
        this.send = null;
        this.worker.snapshotFingerprint = null;
        // Отмена и потеря подтверждения снимка не могут разрешить запуск.
        for (const entry of this.pending.values()) if (signal.aborted || entry.type === 'snapshot') entry.fail();
        socket.close();
        resolve();
      };
      const connectTimer = setTimeout(stop, 10000);
      signal.addEventListener('abort', stop, { once: true });
      socket.onclose = socket.onerror = stop;
      socket.onopen = () => {
        if (socket.protocol !== 'ocw') stop();
      };
      const start = (payload) => {
        if (ready || socket.protocol !== 'ocw') throw Error('Неверный handshake OCW');
        const split =
          payload.statisticsProtocol === statisticsProtocol &&
          Boolean(this.worker.store?.file) &&
          this.worker.store.file !== ':memory:';
        if (Boolean(this.statisticsProtocol) !== split) this.resetStream();
        this.statisticsProtocol = split ? statisticsProtocol : undefined;
        this.restore(payload.cursor, socket);
        ready = true;
        clearTimeout(connectTimer);
        this.send = (type, data) =>
          new Promise((ack, nack) => {
            const max = 8 * 1024 * 1024;
            if (this.pending.size >= 32 || socket.bufferedAmount > max || (!this.seq && type !== 'snapshot'))
              throw Error('Очередь OCW недоступна');
            const seq = this.seq + 1;
            const body = JSON.stringify({
              schemaVersion: 1,
              workerId: this.workerId,
              workerEpoch: this.control.workerEpoch,
              streamId: this.streamId,
              seq,
              eventId: randomUUID(),
              occurredAt: Date.now(),
              stateVersion: this.control.version(),
              type,
              payload: data,
            });
            const size = Buffer.byteLength(body);
            if (size > max || size + this.bytes > 2 * max) throw Error('Окно повторов OCW переполнено');
            socket.send(body);
            this.seq = seq;
            this.bytes += size;
            const fail = () => {
              clearTimeout(timer);
              nack(Error('Нет подтверждения OCW'));
            };
            const timer = setTimeout(() => {
              fail();
              stop();
            }, 8000);
            this.pending.set(seq, {
              body,
              size,
              type,
              ok: () => {
                if (!finished && split && type === 'snapshot' && !stopStatistics) {
                  stopStatistics = startStatistics({
                    url: this.url,
                    token: this.token,
                    file: this.worker.store.file,
                    workerId: this.workerId,
                    workerEpoch: this.control.workerEpoch,
                  });
                }
                clearTimeout(timer);
                ack();
              },
              fail,
            });
            if (seq === 1) {
              command('hello', payload);
              for (const msg of deferred.splice(0)) command(msg.type, msg.payload);
            }
          });
        if (this.seq) command('hello', payload);
        this.worker.snapshotFingerprint = null;
        void this.worker.publishSnapshot().catch(() => {});
      };
      socket.onmessage = ({ data }) => {
        if (finished) return;
        try {
          const msg = JSON.parse(data);
          if (msg.type === 'hello') start(msg.payload);
          else if (!ready) stop();
          else if (msg.type === 'ack') this.acknowledge(msg.seq);
          else if (['watch', 'request'].includes(msg.type)) {
            if (this.seq) command(msg.type, msg.payload);
            else if (deferred.length < 128) deferred.push(msg);
            else stop();
          }
        } catch {
          stop();
        }
      };
    });
  }
  async publish(snapshot) {
    if (
      !this.send ||
      snapshot.statisticsProtocol !== this.statisticsProtocol ||
      snapshot.stateVersion !== this.control.version()
    )
      throw Error('Канал OCW недоступен или снимок устарел');
    await this.send('snapshot', { ...snapshot, workerEpoch: this.control.workerEpoch });
  }
  async request(method, path, body) {
    if (!this.send || method !== 'POST' || path !== 'worker/session') throw Error('Канал сессий OCW недоступен');
    await this.send('event', body);
  }
}

export function configuredChannel(env) {
  if (!Object.keys(env).some((k) => k.startsWith('OCW_CONTROL_') || k.startsWith('OCW_WSS_'))) return null;
  return new DirectChannel({
    url: env.OCW_WSS_URL,
    token: readFileSync(env.OCW_WSS_TOKEN_FILE, 'utf8').trim(),
    workerId: env.OCW_WORKER_ID,
  });
}
