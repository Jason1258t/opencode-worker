#!/usr/bin/env node
import * as fs from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { createPublicKey, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadDispatchEnrollment, writeOnce } from './supervised-broker.mjs';
import { reservationSnapshot } from './supervised-reservation-observer.mjs';
import { taskAuthorityKeys } from './supervised-task-authority-config.mjs';
const fail = () => {
  throw Error('Подготовка dispatch permit удержана');
};
const hash = (b) => createHash('sha256').update(b).digest('hex');
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join();
const decode = (b) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
export function validateAuthorityClientConfig(config) {
  if (
    !exact(config, ['schema', 'token']) ||
    config.schema !== 1 ||
    typeof config.token !== 'string' ||
    config.token.length !== 48 ||
    !/^ocwu_[A-Za-z0-9_-]{43}$/.test(config.token)
  )
    fail();
  return { schema: 1, token: config.token };
}
function readOwned(path, mode, max) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== mode || st.size > max) fail();
    const bytes = Buffer.alloc(max + 1);
    const n = fs.readSync(fd, bytes);
    if (n !== st.size) fail();
    return bytes.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}
export function validateVerifiedConsumeReceipt(value, e) {
  if (taskAuthorityKeys(e).length !== 2) fail();
  if (
    !exact(value, [
      'schema',
      'protocol',
      'kind',
      'taskRef',
      'taskId',
      'verifiedRequest',
      'stateVersion',
      'controllerSpkiDerBase64',
      'controllerSpkiSha256',
      'canonicalProofSha256',
      'canonicalReceiptSha256',
    ]) ||
    value.schema !== 1 ||
    value.protocol !== 'task-authority/v1' ||
    value.kind !== 'consumed' ||
    value.taskRef !== e.ref ||
    !Number.isSafeInteger(value.taskId) ||
    value.taskId < 1 ||
    value.taskId !== e.devId ||
    value.taskId !== e.admission?.devId ||
    !isDeepStrictEqual(value.verifiedRequest, e.request) ||
    value.stateVersion !== e.taskServiceStateVersion ||
    typeof value.controllerSpkiDerBase64 !== 'string' ||
    value.controllerSpkiDerBase64.length > 1024 ||
    ![value.controllerSpkiSha256, value.canonicalProofSha256, value.canonicalReceiptSha256].every(
      (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v),
    )
  )
    fail();
  const der = Buffer.from(value.controllerSpkiDerBase64, 'base64');
  if (der.toString('base64') !== value.controllerSpkiDerBase64) fail();
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  const expected = createPublicKey(e.supervisorControlPublicKey).export({ format: 'der', type: 'spki' });
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !key.export({ format: 'der', type: 'spki' }).equals(der) ||
    !der.equals(expected) ||
    hash(der) !== value.controllerSpkiSha256
  )
    fail();
  return structuredClone(value);
}
function directory(path, mode, gid) {
  const st = fs.lstatSync(path);
  if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o7777) !== mode || (gid !== undefined && st.gid !== gid)) fail();
}
function syncDir(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function publish(dir, name, value, mode) {
  try {
    writeOnce(dir, name, value, mode);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!isDeepStrictEqual(decode(readOwned(join(dir, name), mode, 16384)), value)) fail();
    syncDir(dir);
  }
  if (!isDeepStrictEqual(decode(readOwned(join(dir, name), mode, 16384)), value)) fail();
}
function readReserve(initial) {
  if (
    !isDeepStrictEqual(loadDispatchEnrollment(initial.enrollment.admission.id), initial) ||
    fs.lstatSync(join(initial.root, 'cancelled'), { throwIfNoEntry: false })
  )
    fail();
  const path = '/var/lib/ocw-supervised/supervisor.db';
  const before = fs.lstatSync(path);
  if (!before.isFile() || before.uid !== 0 || before.nlink !== 1 || (before.mode & 0o7777) !== 0o600) fail();
  const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const db = new DatabaseSync(path, { readOnly: true });
  let result;
  try {
    result = reservationSnapshot(db, initial.enrollment, initial.enrollment.admission.id, boot);
  } finally {
    db.close();
  }
  const after = fs.lstatSync(path);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    !after.isFile() ||
    after.uid !== 0 ||
    after.nlink !== 1 ||
    (after.mode & 0o7777) !== 0o600 ||
    fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() !== boot ||
    !isDeepStrictEqual(loadDispatchEnrollment(initial.enrollment.admission.id), initial) ||
    fs.lstatSync(join(initial.root, 'cancelled'), { throwIfNoEntry: false })
  )
    fail();
  return result;
}
function query(e, token, ca) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ schema: 1, request: e.request }));
    if (body.length > 16384) return reject(Error('Запрос authority слишком велик'));
    const url = new URL(
      '/task-authority/v1/tasks/' + encodeURIComponent(e.ref) + '/verified-consume-receipt',
      e.taskServiceOrigin,
    );
    const request = https.request(
      url,
      {
        method: 'POST',
        agent: false,
        rejectUnauthorized: true,
        ...(ca ? { ca } : {}),
        headers: {
          'X-OCW-Task-Authority': 'Bearer ' + token,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
        },
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.destroy();
          return reject(Error('Authority receipt удержана'));
        }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > 16384) {
            response.destroy();
            reject(Error('Authority response слишком велика'));
          } else chunks.push(chunk);
        });
        response.on('error', () => reject(Error('Authority response удержана')));
        response.on('end', () => {
          try {
            resolve(decode(Buffer.concat(chunks)));
          } catch {
            reject(Error('Authority response удержана'));
          }
        });
      },
    );
    const timer = setTimeout(() => request.destroy(Error('Authority deadline')), 5000);
    request.once('close', () => clearTimeout(timer));
    request.on('error', () => reject(Error('Authority transport удержан')));
    request.end(body);
  });
}
export async function prepareDispatchPermit(id) {
  if (process.platform !== 'linux' || process.getuid() !== 0) fail();
  const initial = loadDispatchEnrollment(id),
    e = initial.enrollment;
  if (taskAuthorityKeys(e).length !== 2) fail();
  const authority = join(initial.root, 'authority'),
    supervisor = join(initial.root, 'supervisor');
  directory(authority, 0o700);
  directory(supervisor, 0o750, e.supervisorControlGid);
  const config = validateAuthorityClientConfig(decode(readOwned(join(authority, 'client.json'), 0o600, 8192)));
  const caPath = join(authority, 'ca.pem');
  const ca = fs.lstatSync(caPath, { throwIfNoEntry: false }) ? readOwned(caPath, 0o444, 65536) : undefined;
  const before = readReserve(initial);
  const receipt = validateVerifiedConsumeReceipt(await query(e, config.token, ca), e);
  directory(authority, 0o700);
  publish(
    authority,
    'verified-consume-receipt.json',
    { schema: 1, scopeHash: before.scopeHash, boot: before.boot, receipt },
    0o600,
  );
  const after = readReserve(initial);
  if (!isDeepStrictEqual(before, after)) fail();
  directory(authority, 0o700);
  directory(supervisor, 0o750, e.supervisorControlGid);
  const permit = {
    schema: 1,
    scopeHash: before.scopeHash,
    boot: before.boot,
    managerInvocation: null,
    receiptSha256: receipt.canonicalReceiptSha256,
    source: 'taskservice-authority',
    purpose: 'consume',
  };
  const exists = Boolean(fs.lstatSync(join(supervisor, 'dispatch-permit.json'), { throwIfNoEntry: false }));
  publish(supervisor, 'dispatch-permit.json', permit, 0o444);
  return {
    state: exists ? 'already-prepared' : 'prepared',
    id,
    scopeHash: before.scopeHash,
    receiptSha256: receipt.canonicalReceiptSha256,
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [op, id, ...extra] = process.argv.slice(2);
    if (op !== 'prepare' || extra.length) fail();
    console.log(JSON.stringify(await prepareDispatchPermit(id)));
  } catch {
    console.error('Подготовка dispatch permit удержана');
    process.exitCode = 1;
  }
}
