#!/usr/bin/env node
import * as fs from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { randomUUID, randomBytes, sign, createPrivateKey } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  loadDispatchEnrollment,
  openSupervisedBroker,
  verifyBrokerEnvelope,
  brokerSigningBytes,
  dispatchScopeHash,
} from './supervised-broker.mjs';
const fail = () => {
  throw Error('Канал supervisor удержан');
};
const decode = (b) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
function endpoint(initial, required = true) {
  const current = loadDispatchEnrollment(initial.enrollment.admission.id);
  if (!isDeepStrictEqual(current, initial)) fail();
  const { root, enrollment: e } = current;
  const dir = join(root, 'supervisor');
  const d = fs.lstatSync(dir);
  if (!d.isDirectory() || d.uid !== 0 || d.gid !== e.supervisorControlGid || (d.mode & 0o7777) !== 0o750) fail();
  if (!required) return null;
  const st = fs.lstatSync(join(dir, 'broker.sock'));
  if (
    !st.isSocket() ||
    st.uid !== 0 ||
    st.gid !== e.supervisorControlGid ||
    st.nlink !== 1 ||
    (st.mode & 0o7777) !== 0o660
  )
    fail();
  return st;
}
export async function brokerCommand(id, op, mode = null) {
  const initial = loadDispatchEnrollment(id),
    e = initial.enrollment;
  if (process.getuid() !== e.controllerUid) fail();
  const controller = join(initial.root, 'controller');
  const st = fs.lstatSync(controller);
  if (!st.isDirectory() || st.uid !== e.controllerUid || (st.mode & 0o7777) !== 0o700) fail();
  const fd = fs.openSync(
    join(controller, 'supervisor-key.pem'),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  let privateKey;
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.uid !== e.controllerUid || s.nlink !== 1 || (s.mode & 0o7777) !== 0o600 || s.size > 4096)
      fail();
    privateKey = createPrivateKey(fs.readFileSync(fd));
    if (privateKey.asymmetricKeyType !== 'ed25519') fail();
  } finally {
    fs.closeSync(fd);
  }
  const envelope = {
    protocol: 'ocw-supervisor/v1',
    id,
    scopeHash: dispatchScopeHash(e),
    boot: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    nonce: randomUUID(),
    op,
    mode,
    expiresAt: Date.now() + 15000,
  };
  envelope.signature = sign(null, brokerSigningBytes(id, envelope), privateKey).toString('base64');
  verifyBrokerEnvelope(e, id, envelope);
  const before = endpoint(initial);
  const response = await new Promise((resolve, reject) => {
    const client = net.createConnection({ path: join(initial.root, 'supervisor/broker.sock') });
    let chunks = [],
      size = 0,
      settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      client.destroy();
      if (error) reject(Error('Канал supervisor удержан'));
      else resolve(value);
    };
    const timer = setTimeout(() => finish(true), 15000);
    client.once('close', () => {
      clearTimeout(timer);
      if (!settled) finish(true);
    });
    client.on('error', () => finish(true));
    client.on('connect', () => client.write(JSON.stringify(envelope) + '\n'));
    client.on('data', (chunk) => {
      size += chunk.length;
      if (size > 16384) return finish(true);
      chunks.push(chunk);
    });
    client.on('end', () => {
      try {
        finish(false, decode(Buffer.concat(chunks)));
      } catch {
        finish(true);
      }
    });
  });
  const after = endpoint(initial);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    !response ||
    Object.keys(response).sort().join() !== 'boot,id,nonce,protocol,result,scopeHash' ||
    response.protocol !== envelope.protocol ||
    response.id !== id ||
    response.nonce !== envelope.nonce ||
    response.scopeHash !== envelope.scopeHash ||
    response.boot !== envelope.boot
  )
    fail();
  return { ...response.result, admissionId: id, binding: structuredClone(e.request) };
}
export async function serveBroker(id) {
  if (process.getuid() !== 0) fail();
  const initial = loadDispatchEnrollment(id);
  endpoint(initial, false);
  const e = initial.enrollment;
  const path = join(initial.root, 'supervisor/broker.sock');
  if (fs.lstatSync(path, { throwIfNoEntry: false })) fail();
  const broker = openSupervisedBroker(id);
  const clients = new Set();
  const server = net.createServer((client) => {
    clients.add(client);
    client.once('close', () => clients.delete(client));
    const timer = setTimeout(() => client.destroy(), 15000);
    client.once('close', () => clearTimeout(timer));
    let chunks = [],
      size = 0,
      answered = false;
    const reject = () => {
      if (answered) return;
      answered = true;
      client.end('{"error":"held"}\n', () => client.destroy());
    };
    client.on('error', () => client.destroy());
    client.on('data', (chunk) => {
      if (answered) return;
      size += chunk.length;
      if (size > 2048) return reject();
      chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (!bytes.includes(10)) return;
      try {
        const request = decode(bytes);
        verifyBrokerEnvelope(e, id, request);
        endpoint(initial);
        const result = broker.handle(request);
        endpoint(initial);
        const payload =
          JSON.stringify({
            protocol: request.protocol,
            id,
            scopeHash: request.scopeHash,
            boot: request.boot,
            nonce: request.nonce,
            result,
          }) + '\n';
        if (Buffer.byteLength(payload) > 16384) fail();
        answered = true;
        client.end(payload);
      } catch {
        reject();
      }
    });
    client.on('end', () => {
      if (!answered) reject();
    });
  });
  server.maxConnections = 4;
  const stage = join(initial.root, 'supervisor/.b-' + randomBytes(8).toString('hex') + '.sock');
  if (Buffer.byteLength(stage) >= 108) fail();
  let own;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: stage, backlog: 4 }, resolve);
    });
    fs.chownSync(stage, 0, e.supervisorControlGid);
    fs.chmodSync(stage, 0o660);
    endpoint(initial, false);
    const staged = fs.lstatSync(stage);
    if (!staged.isSocket() || staged.nlink !== 1) fail();
    fs.linkSync(stage, path);
    fs.unlinkSync(stage);
    own = endpoint(initial);
    if (own.ino !== staged.ino || own.dev !== staged.dev) fail();
  } catch (error) {
    server.close();
    broker.close();
    throw error;
  }
  server.once('close', () => {
    const current = fs.lstatSync(path, { throwIfNoEntry: false });
    if (current?.dev === own.dev && current?.ino === own.ino) fs.unlinkSync(path);
    broker.close();
  });
  return {
    close() {
      for (const client of clients) client.destroy();
      server.close();
    },
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [op, id, mode, ...extra] = process.argv.slice(2);
    if (extra.length) fail();
    if (op === 'serve') {
      if (mode !== undefined) fail();
      const broker = await serveBroker(id);
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => broker.close());
    } else console.log(JSON.stringify(await brokerCommand(id, op, mode ?? null)));
  } catch {
    console.error('Канал supervisor удержан');
    process.exitCode = 1;
  }
}
