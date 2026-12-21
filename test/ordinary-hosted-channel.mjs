import { createConnection, createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { accessSync, constants, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

export const hosted = process.env.OCW_UNIT_ROOT;
export function hostedRole(uid) {
  assert.match(hosted, /^\/opt\/ocw-pair\.[a-zA-Z0-9]+$/);
  assert.equal(process.getuid(), uid);
  assert.equal(process.getgid(), uid === 10481 || uid === 10484 ? 10482 : uid);
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
  if (uid === 10482 || uid === 10483)
    assert.throws(() => accessSync(join(hosted, 'operator'), constants.X_OK), { code: 'EACCES' });
  const status = readFileSync('/proc/self/status', 'utf8');
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  process.umask(0o027);
}

// Только между двумя непривилегированными процессами одноразового CI.
export async function hostedChannel(listen, role = 'witness') {
  assert.ok(['operator', 'witness'].includes(role));
  hostedRole(listen ? (role === 'operator' ? 10484 : 10482) : 10481);
  const path = join(hosted, role, 'proof.sock');
  let socket;
  if (listen) {
    const server = createServer();
    process.umask(0o007);
    server.listen(path);
    await once(server, 'listening');
    process.umask(0o027);
    [socket] = await once(server, 'connection');
    server.close();
  } else socket = createConnection(path);
  const channel = new EventEmitter();
  const lines = createInterface({ input: socket });
  lines.on('line', (line) => {
    assert.ok(line.length < 65536);
    channel.emit('message', JSON.parse(line));
  });
  socket.on('close', () => channel.emit('exit', 0));
  channel.send = (data, cb) => socket.write(JSON.stringify(data) + '\n', cb);
  channel.disconnect = () => socket.end();
  return channel;
}
