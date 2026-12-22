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
  stream(_, command, signal) {
    return new Promise((resolve) => {
      const socket = new WebSocket(this.url, ['ocw', this.token]);
      const pending = new Map(),
        streamId = randomUUID();
      let seq = 0,
        finished = false;
      const stop = () => {
        if (finished) return;
        finished = true;
        clearTimeout(connectTimer);
        signal.removeEventListener('abort', stop);
        this.send = null;
        this.worker.snapshotFingerprint = null;
        for (const { fail } of pending.values()) fail();
        socket.close();
        resolve();
      };
      const connectTimer = setTimeout(stop, 10000);
      signal.addEventListener('abort', stop, { once: true });
      socket.onclose = socket.onerror = stop;
      socket.onopen = () => {
        if (finished || socket.protocol !== 'ocw') return stop();
        clearTimeout(connectTimer);
        this.send = (type, payload) =>
          new Promise((ack, nack) => {
            if (pending.size >= 32 || socket.bufferedAmount > 8 * 1024 * 1024) throw Error('Очередь OCW переполнена');
            const n = seq + 1;
            const body = JSON.stringify({
              schemaVersion: 1,
              workerId: this.workerId,
              workerEpoch: this.control.workerEpoch,
              streamId,
              seq: n,
              eventId: randomUUID(),
              occurredAt: Date.now(),
              stateVersion: this.control.version(),
              type,
              payload,
            });
            if (Buffer.byteLength(body) > 8 * 1024 * 1024) throw Error('Слишком большое сообщение OCW');
            socket.send(body);
            seq = n;
            const timer = setTimeout(stop, 8000);
            pending.set(n, {
              ok: () => {
                clearTimeout(timer);
                ack();
              },
              fail: () => {
                clearTimeout(timer);
                nack(Error('Нет подтверждения OCW'));
              },
            });
          });
        this.worker.snapshotFingerprint = null;
        void this.worker.publishSnapshot().catch(() => {});
      };
      socket.onmessage = ({ data }) => {
        if (finished) return;
        try {
          const msg = JSON.parse(data);
          if (msg.type === 'ack') {
            pending.get(msg.seq)?.ok();
            pending.delete(msg.seq);
          } else if (['hello', 'watch', 'request'].includes(msg.type)) command(msg.type, msg.payload);
        } catch {
          stop();
        }
      };
    });
  }
  async publish(snapshot) {
    if (!this.send || snapshot.stateVersion !== this.control.version())
      throw Error('Канал OCW недоступен или снимок устарел');
    await this.send('snapshot', snapshot);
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
