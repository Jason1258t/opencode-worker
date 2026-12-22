#!/usr/bin/env node
import * as fs from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { SupervisedProcessWitness, loadSupervisedEnrollment } from './supervised-process-witness.mjs';
import { validateSupervisedLaunch } from './supervised-evidence.mjs';
const protocol = 'ocw-live-witness/v1';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join();
const decode = (bytes) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const fail = () => {
  throw Error('Live witness held');
};
export function validateLiveWitnessRequest(value, id) {
  if (
    !exact(value, ['protocol', 'id', 'nonce', 'op']) ||
    value.protocol !== protocol ||
    value.id !== id ||
    typeof value.nonce !== 'string' ||
    !uuid.test(value.nonce) ||
    value.op !== 'live-launch'
  )
    fail();
  return value;
}
function custody(initial, role, socketRequired = true) {
  const current = loadSupervisedEnrollment(initial.enrollment.admission.id, role);
  if (!isDeepStrictEqual(current, initial)) fail();
  const { root, enrollment: e } = current;
  const dir = join(root, 'witness');
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== e.witnessUid || st.gid !== e.witnessReadGid || (st.mode & 0o7777) !== 0o750)
    fail();
  if (!socketRequired) return null;
  const socket = fs.lstatSync(join(dir, 'live.sock'));
  if (
    !socket.isSocket() ||
    socket.uid !== e.witnessUid ||
    socket.gid !== e.witnessReadGid ||
    (socket.mode & 0o7777) !== 0o660 ||
    socket.nlink !== 1
  )
    fail();
  return socket;
}
export function createSupervisedLiveReader(id) {
  const initial = loadSupervisedEnrollment(id, 'controller');
  const path = join(initial.root, 'witness/live.sock');
  return async function readTrustedLaunch() {
    const before = custody(initial, 'controller');
    if (fs.lstatSync(join(initial.root, 'cancelled'), { throwIfNoEntry: false })) fail();
    const nonce = randomUUID();
    const response = await new Promise((resolve, reject) => {
      const client = net.createConnection({ path });
      const chunks = [];
      let size = 0;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        client.destroy();
        if (error) reject(Error('Live witness held'));
        else resolve(value);
      };
      const deadline = setTimeout(() => finish(true), 15000);
      client.once('close', () => clearTimeout(deadline));
      client.setTimeout(15000, () => finish(true));
      client.on('error', () => finish(true));
      client.on('connect', () => client.write(JSON.stringify({ protocol, id, nonce, op: 'live-launch' }) + '\n'));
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
      client.on('close', () => {
        if (!settled) finish(true);
      });
    });
    const after = custody(initial, 'controller');
    if (fs.lstatSync(join(initial.root, 'cancelled'), { throwIfNoEntry: false })) fail();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      !exact(response, ['protocol', 'id', 'nonce', 'frame']) ||
      response.protocol !== protocol ||
      response.id !== id ||
      response.nonce !== nonce
    )
      fail();
    return validateSupervisedLaunch(initial.enrollment, response.frame);
  };
}
export async function serveSupervisedLiveWitness(id) {
  const witness = new SupervisedProcessWitness(id);
  const initial = loadSupervisedEnrollment(id, 'witness');
  custody(initial, 'witness', false);
  const path = join(initial.root, 'witness/live.sock');
  // Занятый или старый сокет требует явного восстановления владельцем.
  if (fs.lstatSync(path, { throwIfNoEntry: false })) fail();
  const nonces = new Set();
  const connections = new Set();
  const server = net.createServer((client) => {
    connections.add(client);
    client.once('close', () => connections.delete(client));
    const deadline = setTimeout(() => client.destroy(), 15000);
    client.once('close', () => clearTimeout(deadline));
    const chunks = [];
    let size = 0;
    let answered = false;
    const reject = () => {
      if (answered) return;
      answered = true;
      client.end('{"error":"held"}\n', () => client.destroy());
    };
    client.setTimeout(15000, reject);
    client.on('error', () => client.destroy());
    client.on('data', (chunk) => {
      if (answered) return;
      size += chunk.length;
      if (size > 512) return reject();
      chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (!bytes.includes(10)) return;
      try {
        const request = validateLiveWitnessRequest(decode(bytes), id);
        if (nonces.has(request.nonce) || nonces.size >= 4096) fail();
        nonces.add(request.nonce);
        custody(initial, 'witness');
        if (fs.lstatSync(join(initial.root, 'cancelled'), { throwIfNoEntry: false })) fail();
        const frame = witness.start();
        custody(initial, 'witness');
        if (fs.lstatSync(join(initial.root, 'cancelled'), { throwIfNoEntry: false })) fail();
        const payload = JSON.stringify({ protocol, id, nonce: request.nonce, frame }) + '\n';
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
  // libuv знает только временное имя: закрытие сервера не удаляет опубликованный путь.
  const stage = join(initial.root, 'witness/.l-' + randomBytes(8).toString('hex') + '.sock');
  if (Buffer.byteLength(stage) >= 108) fail();
  let own;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: stage, backlog: 4 }, resolve);
    });
    fs.chownSync(stage, initial.enrollment.witnessUid, initial.enrollment.witnessReadGid);
    fs.chmodSync(stage, 0o660);
    custody(initial, 'witness', false);
    const staged = fs.lstatSync(stage);
    if (
      !staged.isSocket() ||
      staged.nlink !== 1 ||
      staged.uid !== initial.enrollment.witnessUid ||
      staged.gid !== initial.enrollment.witnessReadGid ||
      (staged.mode & 0o7777) !== 0o660
    )
      fail();
    // link публикует без замены занятого имени; rename поверх существующего пути запрещён.
    fs.linkSync(stage, path);
    fs.unlinkSync(stage);
    own = custody(initial, 'witness');
    if (own.dev !== staged.dev || own.ino !== staged.ino) fail();
  } catch (error) {
    server.close();
    if (own) {
      const current = fs.lstatSync(path, { throwIfNoEntry: false });
      if (current?.dev === own.dev && current?.ino === own.ino) fs.unlinkSync(path);
    }
    throw error;
  }
  const cleanup = () => {
    const current = fs.lstatSync(path, { throwIfNoEntry: false });
    if (current?.dev === own.dev && current?.ino === own.ino) fs.unlinkSync(path);
  };
  server.on('close', cleanup);
  return {
    close() {
      for (const client of connections) client.destroy();
      server.close();
    },
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [operation, id, ...extra] = process.argv.slice(2);
    if (extra.length || !['serve', 'read'].includes(operation)) fail();
    if (operation === 'read') console.log(JSON.stringify(await createSupervisedLiveReader(id)()));
    else {
      const service = await serveSupervisedLiveWitness(id);
      for (const signal of ['SIGINT', 'SIGTERM'])
        process.once(signal, () => {
          try {
            service.close();
          } catch {
            console.error('Завершение удержано: сокет изменён');
          }
        });
    }
  } catch {
    console.error('Живое свидетельство удержано');
    process.exitCode = 1;
  }
}
