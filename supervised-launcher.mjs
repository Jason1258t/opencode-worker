import { ENGINEERING_PROFILE, readEngineeringRoute } from './src/common/index.mjs';
import { createServer, createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { writeOnce } from './supervised-broker.mjs';
import { registrationContext, readRegistrationFile } from './supervised-registration.mjs';
import { publishProtectedSocket } from './protected-socket-publication.mjs';
import { createTaskServiceLauncher } from './task-service-reconciliation.mjs';

const deny = () => {
  throw Error('Канал допуска удержан');
};
export function checkLaunchRoles(roles, { scopeHash, e, spec }) {
  const { admissionUid, operatorUid, effectUid, controlGid } = roles;
  const users = [admissionUid, operatorUid, effectUid, e.runnerUid, e.controllerUid, e.witnessUid, spec.gateUid];
  const groups = [controlGid, e.supervisorControlGid, e.witnessReadGid, spec.documents.runnerGid];
  if (
    !isDeepStrictEqual(roles, { scopeHash, admissionUid, operatorUid, effectUid, controlGid }) ||
    ![...users, ...groups].every((x) => Number.isSafeInteger(x) && x > 0) ||
    new Set(users).size !== users.length ||
    new Set(groups).size !== groups.length
  )
    deny();
  return roles;
}
function channel(id, client) {
  const context = registrationContext(id);
  const { root, e, scopeHash, documentsHash } = context;
  const { data: raw } = readRegistrationFile(join(root, 'launch-roles.json'), 0, 2048);
  const { admissionUid: uid, controlGid: gid } = checkLaunchRoles(raw, context);
  if (process.getuid() !== (client ? e.controllerUid : uid) || !e.taskServiceOrigin) deny();
  const dir = join(root, 'admission');
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || st.gid !== gid || (st.mode & 0o7777) !== 0o750) deny();
  const path = join(dir, 'launch.sock');
  const fixed = { path, uid, gid, dir, scopeHash, documentsHash, e, roles: raw };
  if (!client) return fixed;
  const socket = lstatSync(path);
  if (
    !socket.isSocket() ||
    socket.uid !== uid ||
    socket.gid !== gid ||
    socket.nlink !== 1 ||
    (socket.mode & 0o7777) !== 0o660
  )
    deny();
  return { ...fixed, dev: socket.dev, ino: socket.ino };
}
function wire(socket) {
  socket.on('error', () => socket.destroy());
  // Bound the one GET retry plus single start/readback without prematurely
  // tearing down the protected socket. No mutation is retried.
  socket.setTimeout(45000, () => socket.destroy());
  let total = 0;
  socket.on('data', (bytes) => {
    if ((total += bytes.length) > 8192) socket.destroy();
  });
  const lines = createInterface({ input: socket });
  lines.on('error', () => socket.destroy());
  socket.on('close', () => lines.close());
  const reader = lines[Symbol.asyncIterator]();
  return {
    send: (x) => socket.write(JSON.stringify(x) + '\n'),
    read: async () => JSON.parse((await reader.next()).value),
  };
}
// Два сообщения от контроллера. Ни одно не задаёт адрес, карточку или параметры запуска.
export async function exchangeLaunch(socket, context, launch, claim, validate) {
  const { send, read } = wire(socket);
  const { scopeHash, documentsHash, e } = context;
  const msg = await read();
  const key = { scopeHash, documentsHash, nonce: msg.nonce };
  if (
    !isDeepStrictEqual(msg, { ...key, op: 'start' }) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(key.nonce)
  )
    deny();
  validate();
  claim(key);
  validate();
  const result = await launch(e.ref, e.devId, e.request, async (receipt) => {
    validate();
    send({ ...key, receipt });
    const ack = await read();
    validate();
    return isDeepStrictEqual(ack, { ...key, op: 'consume', receipt });
  });
  if (result.state !== 'started') deny();
  validate();
  send({ ...key, result });
  socket.end();
}
export async function requestLaunch(socket, context, save, validate) {
  const { send, read } = wire(socket);
  const key = { scopeHash: context.scopeHash, documentsHash: context.documentsHash, nonce: randomUUID() };
  try {
    validate();
    send({ ...key, op: 'start' });
    const first = await read();
    validate();
    if (!isDeepStrictEqual(first, { ...key, receipt: first.receipt }) || (await save(first.receipt)) !== true) deny();
    validate();
    send({ ...key, op: 'consume', receipt: first.receipt });
    const last = await read();
    validate();
    if (!isDeepStrictEqual(last, { ...key, result: { state: 'started', receipt: first.receipt } })) deny();
    return last.result;
  } finally {
    socket.destroy();
  }
}
export function isolatedLauncher(id) {
  const initial = channel(id, true);
  const validate = () => {
    if (!isDeepStrictEqual(initial, channel(id, true))) deny();
  };
  return (save) => {
    validate();
    return requestLaunch(createConnection(initial.path), initial, save, validate);
  };
}
export async function serveLauncher(id, token) {
  const initial = channel(id, false);
  const { dir, e, path, uid, gid } = initial;
  const r = e.request;
  // Until the independent production checker adapter is provisioned, even
  // direct access to the admission socket cannot start an engineering lane.
  const ensureDelivery = () => {
    if (r.profileId === ENGINEERING_PROFILE) {
      const ctx = registrationContext(id);
      readEngineeringRoute({
        root: ctx.root,
        scopeHash: ctx.scopeHash,
        e: ctx.e,
        roles: { ...initial.roles, gateUid: ctx.spec.gateUid, runnerGid: ctx.spec.documents.runnerGid },
        pins: readRegistrationFile(join(ctx.root, 'execution-pins.json'), 0, 65536).data,
      });
    }
  };
  ensureDelivery();
  const validateDirectory = () => {
    if (!isDeepStrictEqual(initial, channel(id, false))) deny();
    ensureDelivery();
  };
  const launch = createTaskServiceLauncher({
    url: e.taskServiceOrigin,
    project: r.project,
    token,
    executorId: r.executorId,
    profileId: r.profileId,
    admissionNote: r.note,
    ...(r.profileId === ENGINEERING_PROFILE && { engineeringRequest: r }),
  });
  const server = createServer((socket) => {
    void exchangeLaunch(
      socket,
      initial,
      launch,
      (key) => writeOnce(dir, 'start-intent.json', key, 0o600),
      validateDirectory,
    ).catch((error) => {
      const phase = ['preflight-read', 'start-write-or-readback', 'consume-write-or-readback'].includes(
        error?.launchPhase,
      )
        ? error.launchPhase
        : 'protected-exchange';
      const status =
        Number.isSafeInteger(error?.statusCode) && error.statusCode >= 100 && error.statusCode <= 599
          ? error.statusCode
          : null;
      const transport = ['timeout', 'network', 'unknown', 'http-or-response'].includes(error?.transportClass)
        ? error.transportClass
        : null;
      console.error(JSON.stringify({ state: 'launcher-held', id, phase, status, transport }));
      socket.destroy();
    });
  });
  server.maxConnections = 1;
  await publishProtectedSocket(server, path, { uid, gid, validateDirectory });
  return server;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3 || !process.env.CREDENTIALS_DIRECTORY) deny();
    const token = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'admission-token'), 'utf8').trim();
    if (!/^ocw_[A-Za-z0-9_-]{43}$/.test(token)) deny();
    await serveLauncher(process.argv[2], token);
  } catch {
    console.error('Не удалось открыть канал допуска');
    process.exitCode = 78;
  }
}
