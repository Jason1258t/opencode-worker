import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';

// Узкий транспорт тестовой службы. Путь задаёт обвязка, сторона runner видит только loopback.
export async function connectAdmission(socketPath) {
  const sockets = new Set();
  const server = createServer((local) => {
    const remote = createConnection(socketPath);
    for (const s of [local, remote]) {
      sockets.add(s);
      s.on('error', () => s.destroy());
      s.on('close', () => {
        sockets.delete(s);
        local.destroy();
        remote.destroy();
      });
    }
    local.pipe(remote).pipe(local);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close() {
      server.close();
      for (const s of sockets) s.destroy();
    },
  };
}
