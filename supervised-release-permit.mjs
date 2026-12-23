#!/usr/bin/env node
import * as fs from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadDispatchEnrollment, readSupervisedReleaseObservation } from './supervised-broker.mjs';
import { validateVerifiedConsumeReceipt } from './supervised-dispatch-permit.mjs';
import { taskAuthorityKeys } from './supervised-task-authority-config.mjs';
import {
  decode,
  readOwned,
  directory,
  publish,
  queryAuthority,
  validateAuthorityClientConfig,
} from './supervised-authority-transport.mjs';
const fail = () => {
  throw Error('Подготовка release permit удержана');
};
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function validateVerifiedClosureReceipt(value, e, kind, completionId) {
  const keys = [
    'schema',
    'protocol',
    'kind',
    'taskRef',
    'taskId',
    'verifiedRequest',
    'stateVersion',
    'completionId',
    'controllerSpkiDerBase64',
    'controllerSpkiSha256',
    'closureProofSha256',
    'canonicalClosureReceiptSha256',
  ];
  if (
    !['stopped', 'terminal', 'unused', 'never-admitted'].includes(kind) ||
    typeof completionId !== 'string' ||
    !uuid.test(completionId) ||
    (['unused', 'never-admitted'].includes(kind) && completionId !== e.request.invocation) ||
    (kind === 'never-admitted' && e.request.profileId !== 'bounded-engineering-v1') ||
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== keys.sort().join() ||
    value.kind !== kind ||
    value.completionId !== completionId
  )
    fail();
  const { completionId: _completion, closureProofSha256, canonicalClosureReceiptSha256, ...common } = value;
  validateVerifiedConsumeReceipt(
    {
      ...common,
      kind: 'consumed',
      canonicalProofSha256: closureProofSha256,
      canonicalReceiptSha256: canonicalClosureReceiptSha256,
    },
    e,
  );
  return structuredClone(value);
}
export async function prepareReleasePermit(id, kind, completionId) {
  if (
    process.platform !== 'linux' ||
    process.getuid() !== 0 ||
    !['stopped', 'terminal', 'unused', 'never-admitted'].includes(kind) ||
    typeof completionId !== 'string' ||
    !uuid.test(completionId)
  )
    fail();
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
  const before = readSupervisedReleaseObservation(id);
  if (
    before.purpose === 'unused-revocation'
      ? !['unused', 'stopped', 'never-admitted'].includes(kind)
      : ['unused', 'never-admitted'].includes(kind)
  )
    fail();
  const receipt = validateVerifiedClosureReceipt(
    await queryAuthority(e, config.token, ca, kind, completionId),
    e,
    kind,
    completionId,
  );
  if (!isDeepStrictEqual(loadDispatchEnrollment(id), initial)) fail();
  directory(authority, 0o700);
  publish(
    authority,
    'verified-closure-receipt.json',
    { schema: 1, scopeHash: before.scopeHash, boot: before.boot, receipt },
    0o600,
  );
  if (
    !isDeepStrictEqual(before, readSupervisedReleaseObservation(id)) ||
    !isDeepStrictEqual(loadDispatchEnrollment(id), initial)
  )
    fail();
  directory(authority, 0o700);
  directory(supervisor, 0o750, e.supervisorControlGid);
  const permit = {
    schema: 1,
    scopeHash: before.scopeHash,
    boot: before.boot,
    managerInvocation: before.managerInvocation,
    receiptSha256: receipt.canonicalClosureReceiptSha256,
    source: 'taskservice-authority',
    purpose: before.purpose,
  };
  const exists = Boolean(fs.lstatSync(join(supervisor, 'release-permit.json'), { throwIfNoEntry: false }));
  publish(supervisor, 'release-permit.json', permit, 0o444);
  return {
    state: exists ? 'already-prepared' : 'prepared',
    id,
    scopeHash: before.scopeHash,
    receiptSha256: permit.receiptSha256,
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [op, id, kind, completionId, ...extra] = process.argv.slice(2);
    if (op !== 'prepare' || extra.length) fail();
    console.log(JSON.stringify(await prepareReleasePermit(id, kind, completionId)));
  } catch {
    console.error('Подготовка release permit удержана');
    process.exitCode = 1;
  }
}
