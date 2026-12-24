import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { validateOriginBudget } from './origin-budget.mjs';
import { preRegistrationRepinMatches, validateRegisteredOriginRetirement } from './registered-origin-retirement.mjs';

export const originDigest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const hash = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), keys.split(',').sort());
const check = (v) => {
  if (!v) throw Error('Post-audit origin held');
};
export const originFilename = (ref, generation = 1) =>
  originDigest(generation === 1 ? ref : JSON.stringify(['successor', ref, generation])) + '.json';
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
// One explicit, root-signed authorization for an existing *unstarted* open
// task. This never changes the historical cut or authorizes another old card.
export const existingOriginKind = 'task-service-direct-existing-origin-v1';
export function validateExistingOpenAuthorization(record, gate, parsed, open, observedAt) {
  check(
    exact(record, 'payload,signature') &&
      typeof record.signature === 'string' &&
      /^[A-Za-z0-9_-]{86}$/.test(record.signature),
  );
  const a = record.payload;
  check(
    exact(
      a,
      'schema,kind,gateSha256,policySha256,devId,ref,project,createdAt,rev,openSha256,profileId,checklistSha256,authorizedAt,expiresAt',
    ) &&
      a.schema === 1 &&
      a.kind === 'existing-open-authorization-v1' &&
      a.gateSha256 === parsed.policy.gateSha256 &&
      a.policySha256 === originDigest(JSON.stringify(parsed.policy)) &&
      pos(a.devId) &&
      a.ref === parsed.refPrefix + a.devId &&
      parsed.policy.projects.includes(a.project) &&
      pos(a.createdAt) &&
      a.createdAt <= gate.createdAt &&
      pos(a.rev) &&
      pos(a.authorizedAt) &&
      a.authorizedAt === observedAt &&
      a.expiresAt === a.authorizedAt + 30 * 60 * 1000 &&
      !gate.heldDevIds.includes(a.devId) &&
      !gate.canonical.some((c) => c.devId === a.devId) &&
      !gate.seed.some((s) => s.devId === a.devId) &&
      typeof a.profileId === 'string' &&
      /^[a-z][a-z0-9-]{0,62}$/.test(a.profileId) &&
      verify(null, Buffer.from(JSON.stringify(a)), parsed.key, Buffer.from(record.signature, 'base64url')),
  );
  check(
    open?.apiVersion === 'task-service/v1' &&
      open.id === a.ref &&
      open._externalDevId === a.devId &&
      open.project === a.project &&
      open.createdAt === a.createdAt &&
      open.rev === a.rev &&
      open.state === 'open' &&
      open.executor === null &&
      open.workerMayTake === true &&
      (open.queueGeneration === 0 || open.queueGeneration === null) &&
      open.queuedAt === null &&
      ['claimId', 'claimHolder', 'claimTtl', 'claimExpiresAt', 'doneAt', 'result'].every((k) => open[k] === null) &&
      !open.blockedReason &&
      a.openSha256 === originDigest(JSON.stringify(open)) &&
      typeof open.body === 'string' &&
      same(
        open.body.split(/\r?\n/).filter((line) => line.startsWith('OCW profile:')),
        ['OCW profile: ' + a.profileId],
      ) &&
      Array.isArray(open.checklist) &&
      open.checklist.length === 1 &&
      open.checklist[0]?.done === false &&
      typeof open.checklist[0]?.text === 'string' &&
      open.checklist[0].text.trim().length > 0 &&
      a.checklistSha256 === originDigest(JSON.stringify(open.checklist)),
  );
  return a;
}
export function validateOriginProof(proof, gate, parsed) {
  const { policy, refPrefix, origin } = parsed;
  const existing = proof?.kind === existingOriginKind;
  check(
    exact(
      proof,
      'schema,kind,origin,openObservedAt,queuedObservedAt,open,queued' + (existing ? ',authorization' : ''),
    ) &&
      proof.schema === 1 &&
      (existing || proof.kind === 'task-service-direct-new-origin-v1') &&
      proof.origin === origin &&
      pos(proof.openObservedAt) &&
      pos(proof.queuedObservedAt),
  );
  const { open, queued } = proof;
  const authorization = existing
    ? validateExistingOpenAuthorization(proof.authorization, gate, parsed, open, proof.openObservedAt)
    : null;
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
      (existing ? open.rev === authorization.rev : open.rev === 1) &&
      (open.queueGeneration === null || open.queueGeneration === 0) &&
      open.queuedAt === null &&
      pos(open.createdAt) &&
      (existing ? open.createdAt === authorization.createdAt : open.createdAt > gate.createdAt) &&
      open.createdAt <= proof.openObservedAt &&
      queued.createdAt === open.createdAt &&
      queued.state === 'queued' &&
      typeof queued.executor === 'string' &&
      queued.executor.length > 0 &&
      queued.queueGeneration === 1 &&
      pos(queued.rev) &&
      (existing ? queued.rev === open.rev + 1 : queued.rev > 1) &&
      pos(queued.queuedAt) &&
      proof.openObservedAt <= queued.queuedAt &&
      queued.queuedAt <= proof.queuedObservedAt &&
      (!existing || (proof.queuedObservedAt <= authorization.expiresAt && same(open.checklist, queued.checklist))) &&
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
// A successor can extend only a previously signed, independently released identity.
// Canonical stopped-return preserves the previous queue timestamp even though
// the claim and executor are removed. Only the exact signed old queue time is
// permissible; a new generation still requires a freshly witnessed enqueue.
export function successorOpenQueuedAt(old, kind, queuedAt) {
  return queuedAt === null || (kind === 'stopped' && pos(old?.queuedAt) && queuedAt === old.queuedAt);
}
export function validateSuccessorProof(proof, gate, parsed, priorSeeds, priorRecords = []) {
  check(
    parsed.allowSuccessors === true &&
      exact(proof, 'schema,kind,origin,openObservedAt,queuedObservedAt,open,queued,predecessor') &&
      proof.schema === 1 &&
      proof.kind === 'task-service-direct-successor-v1' &&
      proof.origin === parsed.origin &&
      pos(proof.openObservedAt) &&
      pos(proof.queuedObservedAt),
  );
  const { open, queued, predecessor: p } = proof,
    id = queued?._externalDevId;
  check(
    (exact(
      p,
      'seedSha256,retirement,receipt,physical' +
        (p.budget ? ',budget' : '') +
        (p.dispatchedStop ? ',dispatchedStop' : ''),
    ) ||
      exact(p, 'seedSha256,registrationOnly' + (p.budget ? ',budget' : ''))) &&
      hash(p.seedSha256),
  );
  const old = priorSeeds.find((x) => originDigest(JSON.stringify(x)) === p.seedSha256);
  check(
    old &&
      ['new-origin', 'post-audit-new-origin', 'post-audit-successor'].includes(old.origin) &&
      old.devId === id &&
      !gate.heldDevIds.includes(id),
  );
  let minimumOpenRev = old.rev + 1;
  if (p.registrationOnly) {
    const registered = validateRegisteredOriginRetirement(p.registrationOnly, old, parsed.refPrefix);
    check(registered.verifiedAt <= proof.openObservedAt);
    if (registered.kind === 'pre-registration-cancelled-v1') {
      check(preRegistrationRepinMatches(registered, open, queued));
      minimumOpenRev = old.rev + 2;
    }
    validateOriginBudget(p.budget, old, priorRecords, null);
  } else {
    const r = p.retirement,
      c = p.receipt,
      v = p.physical;
    check(
      exact(
        r,
        'schema,id,scopeHash,queueId,claimIdentity,invocation,generation,attempt,devId,executorId,kind,completionId,canonicalClosureSha256,rootReleaseSha256,physical,verifiedAt',
      ) &&
        r.schema === 1 &&
        /^[a-f0-9]{32}$/.test(r.id) &&
        hash(r.scopeHash) &&
        r.queueId === old.queueId &&
        r.devId === id &&
        r.generation === old.generation &&
        r.attempt === 1 &&
        ['never-admitted', 'stopped'].includes(r.kind) &&
        uuid(r.claimIdentity) &&
        uuid(r.invocation) &&
        uuid(r.completionId) &&
        (r.kind !== 'never-admitted' || r.completionId === r.invocation) &&
        r.physical === 'released' &&
        pos(r.verifiedAt) &&
        r.verifiedAt <= proof.openObservedAt &&
        hash(r.rootReleaseSha256) &&
        hash(r.canonicalClosureSha256) &&
        c?.schema === 1 &&
        c.protocol === 'task-authority/v1' &&
        c.kind === r.kind &&
        c.taskRef === parsed.refPrefix + id &&
        c.taskId === id &&
        pos(c.stateVersion) &&
        hash(c.controllerSpkiSha256) &&
        hash(c.closureProofSha256) &&
        c.completionId === r.completionId &&
        c.canonicalClosureReceiptSha256 === r.canonicalClosureSha256 &&
        c.verifiedRequest?.queueId === old.queueId &&
        c.verifiedRequest?.generation === old.generation &&
        c.verifiedRequest?.attempt === 1 &&
        c.verifiedRequest?.project === old.project &&
        c.verifiedRequest?.expectedRev === old.rev &&
        c.verifiedRequest?.profileId === 'bounded-engineering-v1' &&
        c.verifiedRequest?.claimIdentity === r.claimIdentity &&
        c.verifiedRequest?.invocation === r.invocation &&
        c.verifiedRequest?.executorId === r.executorId &&
        exact(v, 'schema,id,scopeHash,released,boot,managerInvocation,pid,journalSequence,currentBoot') &&
        v.schema === 1 &&
        v.id === r.id &&
        v.scopeHash === r.scopeHash &&
        v.released === true &&
        ((v.managerInvocation === null && v.pid === null && !p.dispatchedStop) ||
          (r.kind === 'stopped' &&
            typeof v.managerInvocation === 'string' &&
            /^[a-f0-9]{32}$/.test(v.managerInvocation) &&
            typeof v.pid === 'string' &&
            /^[1-9][0-9]*$/.test(v.pid) &&
            exact(p.dispatchedStop, 'schema,kind,scopeHash,stopArtifactSha256,recoverySha256,failureEvidenceSha256') &&
            p.dispatchedStop.schema === 1 &&
            ['dispatched-failure-no-result', 'dispatched-no-effect'].includes(p.dispatchedStop.kind) &&
            p.dispatchedStop.scopeHash === r.scopeHash &&
            hash(p.dispatchedStop.stopArtifactSha256) &&
            hash(p.dispatchedStop.recoverySha256) &&
            (p.dispatchedStop.kind === 'dispatched-failure-no-result'
              ? hash(p.dispatchedStop.failureEvidenceSha256)
              : p.dispatchedStop.failureEvidenceSha256 === null))) &&
        pos(v.journalSequence) &&
        typeof v.boot === 'string' &&
        typeof v.currentBoot === 'string',
    );
    validateOriginBudget(p.budget, old, priorRecords, v);
    minimumOpenRev = old.rev + (r.kind === 'stopped' ? 2 : 1);
  }
  const clean = (q) =>
    q?.apiVersion === 'task-service/v1' &&
    q.id === parsed.refPrefix + id &&
    q._externalDevId === id &&
    q.project === old.project &&
    parsed.policy.projects.includes(q.project) &&
    q.createdAt === old.createdAt &&
    ['claimId', 'claimHolder', 'claimTtl', 'claimExpiresAt', 'doneAt', 'result'].every((k) => q[k] === null);
  check(
    clean(open) &&
      clean(queued) &&
      open.state === 'open' &&
      open.executor === null &&
      open.queueGeneration === old.generation &&
      successorOpenQueuedAt(old, p.retirement?.kind, open.queuedAt) &&
      pos(open.rev) &&
      open.rev >= minimumOpenRev &&
      queued.state === 'queued' &&
      queued.workerMayTake === true &&
      typeof queued.executor === 'string' &&
      queued.executor.length > 0 &&
      queued.queueGeneration === old.generation + 1 &&
      queued.rev === open.rev + 1 &&
      pos(queued.queuedAt) &&
      queued.queuedAt >= proof.openObservedAt &&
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
export function validateOriginRecord(record, gate, digest, parsed, priorSeeds = gate.seed, priorRecords = []) {
  check(
    exact(record, 'payload,signature') &&
      typeof record.signature === 'string' &&
      /^[A-Za-z0-9_-]{86}$/.test(record.signature),
  );
  const { payload: p } = record;
  check(
    exact(p, 'schema,kind,gateSha256,policySha256,issuedAt,releaseUntil,proof,seed,task') &&
      p.schema === 1 &&
      ['post-audit-origin-v1', 'post-audit-successor-v1'].includes(p.kind) &&
      p.gateSha256 === digest &&
      p.policySha256 === originDigest(JSON.stringify(parsed.policy)) &&
      pos(p.issuedAt) &&
      p.releaseUntil === p.issuedAt + parsed.policy.grantMs &&
      verify(null, Buffer.from(JSON.stringify(p)), parsed.key, Buffer.from(record.signature, 'base64url')),
  );
  const successor = p.kind === 'post-audit-successor-v1';
  const q = successor
      ? validateSuccessorProof(p.proof, gate, parsed, priorSeeds, priorRecords)
      : validateOriginProof(p.proof, gate, parsed),
    proofSha256 = originDigest(JSON.stringify(p.proof));
  const s = p.seed,
    t = p.task;
  check(
    p.issuedAt >= p.proof.queuedObservedAt &&
      p.issuedAt - p.proof.queuedObservedAt <= 60000 &&
      (p.proof.kind !== existingOriginKind || p.issuedAt <= p.proof.authorization.payload.expiresAt) &&
      exact(
        s,
        'source,queueId,devId,generation,project,queuedAt,rowSha256,taskSha256,origin,proofSha256,createdAt,rev',
      ) &&
      s.source === 'post-audit' &&
      s.origin === (successor ? 'post-audit-successor' : 'post-audit-new-origin') &&
      uuid(s.queueId) &&
      s.devId === q._externalDevId &&
      s.project === q.project &&
      s.generation === q.queueGeneration &&
      s.rev === q.rev &&
      s.createdAt === q.createdAt &&
      s.queuedAt === q.queuedAt &&
      s.proofSha256 === proofSha256 &&
      !priorSeeds.some((x) => x.queueId === s.queueId || (x.devId === s.devId && x.generation >= s.generation)) &&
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
      t.queueGeneration === s.generation &&
      t.text ===
        `Dev-задача #${q._externalDevId} «${q.title}» — dev_get id=${q._externalDevId} — ${parsed.policy.trackerSiteUrl}?task=${q._externalDevId}` &&
      t.text.length <= 4096 &&
      same(t.trackerKind, q.kind ?? null) &&
      same(t.trackerArea, q.area ?? null) &&
      same(t.migrationOrigin, { kind: s.origin, proofSha256 }) &&
      hash(s.taskSha256) &&
      hash(s.rowSha256) &&
      s.taskSha256 === originDigest(JSON.stringify(t)) &&
      s.rowSha256 ===
        originDigest(JSON.stringify([t.id, t.project, t.devId, t.status, t.createdAt, JSON.stringify(t), s.queuedAt])),
  );
  return p;
}
// Separate opt-in keeps all previously signed fresh-origin policy digests immutable.
export function validateSuccessorPolicy(value, parsed, digest) {
  check(
    exact(value, 'schema,gateSha256,policySha256,enabled') &&
      value.schema === 1 &&
      value.enabled === true &&
      value.gateSha256 === digest &&
      value.policySha256 === originDigest(JSON.stringify(parsed.policy)),
  );
  return { ...parsed, allowSuccessors: true };
}
export const policyEpochFilename = (digest) => {
  check(hash(digest));
  return 'policy-' + digest + '.json';
};
export const policyActivationFilename = (revision) => {
  check(pos(revision) && revision <= 99999999);
  return 'activation-' + String(revision).padStart(8, '0') + '.json';
};
export const successorEpochFilename = (digest, baseDigest) =>
  digest === baseDigest ? 'successor-policy.json' : 'successor-policy-' + digest + '.json';

export function validateOriginPolicyEpochs(
  { basePolicy, epochs = [], activations = [], successorOptIns = [] },
  gate,
  digest,
) {
  const first = validateOriginPolicy(basePolicy, gate, digest);
  const baseDigest = originDigest(JSON.stringify(basePolicy));
  const retained = new Map([[baseDigest, first]]);
  for (const entry of epochs) {
    check(
      exact(entry, 'digest,policy') &&
        hash(entry.digest) &&
        !retained.has(entry.digest) &&
        originDigest(JSON.stringify(entry.policy)) === entry.digest,
    );
    const parsed = validateOriginPolicy(entry.policy, gate, digest);
    check(parsed.policy.trackerSiteUrl === basePolicy.trackerSiteUrl);
    retained.set(entry.digest, parsed);
  }
  for (const entry of successorOptIns) {
    check(exact(entry, 'digest,value') && retained.has(entry.digest) && !retained.get(entry.digest).allowSuccessors);
    retained.set(entry.digest, validateSuccessorPolicy(entry.value, retained.get(entry.digest), digest));
  }
  let activeDigest = baseDigest,
    revision = 0,
    lastAt = gate.createdAt;
  let activationSha256 = originDigest(
    JSON.stringify({ schema: 1, kind: 'initial', gateSha256: digest, policySha256: baseDigest }),
  );
  const activated = new Map([[baseDigest, gate.createdAt]]);
  const projectApprovedAt = new Map(basePolicy.projects.map((p) => [p, gate.createdAt]));
  const intervals = [{ digest: baseDigest, from: gate.createdAt, to: null }];
  for (const event of activations) {
    check(
      exact(
        event,
        'schema,kind,gateSha256,revision,previousActivationSha256,previousPolicySha256,policySha256,activatedAt',
      ) &&
        event.schema === 1 &&
        event.gateSha256 === digest &&
        event.revision === revision + 1 &&
        event.previousActivationSha256 === activationSha256 &&
        event.previousPolicySha256 === activeDigest &&
        event.policySha256 !== activeDigest &&
        retained.has(event.policySha256) &&
        pos(event.activatedAt) &&
        event.activatedAt >= lastAt,
    );
    const target = retained.get(event.policySha256).policy,
      current = retained.get(activeDigest).policy;
    if (event.kind === 'expand') {
      check(!activated.has(event.policySha256) && current.projects.every((p) => target.projects.includes(p)));
      activated.set(event.policySha256, event.activatedAt);
      for (const p of target.projects) if (!projectApprovedAt.has(p)) projectApprovedAt.set(p, event.activatedAt);
    } else if (event.kind === 'rollback') {
      check(activated.has(event.policySha256));
    } else check(false);
    intervals.at(-1).to = event.activatedAt;
    intervals.push({ digest: event.policySha256, from: event.activatedAt, to: null });
    activeDigest = event.policySha256;
    revision = event.revision;
    lastAt = event.activatedAt;
    activationSha256 = originDigest(JSON.stringify(event));
  }
  return {
    baseDigest,
    activeDigest,
    revision,
    activationSha256,
    lastAt,
    active: retained.get(activeDigest),
    retained,
    activated,
    intervals,
    projectApprovedAt,
  };
}
// Root-private staging directory is the only non-record entry exempted.
// The controller need not traverse it; a final record still requires nlink=1.
export function validateOriginPublishStaging(path) {
  const st = lstatSync(path);
  check(st.isDirectory() && st.uid === 0 && (st.mode & 0o7777) === 0o700);
  return path;
}
export function readOriginPolicyEpochs(dir, gate, digest, { readRootMigrationFile, rootMigrationDirectory }) {
  rootMigrationDirectory(dir);
  const read = (name) => JSON.parse(readRootMigrationFile(join(dir, name), 65536));
  const files = readdirSync(dir);
  check(files.length < 10000);
  const basePolicy = read('policy.json'),
    baseDigest = originDigest(JSON.stringify(basePolicy));
  const epochs = [],
    activations = [],
    successorOptIns = [],
    originFiles = [];
  for (const file of files) {
    if (file === 'policy.json') continue;
    if (file === '.publish') {
      validateOriginPublishStaging(join(dir, file));
      continue;
    }
    const epoch = /^policy-([a-f0-9]{64})\.json$/.exec(file);
    const activation = /^activation-([0-9]{8})\.json$/.exec(file);
    const opt = /^successor-policy-([a-f0-9]{64})\.json$/.exec(file);
    if (epoch) epochs.push({ digest: epoch[1], policy: read(file) });
    else if (activation) {
      const value = read(file);
      check(policyActivationFilename(value.revision) === file);
      activations.push(value);
    } else if (file === 'successor-policy.json') successorOptIns.push({ digest: baseDigest, value: read(file) });
    else if (opt) {
      check(opt[1] !== baseDigest);
      successorOptIns.push({ digest: opt[1], value: read(file) });
    } else if (/^[a-f0-9]{64}\.json$/.test(file)) originFiles.push(file);
    else check(false);
  }
  check(epochs.length <= 128 && activations.length <= 1024 && successorOptIns.length <= 129);
  activations.sort((a, b) => a.revision - b.revision);
  return {
    ...validateOriginPolicyEpochs({ basePolicy, epochs, activations, successorOptIns }, gate, digest),
    originFiles,
  };
}
export function nextPolicyActivation(history, target, kind, gateDigest, now = Date.now()) {
  const event = {
    schema: 1,
    kind,
    gateSha256: gateDigest,
    revision: history.revision + 1,
    previousActivationSha256: history.activationSha256,
    previousPolicySha256: history.activeDigest,
    policySha256: target,
    activatedAt: now,
  };
  check(target !== history.activeDigest && pos(now) && now >= history.lastAt && history.retained.has(target));
  const active = history.active.policy,
    policy = history.retained.get(target).policy;
  if (kind === 'expand')
    check(!history.activated.has(target) && active.projects.every((p) => policy.projects.includes(p)));
  else if (kind === 'rollback') check(history.activated.has(target));
  else check(false);
  return event;
}
export function readPostAuditOrigins(dir, gate, digest, ops) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  const history = readOriginPolicyEpochs(dir, gate, digest, ops);
  const raw = history.originFiles.map((name) => ({
    name,
    record: JSON.parse(ops.readRootMigrationFile(join(dir, name), 1024 * 1024)),
  }));
  raw.sort((a, b) => (a.record?.payload?.seed?.generation ?? 0) - (b.record?.payload?.seed?.generation ?? 0));
  const records = [],
    priorSeeds = [...gate.seed];
  for (const { name, record } of raw) {
    const policyDigest = record?.payload?.policySha256;
    check(
      history.activated.has(policyDigest) &&
        history.intervals.some(
          (i) =>
            i.digest === policyDigest &&
            record.payload.issuedAt >= i.from &&
            (i.to === null || record.payload.issuedAt <= i.to),
        ) &&
        record.payload.proof?.openObservedAt >= history.projectApprovedAt.get(record.payload.seed?.project),
    );
    const p = validateOriginRecord(record, gate, digest, history.retained.get(policyDigest), priorSeeds, records);
    check(name === originFilename(p.proof.queued.id, p.seed.generation));
    records.push(p);
    priorSeeds.push(p.seed);
  }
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
    row.queueGeneration === s.generation &&
    row.rev === s.rev &&
    row.createdAt === s.createdAt &&
    row.queuedAt === s.queuedAt &&
    ['claimId', 'claimHolder', 'claimTtl', 'claimExpiresAt', 'doneAt', 'result'].every((k) => row[k] === null) &&
    row.executor === q.executor &&
    row.title === q.title &&
    row.body === q.body &&
    same(row.kind, q.kind) &&
    same(row.area, q.area) &&
    (!Object.hasOwn(q, 'checklist') || same(row.checklist, q.checklist)) &&
    !row.blockedReason
  );
};
