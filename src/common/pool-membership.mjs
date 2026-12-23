import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import {
  canonicalEngineeringJson,
  ENGINEERING_PROFILE,
  validEngineeringFiles,
  validSybilRoute,
} from './engineering-scope.mjs';

const deny = () => {
  throw Error('Protected pool membership held');
};
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), [...keys].sort());
const id = (v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v);
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const unique = (v) => new Set(v).size === v.length;
const canonical = (v) => canonicalEngineeringJson(v);
export const poolSha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const dynamicPoolValue = (envelope) => canonical(envelope);

export function validatePoolRecord(record) {
  if (
    !exact(record, ['schema', 'version', 'previousSha256', 'issuedAt', 'slots', 'retired']) ||
    record.schema !== 2 ||
    !pos(record.version) ||
    !hex(record.previousSha256) ||
    !pos(record.issuedAt) ||
    !Array.isArray(record.slots) ||
    record.slots.length > 2 ||
    !record.slots.every(
      (s) =>
        exact(s, ['id', 'executorId', 'scopeHash', 'profileSha256']) &&
        id(s.id) &&
        ['main', 'freellmapi'].includes(s.executorId) &&
        hex(s.scopeHash) &&
        hex(s.profileSha256),
    ) ||
    !unique(record.slots.map((s) => s.id)) ||
    !unique(record.slots.map((s) => s.executorId)) ||
    !record.slots.every((s, i) => i === 0 || record.slots[i - 1].executorId < s.executorId) ||
    !Array.isArray(record.retired) ||
    record.retired.length > 2 ||
    !record.retired.every(
      (s) =>
        exact(s, ['id', 'scopeHash', 'closureSha256']) &&
        id(s.id) &&
        hex(s.scopeHash) &&
        hex(s.closureSha256) &&
        !record.slots.some((n) => n.id === s.id),
    ) ||
    !unique(record.retired.map((s) => s.id)) ||
    !record.retired.every((s, i) => i === 0 || record.retired[i - 1].id < s.id)
  )
    deny();
  return record;
}

export function signPoolMembership(record, privateKey) {
  validatePoolRecord(record);
  if (privateKey.asymmetricKeyType !== 'ed25519' || privateKey.type !== 'private') deny();
  return {
    record: structuredClone(record),
    signature: sign(null, Buffer.from(canonical(record)), privateKey).toString('base64'),
  };
}

export function verifyPoolMembership(envelope, publicKey, now = Date.now()) {
  if (!exact(envelope, ['record', 'signature']) || typeof envelope.signature !== 'string') deny();
  const key = publicKey.type === 'public' ? publicKey : createPublicKey(publicKey);
  const record = validatePoolRecord(envelope.record),
    signature = Buffer.from(envelope.signature, 'base64');
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    signature.length !== 64 ||
    signature.toString('base64') !== envelope.signature ||
    record.issuedAt > now ||
    !verify(null, Buffer.from(canonical(record)), key, signature)
  )
    deny();
  return structuredClone(envelope);
}

export function parsePoolMarker(value) {
  if (value === undefined) return { version: 0, ids: [], issuedAt: 0, slots: [] };
  const data = JSON.parse(value);
  if (Array.isArray(data)) {
    if (data.length !== 2 || !data.every(id) || !unique(data) || JSON.stringify(data) !== value) deny();
    return { version: 0, ids: data, issuedAt: 0, slots: [] };
  }
  if (dynamicPoolValue(data) !== value) deny();
  const r = validatePoolRecord(data.record);
  return { version: r.version, ids: r.slots.map((s) => s.id), issuedAt: r.issuedAt, slots: r.slots };
}

/** Validate exact adjacent membership transition. Never infer retirement from missing IDs. */
export function verifyPoolTransition({ previous, next, retiredEver = [], readRetirement, scopeOf, localRunning = [] }) {
  const prior = parsePoolMarker(previous),
    r = validatePoolRecord(next.record);
  if (
    r.version !== prior.version + 1 ||
    r.previousSha256 !== poolSha256(previous ?? '') ||
    r.issuedAt < prior.issuedAt ||
    !Array.isArray(retiredEver) ||
    !Array.isArray(localRunning)
  )
    deny();
  const ids = r.slots.map((s) => s.id),
    removed = prior.ids.filter((i) => !ids.includes(i));
  if (
    !same(
      [...removed].sort(),
      r.retired.map((s) => s.id),
    ) ||
    ids.some((i) => retiredEver.includes(i)) ||
    localRunning.some((i) => !ids.includes(i))
  )
    deny();
  for (const slot of r.slots) {
    const old = prior.slots.find((x) => x.id === slot.id);
    if (old && !same(old, slot)) deny();
  }
  for (const retired of r.retired) {
    const old = prior.slots.find((s) => s.id === retired.id);
    if (retired.scopeHash !== (old?.scopeHash ?? scopeOf(retired.id))) deny();
    const proof = readRetirement(retired.id);
    if (
      !proof ||
      proof.sha256 !== retired.closureSha256 ||
      proof.scopeHash !== retired.scopeHash ||
      proof.id !== retired.id
    )
      deny();
  }
  return { prior, removed, added: ids.filter((i) => !prior.ids.includes(i)), value: dynamicPoolValue(next) };
}

/** The local ordinary profile is not the server paired profile digest. Both registration
 * receipts must bind the same exact candidate/paired profile and exact lane. */
export function validateDynamicLaneReceipts({ registration, ready, e, slot }) {
  const keys = [
    'schema',
    'state',
    'admissionId',
    'taskRef',
    'queueId',
    'generation',
    'attempt',
    'executorId',
    'claimIdentity',
    'invocation',
    'profileSha256',
    'candidateSha256',
    'expiresAt',
    'replayed',
  ];
  for (const receipt of [registration, ready]) {
    const r = e.request;
    if (
      !exact(receipt, keys) ||
      receipt.schema !== 1 ||
      receipt.admissionId !== slot.id ||
      receipt.admissionId !== e.admission.id ||
      receipt.taskRef !== e.ref ||
      receipt.queueId !== r.queueId ||
      receipt.generation !== r.generation ||
      receipt.attempt !== r.attempt ||
      receipt.executorId !== r.executorId ||
      receipt.executorId !== slot.executorId ||
      receipt.claimIdentity !== r.claimIdentity ||
      receipt.invocation !== r.invocation ||
      receipt.expiresAt !== e.admission.expiresAt ||
      !hex(receipt.profileSha256) ||
      !hex(receipt.candidateSha256) ||
      typeof receipt.replayed !== 'boolean'
    )
      deny();
  }
  if (
    !['registered', 'ready'].includes(registration.state) ||
    ready.state !== 'ready' ||
    registration.profileSha256 !== ready.profileSha256 ||
    registration.candidateSha256 !== ready.candidateSha256
  )
    deny();
  return ready;
}

export function validateCandidateOrdinaryProfile(profile, input) {
  const expected = {
    profile: ENGINEERING_PROFILE,
    route: null,
    dataPolicy: 'public-source-and-card',
    requiredTools: ['read', 'edit'],
    devId: input.devId,
    generation: input.generation,
    expectedRev: input.expectedRev,
    repository: input.repository,
    sourceCommit: input.sourceCommit,
    files: input.files,
    ...(input.providerRoute && { providerRoute: input.providerRoute }),
  };
  if (
    !same(profile, expected) ||
    !validEngineeringFiles(profile.files) ||
    ![profile.devId, profile.generation, profile.expectedRev].every(pos) ||
    !/^[a-f0-9]{40}$/.test(profile.sourceCommit ?? '') ||
    (input.providerRoute && !validSybilRoute(input.providerRoute, input.executorId))
  )
    deny();
  return profile;
}
export function engineeringOrdinaryScopeDigest(project, p) {
  if (p?.profile !== ENGINEERING_PROFILE) deny();
  return poolSha256(
    JSON.stringify([
      project,
      p.profile,
      p.route,
      p.sourceCommit,
      p.requiredTools,
      p.files,
      p.expectedFile ?? null,
      p.repository,
      p.devId,
      p.generation,
      p.expectedRev,
      ...(p.providerRoute ? [p.providerRoute] : []),
    ]),
  );
}
