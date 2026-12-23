#!/usr/bin/env node
import * as fs from 'node:fs';
import { join } from 'node:path';
import { createPublicKey, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadDispatchEnrollment } from './supervised-broker.mjs';
import { reservationSnapshot } from './supervised-reservation-observer.mjs';
import { ENGINEERING_PROFILE, validEngineeringLaunchAuthorization } from './src/common/index.mjs';
import { taskAuthorityKeys } from './supervised-task-authority-config.mjs';
import {
  decode,
  readOwned,
  directory,
  publish,
  queryAuthority,
  validateAuthorityClientConfig,
} from './supervised-authority-transport.mjs';
export { validateAuthorityClientConfig } from './supervised-authority-transport.mjs';
const fail = () => {
  throw Error('Подготовка dispatch permit удержана');
};
const hash = (b) => createHash('sha256').update(b).digest('hex');
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join();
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
  const receipt = validateVerifiedConsumeReceipt(await queryAuthority(e, config.token, ca), e);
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
  const permitPath = join(supervisor, 'dispatch-permit.json');
  const existing = fs.lstatSync(permitPath, { throwIfNoEntry: false })
    ? decode(readOwned(permitPath, 0o444, 16384))
    : null;
  const issuedAt = Date.now();
  const launchAuthorization =
    e.request.profileId === ENGINEERING_PROFILE
      ? (existing?.launchAuthorization ?? {
          issuedAt,
          validUntil: Math.min(e.admission.expiresAt, issuedAt + 120000),
          receiptSha256: receipt.canonicalReceiptSha256,
        })
      : undefined;
  if (
    launchAuthorization &&
    (!validEngineeringLaunchAuthorization(launchAuthorization, e.admission.expiresAt) ||
      launchAuthorization.receiptSha256 !== receipt.canonicalReceiptSha256)
  )
    fail();
  const permit = {
    schema: 1,
    scopeHash: before.scopeHash,
    boot: before.boot,
    managerInvocation: null,
    receiptSha256: receipt.canonicalReceiptSha256,
    source: 'taskservice-authority',
    purpose: 'consume',
    ...(launchAuthorization && { launchAuthorization }),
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
