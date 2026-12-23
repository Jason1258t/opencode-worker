import { join } from 'node:path';
import { lstatSync } from 'node:fs';
import { createServer, createConnection } from 'node:net';
import { publishProtectedSocket } from './protected-socket-publication.mjs';
import { readRegistrationFile, registrationContext } from './supervised-registration.mjs';
const deny = () => {
  throw Error('Не подтверждена готовность канала модели');
};
function endpoint(id) {
  const { spec, scopeHash, root, e } = registrationContext(id);
  const dir = join(root, 'gate-status');
  const st = lstatSync(dir);
  const { data: role } = readRegistrationFile(join(root, 'launch-roles.json'), 0, 2048);
  if (
    !st.gid ||
    [
      role.controlGid,
      e.supervisorControlGid,
      e.witnessReadGid,
      spec.documents.runnerGid,
      lstatSync(join(root, 'pair')).gid,
    ].includes(st.gid)
  )
    deny();
  if (!st.isDirectory() || st.uid !== spec.gateUid || (st.mode & 0o7777) !== 0o750) deny();
  return { path: join(dir, 'ready.sock'), uid: st.uid, gid: st.gid, scopeHash };
}
export async function publishReady(id, validate) {
  const { path, uid, gid, scopeHash } = endpoint(id);
  const check = () => {
    if (endpoint(id).scopeHash !== scopeHash) deny();
    validate();
  };
  const server = createServer((client) => {
    client.on('error', () => client.destroy());
    try {
      check();
      client.end(scopeHash);
    } catch {
      client.destroy();
    }
  });
  server.maxConnections = 4;
  await publishProtectedSocket(server, path, { uid, gid, validateDirectory: check });
  return server;
}
export async function gateReady(id) {
  const { path, uid, gid, scopeHash } = endpoint(id);
  const socket = () => {
    const st = lstatSync(path);
    if (!st.isSocket() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o660 || st.uid !== uid || st.gid !== gid) deny();
    return st;
  };
  const before = socket();
  const client = createConnection(path);
  client.setTimeout(1500, () => client.destroy(Error()));
  let result = '';
  for await (const part of client) {
    result += part;
    if (result.length > 64) deny();
  }
  const after = socket();
  if (
    before.ino !== after.ino ||
    before.dev !== after.dev ||
    result !== scopeHash ||
    endpoint(id).scopeHash !== scopeHash
  )
    deny();
  return true;
}
