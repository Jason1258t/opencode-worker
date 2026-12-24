import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants, openSync, fstatSync, readFileSync, closeSync, lstatSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { validateEngineeringScope, engineeringSourcePath } from './engineering-scope.mjs';
import { readRootMigrationFile } from './engineering-migration.mjs';
const deny = () => {
  throw Error('Не подтверждён инженерный delivery checker');
};
const exact = (v, k) => v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), [...k].sort());
const hash = (v) => createHash('sha256').update(v).digest('hex');
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uid = (v) => Number.isSafeInteger(v) && v > 0;
export const ENGINEERING_ADAPTER = '/opt/opencode-worker/src/app/engineering-delivery.mjs';
// Alternate transport is always pinned by protected root policy; the two
// historical pins remain a compatibility default when no registry exists.
export const GITHUB_ENGINEERING_HOST_LINE =
  'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n';
export const GITHUB_ENGINEERING_HOST_SHA256 = hash(GITHUB_ENGINEERING_HOST_LINE);
const deployment = Object.freeze({
  'Jason1258t/tfc-scripts': [173084881, 'oKIl+FypBDxFsO/xJWZ8gVw6J97Ls5CXSeswqdqxetw'],
  'Jason1258t/tfc-server': [173084875, 'o94VICt1qnWXtrRX6CSNL91e/pBH5ZNZiUOXXPB26SU'],
});
const gitRegistryPath = '/etc/ocw/engineering-git-registry.json';
function checkGitAccess(access) {
  return (
    exact(access, ['mode', 'repository', 'deployKeyId', 'keyFingerprint', 'knownHostsSha256']) &&
    access.mode === 'ssh-deploy-public-read-v1' &&
    typeof access.repository === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(access.repository) &&
    !access.repository.includes('..') &&
    !access.repository.endsWith('.git') &&
    uid(access.deployKeyId) &&
    typeof access.keyFingerprint === 'string' &&
    /^[A-Za-z0-9+/]{43}$/.test(access.keyFingerprint) &&
    Buffer.from(access.keyFingerprint + '=', 'base64')
      .toString('base64')
      .replace(/=+$/, '') === access.keyFingerprint &&
    access.knownHostsSha256 === GITHUB_ENGINEERING_HOST_SHA256
  );
}
export function validateEngineeringGitRegistry(value) {
  if (
    !exact(value, ['schema', 'revision', 'entries']) ||
    value.schema !== 1 ||
    !uid(value.revision) ||
    !Array.isArray(value.entries) ||
    !value.entries.length ||
    value.entries.length > 128 ||
    !value.entries.every(checkGitAccess)
  )
    deny();
  for (const field of ['repository', 'deployKeyId', 'keyFingerprint'])
    if (
      new Set(value.entries.map((e) => (field === 'repository' ? e[field].toLowerCase() : e[field]))).size !==
      value.entries.length
    )
      deny();
  return structuredClone(value);
}
// Pure selector used only after independently loading protected root policy.
export function matchEngineeringGitAccess(access, repository, registry) {
  if (!checkGitAccess(access) || repository !== access.repository) deny();
  if (registry !== undefined) {
    const pin = validateEngineeringGitRegistry(registry).entries.find((e) => e.repository === repository);
    if (!same(pin, access)) deny();
  } else if (
    deployment[repository]?.[0] !== access.deployKeyId ||
    deployment[repository]?.[1] !== access.keyFingerprint
  )
    deny();
  return access;
}
export function validateEngineeringGitAccess(access, repository) {
  if (access === undefined) return null;
  const st = lstatSync(gitRegistryPath, { throwIfNoEntry: false });
  if (!st) return matchEngineeringGitAccess(access, repository);
  if ((st.mode & 0o7777) !== 0o444) deny();
  const registry = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(readRootMigrationFile(gitRegistryPath, 65536)),
  );
  return matchEngineeringGitAccess(access, repository, registry);
}
export function validateEngineeringManifest({ manifest, scopeHash, e, roles, pins }) {
  const s = validateEngineeringScope(e.request, e.devId);
  if (
    !exact(manifest, [
      'schema',
      'scopeHash',
      'engineeringScope',
      'requiredChecks',
      'adapterSha256',
      'semanticUid',
      'semanticPublicKey',
      'semanticGid',
      'checks',
      'testGid',
      'workerRevision',
      ...(Object.hasOwn(manifest ?? {}, 'gitAccess') ? ['gitAccess'] : []),
    ]) ||
    manifest.schema !== 1 ||
    manifest.scopeHash !== scopeHash ||
    !same(manifest.engineeringScope, s) ||
    !hex(manifest.adapterSha256) ||
    !Array.isArray(manifest.requiredChecks) ||
    manifest.requiredChecks.length < 1 ||
    manifest.requiredChecks.length > 16 ||
    !manifest.requiredChecks.every(
      (v, i) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,60}$/.test(v) && (!i || manifest.requiredChecks[i - 1] < v),
    ) ||
    manifest.requiredChecks.every((v) => ['syntax', 'node-syntax-only', 'syntax-only'].includes(v)) ||
    !uid(manifest.semanticUid) ||
    !uid(manifest.semanticGid) ||
    !uid(manifest.testGid) ||
    manifest.testGid === manifest.semanticGid ||
    !/^[a-f0-9]{40}$/.test(manifest.workerRevision ?? '') ||
    [e.supervisorControlGid, e.witnessReadGid, roles.controlGid, roles.runnerGid].includes(manifest.semanticGid) ||
    !Array.isArray(manifest.checks) ||
    !same(
      manifest.checks.map((x) => x?.id),
      manifest.requiredChecks,
    ) ||
    !manifest.checks.every(
      (c) =>
        exact(c, ['id', 'tests', 'minTests', 'expectedNames']) &&
        Array.isArray(c.tests) &&
        c.tests.length >= 1 &&
        c.tests.length <= 8 &&
        c.tests.every((f, i) => engineeringSourcePath(f) && (!i || c.tests[i - 1] < f)) &&
        uid(c.minTests) &&
        c.minTests <= 1000 &&
        Array.isArray(c.expectedNames) &&
        c.expectedNames.length === c.minTests &&
        c.expectedNames.every(
          (v, i) =>
            typeof v === 'string' &&
            v.length >= 1 &&
            v.length <= 120 &&
            !/[\r\n\0]/.test(v) &&
            (!i || c.expectedNames[i - 1] < v),
        ),
    ) ||
    [
      e.controllerUid,
      e.runnerUid,
      e.witnessUid,
      roles.admissionUid,
      roles.operatorUid,
      roles.effectUid,
      roles.gateUid,
    ].includes(manifest.semanticUid) ||
    !same(pins.pairScope[18], s)
  )
    deny();
  validateEngineeringGitAccess(manifest.gitAccess, s.repository);
  const semanticKey = createPublicKey({
    type: 'spki',
    format: 'der',
    key: Buffer.from(manifest.semanticPublicKey, 'base64'),
  });
  if (
    semanticKey.asymmetricKeyType !== 'ed25519' ||
    semanticKey.export({ type: 'spki', format: 'der' }).toString('base64') !== manifest.semanticPublicKey ||
    pins.pairScope.slice(14, 18).includes(manifest.semanticPublicKey)
  )
    deny();
  return manifest;
}
export function verifyEngineeringRouteManifest({
  manifest,
  ready,
  manifestSha256,
  scopeHash,
  e,
  roles,
  pins,
  now = Date.now(),
  fresh = true,
}) {
  validateEngineeringManifest({ manifest, scopeHash, e, roles, pins });
  if (!exact(ready, ['record', 'signature'])) deny();
  const r = ready.record;
  if (
    !exact(r, ['schema', 'protocol', 'scopeHash', 'manifestSha256', 'issuedAt', 'validUntil', 'checks']) ||
    r.schema !== 1 ||
    r.protocol !== 'ocw-engineering-route-ready-v1' ||
    r.scopeHash !== scopeHash ||
    r.manifestSha256 !== manifestSha256 ||
    !hex(manifestSha256) ||
    !uid(r.issuedAt) ||
    !uid(r.validUntil) ||
    r.validUntil <= r.issuedAt ||
    r.validUntil - r.issuedAt > 60000 ||
    r.validUntil > e.admission.expiresAt ||
    r.issuedAt > now ||
    (fresh && r.validUntil <= now) ||
    !same(r.checks, ['reader', 'semantic', 'writer'])
  )
    deny();
  const key = createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(pins.pairScope[16], 'base64') });
  const signature = Buffer.from(ready.signature, 'base64');
  if (
    signature.length !== 64 ||
    signature.toString('base64') !== ready.signature ||
    !verify(null, Buffer.from(JSON.stringify(r)), key, signature)
  )
    deny();
  return manifest;
}
function rootFile(path, max, mode) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (
      !s.isFile() ||
      s.uid !== 0 ||
      s.nlink !== 1 ||
      s.size < 1 ||
      s.size > max ||
      (mode !== undefined ? (s.mode & 0o7777) !== mode : (s.mode & 0o7022) !== 0)
    )
      deny();
    const bytes = readFileSync(fd);
    if (bytes.length !== s.size) deny();
    return bytes;
  } finally {
    closeSync(fd);
  }
}
// A manifest alone is insufficient: the statically named real production
// adapter must exist, be protected and match its hash, and the independent
// effect authority must attest writer/reader/semantic readiness.
function protectedEngineeringRelease() {
  const program = realpathSync(ENGINEERING_ADAPTER);
  for (let dir = dirname(program); ; dir = dirname(dir)) {
    const s = lstatSync(dir);
    if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022) deny();
    if (dir === '/') break;
  }
  const workerRevision = rootFile('/opt/opencode-worker/REVISION', 128).toString('utf8').trim();
  if (!/^[a-f0-9]{40}$/.test(workerRevision)) deny();
  return { adapterSha256: hash(rootFile(program, 1024 * 1024)), workerRevision };
}
function recordedEngineeringManifest(root) {
  const bytes = rootFile(join(root, 'engineering-route.json'), 16384, 0o444);
  const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  return { manifest, manifestSha256: hash(bytes) };
}
export function readEngineeringManifest({ root, scopeHash, e, roles, pins }) {
  const { manifest, manifestSha256 } = recordedEngineeringManifest(root);
  const release = protectedEngineeringRelease();
  if (release.adapterSha256 !== manifest.adapterSha256 || release.workerRevision !== manifest.workerRevision) deny();
  validateEngineeringManifest({ manifest, scopeHash, e, roles, pins });
  return { manifest, manifestSha256 };
}
export function engineeringRecoveryPin({ scopeHash, manifestSha256, release, recovery, rootCollector = false }) {
  if (
    !hex(scopeHash) ||
    !hex(manifestSha256) ||
    !hex(release?.adapterSha256) ||
    !/^[a-f0-9]{40}$/.test(release?.workerRevision ?? '') ||
    !exact(release, ['adapterSha256', 'workerRevision'])
  )
    deny();
  const expected = { schema: 1, scopeHash, historicalManifestSha256: manifestSha256, ...release };
  if (recovery === undefined ? !rootCollector : !same(recovery, expected)) deny();
  return expected;
}
// This is NOT admission readiness. Only the root never-dispatched recovery
// collector may pin a NEW installed program against an existing immutable,
// independently signed historical route. The reader subsequently verifies
// that exact recovery program, without repinning or reissuing launch grants.
export function readEngineeringRecoveryManifest({ root, scopeHash, e, roles, pins, recovery }) {
  const { manifest, manifestSha256 } = recordedEngineeringManifest(root);
  const ready = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(rootFile(join(root, 'engineering-ready.json'), 8192, 0o444)),
  );
  verifyEngineeringRouteManifest({ manifest, ready, manifestSha256, scopeHash, e, roles, pins, fresh: false });
  const expected = engineeringRecoveryPin({
    scopeHash,
    manifestSha256,
    release: protectedEngineeringRelease(),
    recovery,
    rootCollector: process.getuid() === 0,
  });
  return { manifest, manifestSha256, recovery: expected };
}
export function readEngineeringRoute({ root, scopeHash, e, roles, pins, fresh = true }) {
  const { manifest, manifestSha256 } = readEngineeringManifest({ root, scopeHash, e, roles, pins });
  const ready = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(rootFile(join(root, 'engineering-ready.json'), 8192, 0o444)),
  );
  return verifyEngineeringRouteManifest({
    manifest,
    ready,
    manifestSha256,
    scopeHash,
    e,
    roles,
    pins,
    fresh,
  });
}
