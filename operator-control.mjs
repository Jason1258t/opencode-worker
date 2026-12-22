import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

// Отдельный локальный вход под правами владельца stateDir. Никаких команд из TCP API.
// Адрес меняется вместе с эпохой: после аварии не удаляем чужой или старый сокет.
export async function startOperatorControl(stateDir, { control, workerId }) {
  const dir = lstatSync(stateDir);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0)
    throw Error('Для аварийного управления нужен закрытый stateDir владельца службы');
  const path = join(stateDir, 'operator-' + control.workerEpoch + '.sock');
  if (Buffer.byteLength(path) > 103) throw Error('Слишком длинный путь аварийного сокета');
  const server = createServer((req, res) => {
    if (
      req.method === 'POST' &&
      req.headers.origin === undefined &&
      ['/update/acquire', '/update/restore'].includes(req.url)
    ) {
      try {
        const outcome = control.updatePause(req.url.slice('/update/'.length), req.headers['x-ocw-pause-id']);
        return res
          .writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify({ outcome, epoch: control.workerEpoch }));
      } catch {
        return res.writeHead(409).end();
      }
    }
    const action = /^\/(?:executors\/(main|freellmapi)\/)?(pause|resume)$/.exec(req.url);
    if (req.method !== 'POST' || !action || req.headers.origin !== undefined) return res.writeHead(403).end();
    const now = Date.now();
    try {
      const [, status, , result, , error] = control.invoke(action[2] === 'pause' ? 'PauseExecutor' : 'ResumeExecutor', [
        null,
        randomUUID(),
        workerId,
        action[1] ?? '',
        '',
        '',
        control.version(),
        now,
        now + 5000,
        'local-operator',
        '',
        Buffer.from(JSON.stringify({ expectedWorkerEpoch: control.workerEpoch })),
      ]);
      res.writeHead(status === 3 ? 200 : 409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(status === 3 ? result : JSON.stringify({ error }));
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(path);
  await once(server, 'listening');
  return server;
}
