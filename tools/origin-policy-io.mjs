import { createPrivateKey, createPublicKey } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { publishOrigin as publishSameMount } from './origin-publish.mjs';
import { isDeepStrictEqual as same } from 'node:util';
import {
  readRootMigrationFile,
  rootMigrationDirectory,
  validateMigrationGate,
} from '../src/common/engineering-migration.mjs';
import { originDigest, readOriginPolicyEpochs } from '../src/common/post-audit-origin.mjs';
export const requireOrigin = (ok) => {
  if (!ok) throw Error('origin-policy-held');
};
export function privateOriginFile(path) {
  const b = readRootMigrationFile(path);
  requireOrigin((lstatSync(path).mode & 0o077) === 0);
  return b;
}
function syncdir(path) {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function publishOrigin(path, value, _privateDir, gid = null) {
  return publishSameMount(path, value, gid);
}
export function publishIdempotentOrigin(path, value, privateDir, gid = null) {
  try {
    publishOrigin(path, value, privateDir, gid);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const bytes = gid === null ? privateOriginFile(path) : readRootMigrationFile(path);
  requireOrigin(same(JSON.parse(bytes), value));
}
export function loadOriginSpec(specPath) {
  requireOrigin(process.getuid() === 0);
  const spec = JSON.parse(privateOriginFile(specPath));
  requireOrigin(
    Object.keys(spec).sort().join(',') === 'auditPath,gatePath,gid,observationDir,readerTokenFile,signingKeyFile' &&
      Number.isSafeInteger(spec.gid) &&
      spec.gid > 0,
  );
  rootMigrationDirectory(spec.observationDir);
  requireOrigin((lstatSync(spec.observationDir).mode & 0o077) === 0);
  return spec;
}
export async function withOriginPolicyLock(spec, fn) {
  const lock = join(spec.observationDir, '.policy-lock');
  // root-private and exclusive; never automatically remove a crash-left lock.
  mkdirSync(lock, { mode: 0o700 });
  syncdir(spec.observationDir);
  try {
    return await fn();
  } finally {
    rmdirSync(lock);
    syncdir(spec.observationDir);
  }
}
export function originContext(spec) {
  const bytes = readRootMigrationFile(spec.gatePath),
    gate = JSON.parse(bytes),
    digest = originDigest(bytes);
  validateMigrationGate(gate, { stateDir: gate.stateDir, uid: gate.uid, sourceMarker: gate.sourceMarker });
  const dir = spec.gatePath + '.origins';
  const history = readOriginPolicyEpochs(dir, gate, digest, { readRootMigrationFile, rootMigrationDirectory });
  return { dir, gate, digest, history };
}
export function signerMappingPath(spec, digest) {
  return join(spec.observationDir, 'policy-signer-' + digest + '.json');
}
export function checkOriginSigner(path, parsed) {
  const key = createPrivateKey(privateOriginFile(path));
  requireOrigin(
    key.asymmetricKeyType === 'ed25519' &&
      createPublicKey(key)
        .export({ format: 'der', type: 'spki' })
        .equals(parsed.key.export({ format: 'der', type: 'spki' })),
  );
  return key;
}
export function activeOriginSigner(spec, history, target = history.activeDigest) {
  requireOrigin(history.retained.has(target));
  let path = spec.signingKeyFile;
  if (target !== history.baseDigest) {
    const map = JSON.parse(privateOriginFile(signerMappingPath(spec, target)));
    requireOrigin(
      Object.keys(map).sort().join(',') === 'policySha256,schema,signingKeyFile' &&
        map.schema === 1 &&
        map.policySha256 === target,
    );
    path = map.signingKeyFile;
  }
  return checkOriginSigner(path, history.retained.get(target));
}
