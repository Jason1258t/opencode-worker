import { createSecureServer } from 'node:http2';
import { createHash } from 'node:crypto';

// Унарные сообщения worker_control.WorkerControl, без сжатия и сторонних зависимостей.
const methods = ['GetState', 'GetCapabilities', 'GetCommandResult', 'PauseExecutor', 'ResumeExecutor'];
const limit = 65536;
function varint(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('Неверное число');
  const bytes = [];
  while (value >= 128) {
    bytes.push(128 + (value % 128));
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}
function frame(fields) {
  const parts = [];
  for (const [index, value] of fields.entries()) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item == null) continue;
      const tag = 8 * (index + 1);
      if (typeof item === 'number') parts.push(varint(tag), varint(item));
      else {
        const bytes = Buffer.from(item);
        parts.push(varint(tag + 2), varint(bytes.length), bytes);
      }
    }
  }
  const data = Buffer.concat(parts),
    header = Buffer.alloc(5);
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}

export function parseRequest(data) {
  if (data.length < 5 || data[0] !== 0 || data.readUInt32BE(1) !== data.length - 5) throw Error('Неверный кадр');
  let i = 5;
  function read() {
    let value = 0;
    for (let shift = 0; shift <= 49 && i < data.length; shift += 7) {
      const byte = data[i++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128 && Number.isSafeInteger(value)) return value;
    }
    throw Error('Неверный varint');
  }
  const result = [];
  while (i < data.length) {
    const tag = read(),
      id = Math.floor(tag / 8);
    if (id < 1 || id > 11 || result[id] != null || tag % 8 !== (id >= 6 && id <= 8 ? 0 : 2))
      throw Error('Неверное поле');
    if (tag % 8 === 0) result[id] = read();
    else {
      const size = read();
      if (size > data.length - i) throw Error('Неверная длина');
      result[id] = id === 11 ? data.subarray(i, i + size) : data.toString('utf8', i, i + size);
      i += size;
    }
  }
  return result;
}

export function createControl(worker, workerId) {
  const strict = worker.config?.strictDirectPanel === true;
  const { store } = worker,
    { db } = store;
  // Даже локальная команда через CLI делает ранее показанную версию устаревшей.
  db.exec(`CREATE TABLE IF NOT EXISTS control_state (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, epoch INTEGER NOT NULL);
 INSERT OR IGNORE INTO control_state VALUES(1,1,0);
 CREATE TABLE IF NOT EXISTS control_receipts(id TEXT PRIMARY KEY, digest TEXT, result TEXT, created INTEGER);
 ${['INSERT', 'UPDATE']
   .map(
     (op) => `CREATE TRIGGER IF NOT EXISTS control_${op} AFTER ${op} ON settings
 WHEN NEW.key='paused' OR NEW.key LIKE 'executor-paused:%'
 BEGIN UPDATE control_state SET version=version+1 WHERE id=1; END;`,
   )
   .join('\n')}`);
  const workerEpoch = db
    .prepare('UPDATE control_state SET epoch=max(epoch+1,?) WHERE id=1 RETURNING epoch')
    .get(Date.now()).epoch;
  if (!Number.isSafeInteger(workerEpoch) || workerEpoch < 1) throw Error('Неверная эпоха воркера');
  const version = () => db.prepare('SELECT version FROM control_state WHERE id=1').get().version;
  function invoke(method, fields) {
    const [, id, target, executor = '', task, attempt, expected, issued, expires, actor, , payload] = fields;
    const now = Date.now();
    if (method === 'GetState') return [version(), workerEpoch, '', now];
    if (method === 'GetCapabilities') return ['1', [...methods, 'WorkerEpochV1'], limit];
    if (!id || id.length > 256 || target !== workerId) throw Error('Неверный адрес');
    const saved = db.prepare('SELECT digest,result FROM control_receipts WHERE id=?').get(id);
    if (method === 'GetCommandResult') {
      if (!saved) return [null, null, null, null, 0];
      return [3, id, saved.result, JSON.parse(saved.result).stateVersion, 1];
    }
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          method,
          target,
          executor,
          expected,
          actor,
          task || '',
          attempt || '',
          payload?.toString('base64') || '',
        ]),
      )
      .digest('hex');
    const reject = (error) => [id, 1, id, null, version(), error];
    if (worker.config?.ordinaryTaskService?.observeOnly) return reject('observe_only');
    if (
      worker.config?.ordinaryTaskService?.engineering &&
      method === 'ResumeExecutor' &&
      worker.engineeringMigration?.canResume() !== true
    )
      return reject('migration_held');
    // Проверяем до выдачи сохранённого APPLIED. Для истории есть GetCommandResult.
    if (strict && !payload?.length) return reject('missing_epoch');
    if (payload?.length) {
      try {
        const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
        if (!body || typeof body !== 'object' || Array.isArray(body)) return reject('invalid_payload');
        if (strict && !Object.hasOwn(body, 'expectedWorkerEpoch')) return reject('missing_epoch');
        if (Object.hasOwn(body, 'expectedWorkerEpoch') && body.expectedWorkerEpoch !== workerEpoch)
          return reject('stale_epoch');
      } catch {
        return reject('invalid_payload');
      }
    }
    if (saved)
      return saved.digest === digest
        ? [id, 3, id, saved.result, JSON.parse(saved.result).stateVersion]
        : reject('command_conflict');
    if (
      !methods.slice(3).includes(method) ||
      !actor ||
      task ||
      attempt ||
      worker.stopping ||
      (executor && !worker.executorEnabled(executor))
    )
      return reject('invalid_target');
    if (!issued || !expires || issued > now + 5000 || issued >= expires || expires <= now || expires - issued > 60000)
      return reject('expired');
    db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      const current = db.prepare('SELECT epoch,version FROM control_state WHERE id=1').get();
      if (current.epoch !== workerEpoch || expected !== current.version) {
        db.exec('ROLLBACK');
        return reject(current.epoch !== workerEpoch ? 'stale_epoch' : 'stale_version');
      }
      const desired = method === 'PauseExecutor';
      if (executor) worker.setExecutorPaused(executor, desired);
      else store.pause(desired);
      const manualPaused = store.paused();
      const paused = executor ? worker.executorPaused(executor) : manualPaused || Boolean(worker.model.waiting);
      result = JSON.stringify({ paused, manualPaused, workerEpoch, stateVersion: version(), executorId: executor });
      db.prepare('DELETE FROM control_receipts WHERE created<?').run(now - 86400000);
      db.prepare('INSERT INTO control_receipts VALUES(?,?,?,?)').run(id, digest, result, now);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    void worker.publishSnapshot().catch(() => {});
    return [id, 3, id, result, version()];
  }
  // Только локальный сокет. Право снять нашу паузу переживает перезапуск, но
  // не повторную запись паузы оператором (даже того же значения).
  function updatePause(action, id) {
    if (
      !strict ||
      worker.config?.ordinaryTaskService?.observeOnly ||
      (worker.config?.ordinaryTaskService?.engineering &&
        action === 'restore' &&
        worker.engineeringMigration?.canResume() !== true) ||
      worker.stopping ||
      !['acquire', 'restore'].includes(action) ||
      typeof id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(id)
    )
      throw Error('Нет допуска к паузе обновления');
    db.exec('BEGIN IMMEDIATE');
    let outcome;
    try {
      const current = db.prepare('SELECT epoch,version FROM control_state WHERE id=1').get();
      if (current.epoch !== workerEpoch) throw Error('Эпоха изменилась');
      if (action === 'acquire') {
        if (store.paused()) outcome = 'preserved';
        else {
          store.pause(true);
          db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('update-pause',?)").run(id + ':' + version());
          outcome = 'owned';
        }
      } else {
        const owner = db.prepare("SELECT value FROM settings WHERE key='update-pause'").get();
        if (!store.paused() || owner?.value !== id + ':' + current.version)
          throw Error('Не подтверждена пауза обновления');
        store.pause(false);
        db.exec("DELETE FROM settings WHERE key='update-pause'");
        outcome = 'restored';
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (outcome !== 'preserved') void worker.publishSnapshot().catch(() => {});
    return outcome;
  }
  return { invoke, workerEpoch, version, updatePause };
}

export function controlServer(control, { key, cert, ca }) {
  const server = createSecureServer({ key, cert, ca, requestCert: true, rejectUnauthorized: true });
  const sessions = new Set();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
    session.setTimeout(15000, () => session.destroy());
  });
  server.stop = () => {
    server.close();
    for (const session of sessions) session.destroy();
  };
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const method = methods.find((name) => headers[':path'] === '/worker_control.WorkerControl/' + name);
    let size = 0;
    const chunks = [];
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit + 5) chunks.push(chunk);
      else stream.close();
    });
    stream.on('end', () => {
      if (stream.destroyed || stream.closed || stream.aborted) return;
      let status = '0',
        data;
      if (!method || headers[':method'] !== 'POST' || !headers['content-type']?.startsWith('application/grpc'))
        status = '12';
      else
        try {
          data = frame(control.invoke(method, parseRequest(Buffer.concat(chunks))));
        } catch {
          status = '3';
        }
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': status }));
      stream.end(data);
    });
  });
  return server;
}
