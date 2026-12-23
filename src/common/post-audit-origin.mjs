import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';

export const originDigest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const hash = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), keys.split(',').sort());
const check = (v) => {
  if (!v) throw Error('Post-audit origin held');
};
export const originFilename = (ref) => originDigest(ref) + '.json';
export function validateOriginPolicy(policy, gate, digest) {
  const [url, projects, refPrefix, marker] = JSON.parse(gate.sourceMarker);
  check(
    gate.mode === 'new-origin' &&
      marker === 'engineering-v1' &&
      exact(policy, 'schema,gateSha256,sourceMarker,projects,publicKey,grantMs,trackerSiteUrl') &&
      policy.schema === 1 &&
      policy.gateSha256 === digest &&
      policy.sourceMarker === gate.sourceMarker &&
      Array.isArray(policy.projects) &&
      policy.projects.length > 0 &&
      new Set(policy.projects).size === policy.projects.length &&
      policy.projects.every((p) => projects.includes(p)) &&
      pos(policy.grantMs) &&
      policy.grantMs <= 24 * 60 * 60 * 1000 &&
      typeof policy.trackerSiteUrl === 'string' &&
      new URL(policy.trackerSiteUrl).protocol === 'https:',
  );
  const site = new URL(policy.trackerSiteUrl);
  check(!site.username && !site.password && !site.search && !site.hash);
  const key = createPublicKey(policy.publicKey);
  check(key.asymmetricKeyType === 'ed25519' && new URL(url).protocol === 'https:' && typeof refPrefix === 'string');
  return { policy, key, refPrefix, origin: new URL(url).origin };
}
export function validateOriginProof(proof, gate, parsed) {
  const { policy, refPrefix, origin } = parsed;
  check(
    exact(proof, 'schema,kind,origin,openObservedAt,queuedObservedAt,open,queued') &&
      proof.schema === 1 &&
      proof.kind === 'task-service-direct-new-origin-v1' &&
      proof.origin === origin &&
      pos(proof.openObservedAt) &&
      pos(proof.queuedObservedAt),
  );
  const { open, queued } = proof;
  const id = queued?._externalDevId;
  const clean = (r) =>
    r?.apiVersion === 'task-service/v1' &&
    r.id === refPrefix + id &&
    r._externalDevId === id &&
    r.project === queued.project &&
    policy.projects.includes(r.project) &&
    r.workerMayTake === true &&
    ['claimId', 'claimHolder', 'claimTtl', 'claimExpiresAt', 'doneAt', 'result'].every((k) => r[k] === null);
  check(
    pos(id) &&
      !gate.heldDevIds.includes(id) &&
      !gate.canonical.some((c) => c.devId === id) &&
      !gate.seed.some((s) => s.devId === id) &&
      clean(open) &&
      clean(queued) &&
      open.state === 'open' &&
      open.executor === null &&
      open.rev === 1 &&
      (open.queueGeneration === null || open.queueGeneration === 0) &&
      open.queuedAt === null &&
      pos(open.createdAt) &&
      open.createdAt > gate.createdAt &&
      open.createdAt <= proof.openObservedAt &&
      queued.createdAt === open.createdAt &&
      queued.state === 'queued' &&
      typeof queued.executor === 'string' &&
      queued.executor.length > 0 &&
      queued.queueGeneration === 1 &&
      pos(queued.rev) &&
      queued.rev > 1 &&
      pos(queued.queuedAt) &&
      proof.openObservedAt <= queued.queuedAt &&
      queued.queuedAt <= proof.queuedObservedAt &&
      typeof queued.title === 'string' &&
      queued.title.length > 0 &&
      queued.title.length <= 1000 &&
      typeof queued.body === 'string' &&
      open.title === queued.title &&
      open.body === queued.body &&
      same(open.kind, queued.kind) &&
      same(open.area, queued.area) &&
      !queued.blockedReason,
  );
  return queued;
}
export function validateOriginRecord(record, gate, digest, parsed) {
  check(
    exact(record, 'payload,signature') &&
      typeof record.signature === 'string' &&
      /^[A-Za-z0-9_-]{86}$/.test(record.signature),
  );
  const { payload: p } = record;
  check(
    exact(p, 'schema,kind,gateSha256,policySha256,issuedAt,releaseUntil,proof,seed,task') &&
      p.schema === 1 &&
      p.kind === 'post-audit-origin-v1' &&
      p.gateSha256 === digest &&
      p.policySha256 === originDigest(JSON.stringify(parsed.policy)) &&
      pos(p.issuedAt) &&
      p.releaseUntil === p.issuedAt + parsed.policy.grantMs &&
      verify(null, Buffer.from(JSON.stringify(p)), parsed.key, Buffer.from(record.signature, 'base64url')),
  );
  const q = validateOriginProof(p.proof, gate, parsed),
    proofSha256 = originDigest(JSON.stringify(p.proof));
  const s = p.seed,
    t = p.task;
  check(
    p.issuedAt >= p.proof.queuedObservedAt &&
      p.issuedAt - p.proof.queuedObservedAt <= 60000 &&
      exact(
        s,
        'source,queueId,devId,generation,project,queuedAt,rowSha256,taskSha256,origin,proofSha256,createdAt,rev',
      ) &&
      s.source === 'post-audit' &&
      s.origin === 'post-audit-new-origin' &&
      uuid(s.queueId) &&
      s.devId === q._externalDevId &&
      s.project === q.project &&
      s.generation === 1 &&
      s.rev === q.rev &&
      s.createdAt === q.createdAt &&
      s.queuedAt === q.queuedAt &&
      s.proofSha256 === proofSha256 &&
      !gate.seed.some((x) => x.queueId === s.queueId) &&
      exact(
        t,
        'id,project,devId,text,status,createdAt,attempts,queueGeneration,trackerKind,trackerArea,migrationOrigin',
      ) &&
      t.id === s.queueId &&
      t.devId === s.devId &&
      t.project === s.project &&
      t.createdAt === s.createdAt &&
      t.status === 'pending' &&
      Array.isArray(t.attempts) &&
      t.attempts.length === 0 &&
      t.queueGeneration === 1 &&
      t.text ===
        `Dev-задача #${q._externalDevId} «${q.title}» — dev_get id=${q._externalDevId} — ${parsed.policy.trackerSiteUrl}?task=${q._externalDevId}` &&
      t.text.length <= 4096 &&
      same(t.trackerKind, q.kind ?? null) &&
      same(t.trackerArea, q.area ?? null) &&
      same(t.migrationOrigin, { kind: 'post-audit-new-origin', proofSha256 }) &&
      hash(s.taskSha256) &&
      hash(s.rowSha256) &&
      s.taskSha256 === originDigest(JSON.stringify(t)) &&
      s.rowSha256 ===
        originDigest(JSON.stringify([t.id, t.project, t.devId, t.status, t.createdAt, JSON.stringify(t), s.queuedAt])),
  );
  return p;
}
// Root-private staging directory is the only non-record entry exempted.
// The controller need not traverse it; a final record still requires nlink=1.
export function validateOriginPublishStaging(path) {
  const st = lstatSync(path);
  check(st.isDirectory() && st.uid === 0 && (st.mode & 0o7777) === 0o700);
  return path;
}
export function readPostAuditOrigins(dir, gate, digest, { readRootMigrationFile, rootMigrationDirectory }) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  rootMigrationDirectory(dir);
  const parsed = validateOriginPolicy(JSON.parse(readRootMigrationFile(join(dir, 'policy.json'), 65536)), gate, digest);
  const files = readdirSync(dir).filter((n) => {
    if (n === '.publish') {
      validateOriginPublishStaging(join(dir, n));
      return false;
    }
    return n !== 'policy.json';
  });
  check(files.length < 10000 && files.every((n) => /^[a-f0-9]{64}\.json$/.test(n)));
  const records = files.map((name) => {
    const p = validateOriginRecord(
      JSON.parse(readRootMigrationFile(join(dir, name), 1024 * 1024)),
      gate,
      digest,
      parsed,
    );
    check(name === originFilename(p.proof.queued.id));
    return p;
  });
  check(
    new Set(records.map((r) => r.seed.devId)).size === records.length &&
      new Set(records.map((r) => r.seed.queueId)).size === records.length,
  );
  return records;
}
export const originMatches = (row, p) => {
  const q = p.proof.queued,
    s = p.seed;
  return (
    row.id === s.devId &&
    row.project === s.project &&
    row.status === 'queued' &&
    row.workerMayTake === true &&
    row.queueGeneration === 1 &&
    row.rev === s.rev &&
    row.createdAt === s.createdAt &&
    row.queuedAt === s.queuedAt &&
    ['claimId', 'claimHolder', 'claimTtl', 'claimExpiresAt', 'doneAt', 'result'].every((k) => row[k] === null) &&
    row.executor === q.executor &&
    row.title === q.title &&
    row.body === q.body &&
    same(row.kind, q.kind) &&
    same(row.area, q.area) &&
    !row.blockedReason
  );
};
