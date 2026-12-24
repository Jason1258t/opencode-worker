import {
  makeOriginBudget,
  remainingOriginBudget,
  validateOriginBudget,
  originBudgetMatches,
} from '../src/common/origin-budget.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  unlinkSync,
  mkdirSync,
  existsSync,
  readdirSync,
  lstatSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engineeringMigrationGate } from '../src/common/engineering-migration.mjs';
import {
  validateOriginPolicy,
  existingOriginKind,
  validateExistingOpenAuthorization,
  validateOriginRecord,
  validateOriginPublishStaging,
  validateSuccessorPolicy,
  validateOriginPolicyEpochs,
  readOriginPolicyEpochs,
  readPostAuditOrigins,
  nextPolicyActivation,
  policyEpochFilename,
  policyActivationFilename,
  originFilename,
  successorEpochFilename,
  originDigest,
} from '../src/common/post-audit-origin.mjs';
import { Store } from '../store.mjs';
import { Worker } from '../worker.mjs';
import { canonicalEngineeringJson } from '../src/common/engineering-scope.mjs';
import {
  validateRegisteredOriginRetirement,
  registeredPreviousReady,
  releasedRegistrationCandidate,
} from '../src/common/registered-origin-retirement.mjs';
import { publishOrigin } from '../tools/origin-publish.mjs';
import { withOriginPolicyLock } from '../tools/origin-policy-io.mjs';

const H = 'a'.repeat(64),
  sourceMarker = JSON.stringify(['https://fixture.invalid', ['repo-a', 'repo-b'], 'tfc:pack/pack:', 'engineering-v1']);
const binding = { stateDir: '/state', uid: 1000, sourceMarker };
const archives = ['control', 'control-direct', 'control-pair', 'control-1173'].map((id) => ({
  id,
  role: 'source',
  sha256: H,
}));
const legacy = { devId: 90, project: 'repo-a', generation: 1, queuedAt: 800 };
const old = { devId: 91, project: 'repo-b', generation: 1, queuedAt: 900 };
const legacyTask = {
  id: randomUUID(),
  devId: 91,
  project: 'repo-b',
  queueGeneration: 1,
  status: 'pending',
  attempts: [],
};
const gate = {
  schema: 1,
  mode: 'new-origin',
  ...binding,
  auditManifestSha256: H,
  auditReportSha256: H,
  canonicalSha256: H,
  createdAt: 1000,
  releaseUntil: 1500,
  globalHold: true,
  archives,
  archivedRecords: 0,
  priorAudit: {
    cutAt: 500,
    reportSha256: H,
    receiptSha256: H,
    sources: archives.map((a) => ({ id: a.id, previousSha256: H, currentSha256: H, count: 0, sameDigest: true })),
  },
  canonical: [legacy, old],
  lineage: [
    { devId: 90, class: 'local-history-hold' },
    { devId: 91, class: 'new-origin-verified' },
  ],
  seed: [
    {
      source: 'new-origin',
      queueId: legacyTask.id,
      ...old,
      rowSha256: H,
      taskSha256: originDigest(JSON.stringify(legacyTask)),
      origin: 'new-origin',
      proofSha256: H,
      createdAt: 700,
      rev: 2,
    },
  ],
  heldDevIds: [90],
  release: [legacyTask.id],
};
const digest = originDigest(JSON.stringify(gate));
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const policy = {
  schema: 1,
  gateSha256: digest,
  sourceMarker,
  projects: ['repo-a'],
  publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
  grantMs: 1000,
  trackerSiteUrl: 'https://fixture.invalid/dev',
};
const parsed = validateOriginPolicy(policy, gate, digest);
function signed(id = 101, p = policy, key = privateKey, project = 'repo-a', timeShift = 0) {
  const clean = {
    apiVersion: 'task-service/v1',
    id: 'tfc:pack/pack:' + id,
    _externalDevId: id,
    project,
    workerMayTake: true,
    claimId: null,
    claimHolder: null,
    claimTtl: null,
    claimExpiresAt: null,
    doneAt: null,
    result: null,
    createdAt: 1100 + timeShift,
    title: 'fresh',
    body: 'body',
    kind: 'feature',
    area: null,
  };
  const open = { ...clean, state: 'open', executor: null, rev: 1, queueGeneration: 0, queuedAt: null };
  const queued = {
    ...clean,
    state: 'queued',
    executor: 'OCWorker',
    rev: 2,
    queueGeneration: 1,
    queuedAt: 1200 + timeShift,
  };
  const proof = {
    schema: 1,
    kind: 'task-service-direct-new-origin-v1',
    origin: 'https://fixture.invalid',
    openObservedAt: 1150 + timeShift,
    queuedObservedAt: 1250 + timeShift,
    open,
    queued,
  };
  const proofSha256 = originDigest(JSON.stringify(proof));
  const task = {
    id: randomUUID(),
    project,
    devId: id,
    text: `Dev-задача #${id} «fresh» — dev_get id=${id} — https://fixture.invalid/dev?task=${id}`,
    status: 'pending',
    createdAt: 1100 + timeShift,
    attempts: [],
    queueGeneration: 1,
    trackerKind: 'feature',
    trackerArea: null,
    migrationOrigin: { kind: 'post-audit-new-origin', proofSha256 },
  };
  const seed = {
    source: 'post-audit',
    queueId: task.id,
    devId: id,
    project: task.project,
    generation: 1,
    queuedAt: 1200 + timeShift,
    rowSha256: originDigest(
      JSON.stringify([
        task.id,
        task.project,
        task.devId,
        task.status,
        task.createdAt,
        JSON.stringify(task),
        1200 + timeShift,
      ]),
    ),
    taskSha256: originDigest(JSON.stringify(task)),
    origin: 'post-audit-new-origin',
    proofSha256,
    createdAt: 1100 + timeShift,
    rev: 2,
  };
  const payload = {
    schema: 1,
    kind: 'post-audit-origin-v1',
    gateSha256: digest,
    policySha256: originDigest(JSON.stringify(p)),
    issuedAt: 1251 + timeShift,
    releaseUntil: 1251 + timeShift + p.grantMs,
    proof,
    seed,
    task,
  };
  return { payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), key).toString('base64url') };
}
const row = (p) => ({ ...p.proof.queued, id: p.seed.devId, status: 'queued' });
test('post-cut unsigned, historical, expired, wrong rev/model data and repeat attempt all hold', () => {
  let now = 1600,
    record = signed(),
    p = validateOriginRecord(record, gate, digest, parsed);
  const migration = engineeringMigrationGate(gate, binding, { now: () => now, readOrigins: () => [p] });
  assert.equal(migration.canResume(), false);
  assert.throws(() => validateOriginRecord({ ...record, signature: 'a'.repeat(86) }, gate, digest, parsed));
  assert.throws(() => validateOriginRecord(signed(90), gate, digest, parsed));
  assert.throws(() => validateOriginRecord(signed(91), gate, digest, parsed));
  assert.equal(migration.observe([row(p)]), true);
  assert.equal(migration.allows(p.task, row(p)), true);
  assert.equal(migration.allows(legacyTask), false);
  assert.equal(migration.allows({ ...p.task, attempts: [{}] }), false);
  assert.equal(migration.allows(p.task, { ...row(p), rev: 3 }), false);
  assert.equal(migration.observe([{ ...row(p), body: 'edited' }]), false);
  assert.equal(migration.observe([row(p)], [{ ...p.task, attempts: [{}] }]), false);
  assert.equal(migration.observe([row(p), row(p)]), false);
  assert.equal(migration.observe([row(p)]), true);
  now = 2251;
  assert.equal(migration.canResume(), false);
});
test('one explicit existing-origin authorization is exact and cannot admit historical or modified cards', () => {
  const base = signed().payload;
  const open = {
    ...base.proof.open,
    createdAt: 900,
    rev: 2,
    body: 'Description\nOCW profile: objective-v1',
    checklist: [{ id: 'criterion', text: 'Exact test', done: false, order: 0 }],
  };
  const queued = {
    ...base.proof.queued,
    createdAt: open.createdAt,
    body: open.body,
    checklist: open.checklist,
    rev: 3,
  };
  function authorize(o = open, patch = {}) {
    const payload = {
      schema: 1,
      kind: 'existing-open-authorization-v1',
      gateSha256: digest,
      policySha256: originDigest(JSON.stringify(policy)),
      devId: o._externalDevId,
      ref: o.id,
      project: o.project,
      createdAt: o.createdAt,
      rev: o.rev,
      openSha256: originDigest(JSON.stringify(o)),
      profileId: 'objective-v1',
      checklistSha256: originDigest(JSON.stringify(o.checklist)),
      authorizedAt: base.proof.openObservedAt,
      expiresAt: base.proof.openObservedAt + 30 * 60 * 1000,
      ...patch,
    };
    return { payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64url') };
  }
  const authorization = authorize();
  const proof = { ...base.proof, kind: existingOriginKind, open, queued, authorization };
  function signedProof(input = proof, issuedAt = base.issuedAt) {
    const proofSha256 = originDigest(JSON.stringify(input));
    const task = { ...base.task, createdAt: open.createdAt, migrationOrigin: { kind: base.seed.origin, proofSha256 } };
    const seed = {
      ...base.seed,
      createdAt: open.createdAt,
      rev: queued.rev,
      proofSha256,
      taskSha256: originDigest(JSON.stringify(task)),
      rowSha256: originDigest(
        JSON.stringify([
          task.id,
          task.project,
          task.devId,
          task.status,
          task.createdAt,
          JSON.stringify(task),
          queued.queuedAt,
        ]),
      ),
    };
    const payload = { ...base, proof: input, seed, task, issuedAt, releaseUntil: issuedAt + policy.grantMs };
    return { payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64url') };
  }
  const p = validateOriginRecord(signedProof(), gate, digest, parsed);
  assert.equal(p.seed.rev, 3);
  assert.throws(() =>
    validateOriginRecord(
      signedProof({ ...proof, kind: 'task-service-direct-new-origin-v1', authorization: undefined }),
      gate,
      digest,
      parsed,
    ),
  );
  assert.throws(() =>
    validateOriginRecord(
      signedProof({ ...proof, authorization: { ...authorization, signature: 'a'.repeat(86) } }),
      gate,
      digest,
      parsed,
    ),
  );
  assert.throws(() => validateOriginRecord(signedProof({ ...proof, open: { ...open, rev: 3 } }), gate, digest, parsed));
  assert.throws(() =>
    validateOriginRecord(signedProof({ ...proof, queued: { ...queued, rev: 4 } }), gate, digest, parsed),
  );
  assert.throws(() =>
    validateOriginRecord(
      signedProof({ ...proof, queued: { ...queued, checklist: [{ ...queued.checklist[0], text: 'changed' }] } }),
      gate,
      digest,
      parsed,
    ),
  );
  assert.throws(() =>
    validateOriginRecord(
      signedProof(
        { ...proof, queuedObservedAt: authorization.payload.expiresAt + 1 },
        authorization.payload.expiresAt + 2,
      ),
      gate,
      digest,
      parsed,
    ),
  );
  const held = { ...open, id: 'tfc:pack/pack:90', _externalDevId: 90 };
  assert.throws(() =>
    validateExistingOpenAuthorization(authorize(held), gate, parsed, held, base.proof.openObservedAt),
  );
  const missing = { ...open, checklist: [] };
  assert.throws(() =>
    validateExistingOpenAuthorization(authorize(missing), gate, parsed, missing, base.proof.openObservedAt),
  );
  const changedProfile = { ...open, body: open.body + '\nOCW profile: other' };
  assert.throws(() =>
    validateExistingOpenAuthorization(
      authorize(changedProfile),
      gate,
      parsed,
      changedProfile,
      base.proof.openObservedAt,
    ),
  );
  const m = engineeringMigrationGate(gate, binding, { now: () => 1600, readOrigins: () => [p] });
  assert.equal(m.observe([row(p)]), true);
  assert.equal(m.allows(p.task, row(p)), true);
  assert.equal(m.observe([{ ...row(p), checklist: [] }]), false);
});
test('adoption is transactional, same identity once, no unproved canonical row gets local task', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'origin-adopt-'));
  const store = new Store(join(dir, 'q.db'), { observeOnly: true });
  try {
    const p = validateOriginRecord(signed(), gate, digest, parsed);
    const migration = engineeringMigrationGate(gate, binding, { now: () => 1600, readOrigins: () => [p] });
    const worker = { config: { ordinaryTaskService: { engineering: true } }, store, engineeringMigration: migration };
    const unknown = { ...row(p), id: 102, queuedAt: 1222 };
    await Worker.prototype.adoptTrackerQueue.call(worker, [row(p), unknown]);
    assert.deepEqual(store.list(), [p.task]);
    assert.equal(store.getSetting('post-audit-origin:' + p.task.id), p.seed.proofSha256);
    await Worker.prototype.adoptTrackerQueue.call(worker, [row(p), unknown]);
    assert.deepEqual(store.list(), [p.task]);
    store.update(p.task.id, { attempts: [{ number: 1 }], status: 'cancelled', trackerQueueHold: true });
    await Worker.prototype.adoptTrackerQueue.call(worker, [row(p), unknown]);
    assert.equal(store.list().length, 1);
    assert.equal(migration.allows(store.list()[0]), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audited successor needs exact retired predecessor, next canonical generation and preserved local history', async () => {
  const successorPolicy = { ...policy };
  const old = gate.seed[0],
    id = old.devId,
    scopeHash = 'b'.repeat(64),
    claimIdentity = randomUUID(),
    invocation = randomUUID();
  const retirement = {
    schema: 1,
    id: 'a'.repeat(32),
    scopeHash,
    queueId: old.queueId,
    claimIdentity,
    invocation,
    generation: old.generation,
    attempt: 1,
    devId: id,
    executorId: 'main',
    kind: 'never-admitted',
    completionId: invocation,
    canonicalClosureSha256: H,
    rootReleaseSha256: H,
    physical: 'released',
    verifiedAt: 1240,
  };
  const receipt = {
    schema: 1,
    protocol: 'task-authority/v1',
    kind: retirement.kind,
    taskRef: 'tfc:pack/pack:' + id,
    taskId: id,
    completionId: retirement.completionId,
    canonicalClosureReceiptSha256: H,
    stateVersion: 1,
    controllerSpkiSha256: H,
    closureProofSha256: H,
    verifiedRequest: {
      queueId: old.queueId,
      generation: 1,
      attempt: 1,
      project: old.project,
      expectedRev: old.rev,
      profileId: 'bounded-engineering-v1',
      claimIdentity,
      invocation,
      executorId: 'main',
    },
  };
  const physical = {
    schema: 1,
    id: retirement.id,
    scopeHash,
    released: true,
    boot: 'boot',
    managerInvocation: null,
    pid: null,
    currentBoot: 'boot',
    journalSequence: 1,
  };
  const clean = {
    apiVersion: 'task-service/v1',
    id: 'tfc:pack/pack:' + id,
    _externalDevId: id,
    project: old.project,
    claimId: null,
    claimHolder: null,
    claimTtl: null,
    claimExpiresAt: null,
    doneAt: null,
    result: null,
    createdAt: old.createdAt,
    title: 'successor',
    body: 'body',
    kind: 'feature',
    area: null,
  };
  // policy currently allows repo-a only; add exact approved repo-b for the existing seed.
  successorPolicy.projects = ['repo-a', 'repo-b'];
  const parsed2 = validateSuccessorPolicy(
    { schema: 1, gateSha256: digest, policySha256: originDigest(JSON.stringify(successorPolicy)), enabled: true },
    validateOriginPolicy(successorPolicy, gate, digest),
    digest,
  );
  const proof = {
    schema: 1,
    kind: 'task-service-direct-successor-v1',
    origin: 'https://fixture.invalid',
    openObservedAt: 1300,
    queuedObservedAt: 1400,
    open: { ...clean, state: 'open', executor: null, workerMayTake: false, rev: 3, queueGeneration: 1, queuedAt: null },
    queued: {
      ...clean,
      state: 'queued',
      executor: 'OCWorker',
      workerMayTake: true,
      rev: 4,
      queueGeneration: 2,
      queuedAt: 1350,
    },
    predecessor: { seedSha256: originDigest(JSON.stringify(old)), retirement, receipt, physical },
  };
  const make = (input = proof) => {
    const q = input.queued,
      proofSha256 = originDigest(JSON.stringify(input));
    const task = {
      id: randomUUID(),
      project: q.project,
      devId: id,
      text: `Dev-задача #${id} «successor» — dev_get id=${id} — https://fixture.invalid/dev?task=${id}`,
      status: 'pending',
      createdAt: q.createdAt,
      attempts: [],
      queueGeneration: q.queueGeneration,
      trackerKind: 'feature',
      trackerArea: null,
      migrationOrigin: { kind: 'post-audit-successor', proofSha256 },
    };
    const seed = {
      source: 'post-audit',
      queueId: task.id,
      devId: id,
      project: task.project,
      generation: q.queueGeneration,
      queuedAt: q.queuedAt,
      rowSha256: originDigest(
        JSON.stringify([
          task.id,
          task.project,
          task.devId,
          task.status,
          task.createdAt,
          JSON.stringify(task),
          q.queuedAt,
        ]),
      ),
      taskSha256: originDigest(JSON.stringify(task)),
      origin: 'post-audit-successor',
      proofSha256,
      createdAt: task.createdAt,
      rev: q.rev,
    };
    const payload = {
      schema: 1,
      kind: 'post-audit-successor-v1',
      gateSha256: digest,
      policySha256: originDigest(JSON.stringify(successorPolicy)),
      issuedAt: 1401,
      releaseUntil: 2401,
      proof: input,
      seed,
      task,
    };
    return { payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64url') };
  };
  const signedNext = make(),
    p = validateOriginRecord(signedNext, gate, digest, parsed2);
  assert.throws(() => validateOriginRecord(signedNext, gate, digest, parsed));
  assert.throws(() =>
    validateOriginRecord(make({ ...proof, queued: { ...proof.queued, queueGeneration: 1 } }), gate, digest, parsed2),
  );
  assert.throws(() =>
    validateOriginRecord(make({ ...proof, queued: { ...proof.queued, queueGeneration: 3 } }), gate, digest, parsed2),
  );
  assert.throws(() =>
    validateOriginRecord(
      make({ ...proof, predecessor: { ...proof.predecessor, physical: { ...physical, released: false } } }),
      gate,
      digest,
      parsed2,
    ),
  );
  assert.throws(() =>
    validateOriginRecord(
      make({ ...proof, predecessor: { ...proof.predecessor, seedSha256: H } }),
      gate,
      digest,
      parsed2,
    ),
  );
  assert.throws(() => validateOriginRecord(make(), gate, digest, parsed2, [...gate.seed, p.seed]));
  const stoppedId = randomUUID();
  const stoppedProof = {
    ...proof,
    open: { ...proof.open, rev: 4 },
    queued: { ...proof.queued, rev: 5 },
    predecessor: {
      ...proof.predecessor,
      retirement: { ...retirement, kind: 'stopped', completionId: stoppedId },
      receipt: { ...receipt, kind: 'stopped', completionId: stoppedId },
    },
  };
  assert.equal(validateOriginRecord(make(stoppedProof), gate, digest, parsed2).seed.generation, 2);
  const dispatched = { ...physical, managerInvocation: 'd'.repeat(32), pid: '1234' };
  const budget = makeOriginBudget(old, [], dispatched, {
    calls: 1,
    outputReserved: 1250,
    physicalCalls: 1,
    unresolvedCalls: 1,
    ledgerIdentitySha256: H,
    modelIdentitySha256: H,
  });
  const dispatchedProof = {
    ...stoppedProof,
    predecessor: {
      ...stoppedProof.predecessor,
      physical: dispatched,
      budget,
      dispatchedStop: {
        schema: 1,
        kind: 'dispatched-failure-no-result',
        scopeHash: retirement.scopeHash,
        stopArtifactSha256: H,
        recoverySha256: H,
        failureEvidenceSha256: H,
      },
    },
  };
  const charged = validateOriginRecord(make(dispatchedProof), gate, digest, parsed2);
  assert.equal(charged.proof.predecessor.budget.remainingOutputTokens, 13750);
  const remaining = remainingOriginBudget([{ seed: old }, charged], charged.seed.queueId);
  assert.equal(remaining.remainingCalls, 11);
  assert.equal(remaining.remainingOutputTokens, 13750);
  assert.equal(remaining.priorQueueId, old.queueId);
  assert.equal(originBudgetMatches([{ seed: old }, charged], charged.seed.queueId, undefined), false);
  assert.equal(originBudgetMatches([{ seed: old }, charged], charged.seed.queueId, remaining), true);
  assert.equal(originBudgetMatches([{ seed: old }], old.queueId, undefined), true);
  assert.equal(
    originBudgetMatches([{ seed: old }, charged], charged.seed.queueId, { ...remaining, remainingCalls: 12 }),
    false,
  );
  assert.equal(remaining.proofSha256, charged.seed.proofSha256);
  const carried = makeOriginBudget(charged.seed, [charged], physical);
  assert.equal(carried.usedCalls, 1);
  assert.equal(carried.remainingOutputTokens, 13750);
  assert.throws(() => validateOriginBudget(undefined, charged.seed, [charged], physical));
  assert.throws(() => validateOriginBudget({ ...carried, usedCalls: 0 }, charged.seed, [charged], physical));
  const { budget: ignoredBudget, ...noBudget } = dispatchedProof.predecessor;
  assert.throws(() => validateOriginRecord(make({ ...dispatchedProof, predecessor: noBudget }), gate, digest, parsed2));
  assert.ok(ignoredBudget);
  const { dispatchedStop: ignoredStop, ...noStop } = dispatchedProof.predecessor;
  assert.ok(ignoredStop);
  assert.throws(() => validateOriginRecord(make({ ...dispatchedProof, predecessor: noStop }), gate, digest, parsed2));
  const retainedStopped = { ...stoppedProof, open: { ...stoppedProof.open, queuedAt: old.queuedAt } };
  assert.equal(validateOriginRecord(make(retainedStopped), gate, digest, parsed2).seed.generation, 2);
  assert.throws(() =>
    validateOriginRecord(
      make({ ...retainedStopped, open: { ...retainedStopped.open, queuedAt: old.queuedAt + 1 } }),
      gate,
      digest,
      parsed2,
    ),
  );
  assert.throws(() =>
    validateOriginRecord(make({ ...proof, open: { ...proof.open, queuedAt: old.queuedAt } }), gate, digest, parsed2),
  );

  assert.throws(() =>
    validateOriginRecord(
      make({ ...stoppedProof, open: { ...stoppedProof.open, rev: 3 }, queued: { ...stoppedProof.queued, rev: 4 } }),
      gate,
      digest,
      parsed2,
    ),
  );

  const closed = {
    ...legacyTask,
    status: 'cancelled',
    trackerQueueHold: true,
    attempts: [
      {
        number: 1,
        supervisedId: retirement.id,
        ordinaryAdmission: {
          claimIdentity,
          queueId: old.queueId,
          devId: id,
          project: old.project,
          generation: old.generation,
          trackerRev: old.rev,
          profileId: 'bounded-engineering-v1',
        },
      },
    ],
  };
  const migration = engineeringMigrationGate(gate, binding, { now: () => 1600, readOrigins: () => [p] });
  assert.equal(migration.observe([row(p)], []), false);
  assert.equal(migration.observe([row(p)], [{ ...closed, status: 'running' }]), false);
  assert.equal(migration.observe([row(p)], [closed]), true);
  assert.equal(migration.allows(p.task, row(p)), true);
  assert.equal(migration.allows(legacyTask), false);
  assert.equal(migration.retiredAttemptAllows(p.task, closed, closed.attempts[0]), true);
  assert.equal(migration.retiredAttemptAllows(p.task, { ...closed, status: 'failed' }, closed.attempts[0]), false);
  assert.equal(migration.retiredAttemptAllows(p.task, closed, { ...closed.attempts[0], supervisedId: 'other' }), false);
  assert.equal(migration.retiredAttemptAllows({ ...p.task, text: 'tampered' }, closed, closed.attempts[0]), false);

  const dir = mkdtempSync(join(tmpdir(), 'origin-successor-')),
    store = new Store(join(dir, 'q.db'), { observeOnly: true });
  try {
    store.db
      .prepare('insert into tasks(id,project,dev_id,status,created,data,queue_at) values(?,?,?,?,?,?,?)')
      .run(closed.id, closed.project, closed.devId, closed.status, old.createdAt, JSON.stringify(closed), old.queuedAt);
    const worker = { config: { ordinaryTaskService: { engineering: true } }, store, engineeringMigration: migration };
    await Worker.prototype.adoptTrackerQueue.call(worker, [row(p)]);
    assert.deepEqual(store.list(), [closed, p.task]);
    await Worker.prototype.adoptTrackerQueue.call(worker, [row(p)]);
    assert.deepEqual(store.list(), [closed, p.task]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('append-only project epochs preserve earlier grants across expansion, signer rotation and rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'origin-epochs-'));
  const ops = { readRootMigrationFile: (path) => readFileSync(path), rootMigrationDirectory: () => {} }; // isolated file fixture; native root custody tested by root reader.
  const write = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
  try {
    const original = signed(),
      baseDigest = originDigest(JSON.stringify(policy));
    const { privateKey: key2, publicKey: pub2 } = generateKeyPairSync('ed25519');
    const expanded = {
      ...policy,
      projects: ['repo-a', 'repo-b'],
      publicKey: pub2.export({ format: 'pem', type: 'spki' }),
    };
    const digest2 = originDigest(JSON.stringify(expanded));
    write('policy.json', policy);
    write(originFilename(original.payload.proof.queued.id), original);
    write(policyEpochFilename(digest2), expanded);
    const staged = readOriginPolicyEpochs(dir, gate, digest, ops);
    assert.equal(staged.activeDigest, baseDigest);
    assert.deepEqual(readPostAuditOrigins(dir, gate, digest, ops), [original.payload]);
    const newGrant = signed(102, expanded, key2, 'repo-b', 300);
    const newPath = originFilename(newGrant.payload.proof.queued.id);
    write(newPath, newGrant);
    assert.throws(() => readPostAuditOrigins(dir, gate, digest, ops)); // staging is not activation
    const expand = nextPolicyActivation(staged, digest2, 'expand', digest, 1300);
    write(policyActivationFilename(expand.revision), expand);
    let history = readOriginPolicyEpochs(dir, gate, digest, ops);
    assert.equal(history.revision, 1);
    assert.equal(history.activeDigest, digest2);
    assert.deepEqual(
      new Set(readPostAuditOrigins(dir, gate, digest, ops).map((p) => p.seed.devId)),
      new Set([101, 102]),
    );
    assert.throws(() => validateOriginRecord(original, gate, digest, history.active)); // old key not replaced
    const premature = signed(105, expanded, key2, 'repo-b', 100); // seen before repo-b approval
    const prematurePath = originFilename(premature.payload.proof.queued.id);
    write(prematurePath, premature);
    assert.throws(() => readPostAuditOrigins(dir, gate, digest, ops));
    unlinkSync(join(dir, prematurePath));
    const prior = original.payload.seed,
      claim = randomUUID(),
      invocation = randomUUID(),
      id = prior.devId,
      scopeHash = 'b'.repeat(64);
    const retirement = {
      schema: 1,
      id: 'a'.repeat(32),
      scopeHash,
      queueId: prior.queueId,
      claimIdentity: claim,
      invocation,
      generation: 1,
      attempt: 1,
      devId: id,
      executorId: 'main',
      kind: 'never-admitted',
      completionId: invocation,
      canonicalClosureSha256: H,
      rootReleaseSha256: H,
      physical: 'released',
      verifiedAt: 1410,
    };
    const receipt = {
      schema: 1,
      protocol: 'task-authority/v1',
      kind: retirement.kind,
      taskRef: 'tfc:pack/pack:' + id,
      taskId: id,
      completionId: invocation,
      canonicalClosureReceiptSha256: H,
      stateVersion: 1,
      controllerSpkiSha256: H,
      closureProofSha256: H,
      verifiedRequest: {
        queueId: prior.queueId,
        generation: 1,
        attempt: 1,
        project: prior.project,
        expectedRev: prior.rev,
        profileId: 'bounded-engineering-v1',
        claimIdentity: claim,
        invocation,
        executorId: 'main',
      },
    };
    const physical = {
      schema: 1,
      id: retirement.id,
      scopeHash,
      released: true,
      boot: 'boot',
      managerInvocation: null,
      pid: null,
      currentBoot: 'boot',
      journalSequence: 1,
    };
    const proof = {
      ...original.payload.proof,
      kind: 'task-service-direct-successor-v1',
      openObservedAt: 1450,
      queuedObservedAt: 1550,
      open: { ...original.payload.proof.open, workerMayTake: false, rev: 3, queueGeneration: 1 },
      queued: { ...original.payload.proof.queued, rev: 4, queueGeneration: 2, queuedAt: 1500 },
      predecessor: { seedSha256: originDigest(JSON.stringify(prior)), retirement, receipt, physical },
    };
    const proofHash = originDigest(JSON.stringify(proof));
    const task = {
      ...original.payload.task,
      id: randomUUID(),
      queueGeneration: 2,
      migrationOrigin: { kind: 'post-audit-successor', proofSha256: proofHash },
    };
    const seed = {
      ...prior,
      queueId: task.id,
      generation: 2,
      queuedAt: 1500,
      rev: 4,
      origin: 'post-audit-successor',
      proofSha256: proofHash,
      rowSha256: originDigest(
        JSON.stringify([task.id, task.project, task.devId, task.status, task.createdAt, JSON.stringify(task), 1500]),
      ),
      taskSha256: originDigest(JSON.stringify(task)),
    };
    const successor = {
      ...original.payload,
      kind: 'post-audit-successor-v1',
      proof,
      task,
      seed,
      policySha256: digest2,
      issuedAt: 1551,
      releaseUntil: 2551,
    };
    const next = {
      payload: successor,
      signature: sign(null, Buffer.from(JSON.stringify(successor)), key2).toString('base64url'),
    };
    const nextPath = originFilename(proof.queued.id, 2);
    write(nextPath, next);
    assert.throws(() => readPostAuditOrigins(dir, gate, digest, ops)); // separate exact epoch successor opt-in
    write(successorEpochFilename(digest2, baseDigest), {
      schema: 1,
      gateSha256: digest,
      policySha256: digest2,
      enabled: true,
    });
    assert.equal(readPostAuditOrigins(dir, gate, digest, ops).length, 3); // predecessor old signer, successor new signer

    const rollback = nextPolicyActivation(history, baseDigest, 'rollback', digest, 1600);
    write(policyActivationFilename(rollback.revision), rollback);
    history = readOriginPolicyEpochs(dir, gate, digest, ops);
    assert.equal(history.revision, 2);
    assert.equal(history.activeDigest, baseDigest);
    assert.deepEqual(
      new Set(readPostAuditOrigins(dir, gate, digest, ops).map((p) => p.seed.devId)),
      new Set([101, 102]),
    );
    const invalid = signed(103, expanded, key2, 'repo-b', 500); // issued after rollback: inactive epoch
    const invalidPath = originFilename(invalid.payload.proof.queued.id);
    write(invalidPath, invalid);
    assert.throws(() => readPostAuditOrigins(dir, gate, digest, ops));
    unlinkSync(join(dir, invalidPath));
    const originalAgain = signed(104, policy, privateKey, 'repo-a', 600);
    write(originFilename(originalAgain.payload.proof.queued.id), originalAgain);
    assert.equal(readPostAuditOrigins(dir, gate, digest, ops).length, 4);
    unlinkSync(join(dir, policyEpochFilename(digest2)));
    assert.throws(() => readPostAuditOrigins(dir, gate, digest, ops)); // no rewrite or deletion of old policy
    write(policyEpochFilename(digest2), expanded);
    unlinkSync(join(dir, policyActivationFilename(1)));
    assert.throws(() => readOriginPolicyEpochs(dir, gate, digest, ops)); // chain gap
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('policy activation CAS rejects stale chain, new shrink, unregistered project and unactivated rollback', () => {
  const expanded = { ...policy, projects: ['repo-a', 'repo-b'] },
    target = originDigest(JSON.stringify(expanded));
  const shrink = { ...policy, projects: ['repo-b'] },
    shrinkDigest = originDigest(JSON.stringify(shrink));
  const args = {
    basePolicy: policy,
    epochs: [
      { digest: target, policy: expanded },
      { digest: shrinkDigest, policy: shrink },
    ],
  };
  const base = validateOriginPolicyEpochs(args, gate, digest);
  assert.throws(() => nextPolicyActivation(base, target, 'rollback', digest, 1300));
  const e = nextPolicyActivation(base, target, 'expand', digest, 1300);
  const expandedHistory = validateOriginPolicyEpochs({ ...args, activations: [e] }, gate, digest);
  assert.throws(() => nextPolicyActivation(expandedHistory, shrinkDigest, 'expand', digest, 1400));
  assert.throws(() => validateOriginPolicyEpochs({ ...args, activations: [e, e] }, gate, digest));
  assert.throws(() =>
    validateOriginPolicyEpochs({ ...args, activations: [{ ...e, previousActivationSha256: H }] }, gate, digest),
  );
  const unapproved = { ...policy, projects: ['unknown'] };
  assert.throws(() =>
    validateOriginPolicyEpochs(
      { ...args, epochs: [{ digest: originDigest(JSON.stringify(unapproved)), policy: unapproved }] },
      gate,
      digest,
    ),
  );
});

test('issuer and policy transition lock serialize and preserve an ambiguous crash-left lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'origin-epoch-lock-')),
    spec = { observationDir: dir },
    lock = join(dir, '.policy-lock');
  try {
    await withOriginPolicyLock(spec, async () => {
      await assert.rejects(
        withOriginPolicyLock(spec, async () => assert.fail('two issuers')),
        { code: 'EEXIST' },
      );
      assert.equal(existsSync(lock), true);
    });
    assert.equal(existsSync(lock), false);
    assert.equal(await withOriginPolicyLock(spec, async () => 42), 42);
    mkdirSync(lock, { mode: 0o700 });
    await assert.rejects(
      withOriginPolicyLock(spec, async () => assert.fail('stale lock removed')),
      { code: 'EEXIST' },
    );
    assert.equal(existsSync(lock), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Origin publication stays in target parent, exclusive and durable; unsafe staging rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'origin-publish-'));
  try {
    const target = join(dir, 'receipt.json');
    publishOrigin(target, { schema: 1, id: 1186 });
    assert.deepEqual(JSON.parse(readFileSync(target)), { schema: 1, id: 1186 });
    assert.equal(lstatSync(target).nlink, 1);
    assert.deepEqual(readdirSync(dir), ['receipt.json']);
    assert.throws(() => publishOrigin(target, { schema: 1, id: 1199 }), { code: 'EEXIST' });
    assert.deepEqual(JSON.parse(readFileSync(target)), { schema: 1, id: 1186 });
    assert.deepEqual(readdirSync(dir), ['receipt.json']);
    const fake = join(dir, '.publish');
    symlinkSync(dir, fake);
    assert.throws(() => validateOriginPublishStaging(fake));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'Native root publication keeps signed record staging on exact ledger mount',
  { skip: process.platform !== 'linux' || process.getuid() !== 0 },
  () => {
    const dir = mkdtempSync('/var/lib/ocw-origin-publish-test-');
    try {
      const target = join(dir, 'receipt.json');
      publishOrigin(target, { schema: 1, id: 1186 }, 0);
      const st = lstatSync(target);
      assert.equal(st.uid, 0);
      assert.equal(st.mode & 0o7777, 0o440);
      assert.equal(st.nlink, 1);
      const staging = join(dir, '.publish');
      assert.equal(validateOriginPublishStaging(staging), staging);
      assert.deepEqual(readdirSync(staging), []);
      assert.throws(() => publishOrigin(target, { schema: 1, id: 1199 }, 0), { code: 'EEXIST' });
      assert.deepEqual(JSON.parse(readFileSync(target)), { schema: 1, id: 1186 });
      assert.deepEqual(readdirSync(staging), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// Sanitized wire-shape fixture: fresh public test keys and synthetic identities,
// exact registered-only evidence fields from the actual independently verified
// live artifact. No live task body, receipt byte, private key or host identifier.
for (const withdrawn of [false, true])
  test(
    'Registered-only successor retires untouched pending0 without fabricated attempt and atomically adopts generation2; withdrawn=' +
      withdrawn,
    async () => {
      const prior = validateOriginRecord(signed(), gate, digest, parsed),
        old = prior.seed,
        id = old.devId;
      const pool = generateKeyPairSync('ed25519'),
        registrationKey = generateKeyPairSync('ed25519'),
        controller = generateKeyPairSync('ed25519');
      const pem = (k) => k.export({ format: 'pem', type: 'spki' });
      const envelope = (record, key) => ({
        record,
        signature: sign(null, Buffer.from(canonicalEngineeringJson(record)), key).toString('base64'),
      });
      const claimIdentity = randomUUID(),
        invocation = randomUUID(),
        admissionId = 'a'.repeat(32);
      const request = {
        queueId: old.queueId,
        generation: 1,
        attempt: 1,
        project: old.project,
        expectedRev: old.rev,
        claimIdentity,
        executorId: 'main',
        profileId: 'bounded-engineering-v1',
        invocation,
        note: 'fixture',
        branch: 'fixture',
        engineeringScope: {},
      };
      const candidate = {
        schema: 1,
        input: {
          taskRef: 'tfc:pack/pack:' + id,
          devId: id,
          queueId: old.queueId,
          generation: 1,
          attempt: 1,
          expectedRev: old.rev,
          project: old.project,
          executorId: 'main',
        },
        admission: { id: admissionId, devId: id, project: old.project, generation: 1, attempt: 1, expiresAt: 2000 },
        request,
        profile: {},
      };
      const physicalRecord = {
        schema: 1,
        kind: 'never-native-enrolled',
        id: admissionId,
        scopeHash: H,
        queueId: old.queueId,
        devId: id,
        generation: 1,
        attempt: 1,
        claimIdentity,
        invocation,
        executorId: 'main',
        planSha256: H,
        poolSha256: H,
        controlStateVersion: 5,
        controlEpoch: 1200,
        brokerCounts: { broker_profile: 0, broker_grant: 0, broker_dispatch: 0, broker_lane: 0, broker_journal: 0 },
        localTaskStatus: 'pending',
        attempts: 0,
        nativePathsAbsent: true,
        draftUnitSha256: H,
        unitBefore: { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', MainPID: '0', ControlGroup: '' },
        unitAfter: {
          LoadState: 'not-found',
          ActiveState: 'inactive',
          SubState: 'dead',
          MainPID: '0',
          ControlGroup: '',
        },
        physical: 'released',
        verifiedAt: 1300,
      };
      if (withdrawn) {
        for (const k of ['brokerCounts', 'nativePathsAbsent', 'draftUnitSha256', 'unitBefore', 'unitAfter'])
          delete physicalRecord[k];
        physicalRecord.kind = 'never-reserved-withdrawal';
        physicalRecord.withdrawal = {
          schema: 1,
          id: admissionId,
          scopeHash: H,
          released: true,
          withdrawn: true,
          boot: 'boot',
          managerInvocation: null,
          pid: null,
          journalSequence: 1,
          currentBoot: 'boot',
        };
        physicalRecord.retirement = {
          schema: 1,
          id: admissionId,
          scopeHash: H,
          queueId: old.queueId,
          claimIdentity,
          invocation,
          generation: 1,
          attempt: 1,
          devId: id,
          executorId: 'main',
          kind: 'never-admitted',
          completionId: invocation,
          canonicalClosureSha256: H,
          rootReleaseSha256: originDigest(canonicalEngineeringJson(physicalRecord.withdrawal)),
          physical: 'released',
          verifiedAt: 1290,
        };
      }
      const physicalEnvelope = envelope(physicalRecord, pool.privateKey),
        physicalBytes = Buffer.from(canonicalEngineeringJson(physicalEnvelope));
      const physicalEnvelopeSha256 = originDigest(physicalBytes);
      const registration = {
        schema: 1,
        state: withdrawn ? 'ready' : 'registered',
        admissionId,
        taskRef: candidate.input.taskRef,
        queueId: old.queueId,
        generation: 1,
        attempt: 1,
        executorId: 'main',
        claimIdentity,
        invocation,
        profileSha256: H,
        candidateSha256: originDigest(canonicalEngineeringJson(candidate)),
        expiresAt: 2000,
        replayed: true,
      };
      const der = controller.publicKey.export({ format: 'der', type: 'spki' });
      const canonicalClosure = {
        schema: 1,
        protocol: 'task-authority/v1',
        kind: 'never-admitted',
        taskRef: registration.taskRef,
        taskId: id,
        verifiedRequest: request,
        stateVersion: 5,
        controllerSpkiDerBase64: der.toString('base64'),
        controllerSpkiSha256: originDigest(der),
        completionId: invocation,
        closureProofSha256: H,
        canonicalClosureReceiptSha256: H,
      };
      const releaseBody = {
        schema: 1,
        admissionId,
        kind: 'never-admitted',
        completionId: invocation,
        receiptSha256: H,
        physicalReleaseSha256: physicalEnvelopeSha256,
      };
      const releaseRequest = {
        ...releaseBody,
        signature: sign(null, Buffer.from(canonicalEngineeringJson(releaseBody)), registrationKey.privateKey).toString(
          'base64',
        ),
      };
      const finalRecord = {
        schema: 1,
        kind: withdrawn ? 'registered-native-withdrawn-released-v1' : 'registered-never-native-released-v1',
        id: admissionId,
        candidate,
        registration,
        physicalEnvelope,
        physicalEnvelopeSha256,
        canonicalClosure,
        releaseRequest,
        releaseReceipt: { ...registration, state: 'released', replayed: false },
        readback: { ...registration, state: 'released' },
        verifiedAt: 1320,
      };
      const evidence = {
        schema: 1,
        kind: withdrawn ? 'registered-native-withdrawn-v1' : 'registered-never-native-v1',
        priorTaskSha256: old.taskSha256,
        finalEnvelope: envelope(finalRecord, pool.privateKey),
        physicalBytesBase64: physicalBytes.toString('base64'),
        poolPublicKey: pem(pool.publicKey),
        registrationPublicKey: pem(registrationKey.publicKey),
      };
      assert.equal(validateRegisteredOriginRetirement(evidence, old, 'tfc:pack/pack:').readback.state, 'released');
      assert.throws(() =>
        validateRegisteredOriginRetirement({ ...evidence, priorTaskSha256: H }, old, 'tfc:pack/pack:'),
      );
      assert.throws(() =>
        validateRegisteredOriginRetirement(
          { ...evidence, registrationPublicKey: pem(pool.publicKey) },
          old,
          'tfc:pack/pack:',
        ),
      );
      const forged = { ...finalRecord, readback: { ...finalRecord.readback, state: 'registered' } };
      assert.throws(() =>
        validateRegisteredOriginRetirement(
          { ...evidence, finalEnvelope: envelope(forged, pool.privateKey) },
          old,
          'tfc:pack/pack:',
        ),
      );
      const badPhysical = withdrawn
          ? { ...physicalRecord, withdrawal: { ...physicalRecord.withdrawal, withdrawn: false } }
          : { ...physicalRecord, brokerCounts: { ...physicalRecord.brokerCounts, broker_dispatch: 1 } },
        badEnvelope = envelope(badPhysical, pool.privateKey);
      const badBytes = Buffer.from(canonicalEngineeringJson(badEnvelope));
      const badFinal = {
        ...finalRecord,
        physicalEnvelope: badEnvelope,
        physicalEnvelopeSha256: originDigest(badBytes),
      };
      assert.throws(() =>
        validateRegisteredOriginRetirement(
          {
            ...evidence,
            physicalBytesBase64: badBytes.toString('base64'),
            finalEnvelope: envelope(badFinal, pool.privateKey),
          },
          old,
          'tfc:pack/pack:',
        ),
      );
      const proof = {
        ...prior.proof,
        kind: 'task-service-direct-successor-v1',
        openObservedAt: 1350,
        queuedObservedAt: 1450,
        open: { ...prior.proof.open, workerMayTake: false, rev: 3, queueGeneration: 1 },
        queued: { ...prior.proof.queued, rev: 4, queueGeneration: 2, queuedAt: 1400 },
        predecessor: { seedSha256: originDigest(JSON.stringify(old)), registrationOnly: evidence },
      };
      const proofHash = originDigest(JSON.stringify(proof));
      const task = {
        ...prior.task,
        id: randomUUID(),
        queueGeneration: 2,
        migrationOrigin: { kind: 'post-audit-successor', proofSha256: proofHash },
      };
      const seed = {
        ...old,
        queueId: task.id,
        generation: 2,
        queuedAt: 1400,
        rev: 4,
        origin: 'post-audit-successor',
        proofSha256: proofHash,
        rowSha256: originDigest(
          JSON.stringify([task.id, task.project, task.devId, task.status, task.createdAt, JSON.stringify(task), 1400]),
        ),
        taskSha256: originDigest(JSON.stringify(task)),
      };
      const payload = {
        ...prior,
        kind: 'post-audit-successor-v1',
        proof,
        task,
        seed,
        issuedAt: 1451,
        releaseUntil: 2451,
      };
      const opt = validateSuccessorPolicy(
        { schema: 1, gateSha256: digest, policySha256: originDigest(JSON.stringify(policy)), enabled: true },
        parsed,
        digest,
      );
      const next = validateOriginRecord(
        { payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64url') },
        gate,
        digest,
        opt,
        [...gate.seed, old],
      );
      assert.equal(releasedRegistrationCandidate([next], candidate), true);
      assert.throws(() => releasedRegistrationCandidate([next], { ...candidate, profile: { tampered: true } }));
      assert.equal(releasedRegistrationCandidate([], candidate), false);
      let records = [prior];
      const migration = engineeringMigrationGate(gate, binding, { now: () => 1600, readOrigins: () => records });
      const dir = mkdtempSync(join(tmpdir(), 'registered-successor-'));
      let store = new Store(join(dir, 'q.db'), { observeOnly: true });
      try {
        const worker = {
          config: { ordinaryTaskService: { engineering: true } },
          store,
          engineeringMigration: migration,
        };
        await Worker.prototype.adoptTrackerQueue.call(worker, [row(prior)]);
        assert.deepEqual(store.list(), [prior.task]);
        records = [prior, next];
        assert.equal(migration.observe([row(next)], [{ ...prior.task, attempts: [{}] }]), false);
        store.db.exec(
          'create trigger fail_successor before insert on tasks when new.dev_id=' +
            id +
            " begin select raise(abort,'fixture'); end",
        );
        await assert.rejects(Worker.prototype.adoptTrackerQueue.call(worker, [row(next)]));
        assert.deepEqual(store.list(), [prior.task]);
        assert.equal(store.getSetting('post-audit-origin:' + task.id), undefined);
        store.db.exec('drop trigger fail_successor');
        await Worker.prototype.adoptTrackerQueue.call(worker, [row(next)]);
        const [closed, newTask] = store.list();
        assert.equal(closed.id, old.queueId);
        assert.equal(closed.status, 'cancelled');
        assert.deepEqual(closed.attempts, []);
        assert.equal(closed.migrationRegistrationClosure.admissionId, admissionId);
        assert.equal(registeredPreviousReady(closed, evidence), true);
        assert.deepEqual(newTask, task);
        assert.equal(migration.allows(newTask, row(next)), true);
        assert.equal(migration.allows(prior.task), false);
        await Worker.prototype.adoptTrackerQueue.call(worker, [row(next)]);
        assert.equal(store.list().length, 2);
        assert.equal(
          registeredPreviousReady(
            {
              ...closed,
              migrationRegistrationClosure: { ...closed.migrationRegistrationClosure, admissionId: 'f'.repeat(32) },
            },
            evidence,
          ),
          false,
        );
        store.close();
        store = new Store(join(dir, 'q.db'), { observeOnly: true });
        const recovered = store.list();
        assert.deepEqual(recovered, [closed, newTask]);
        assert.equal(migration.observe([row(next)], recovered), true);
        assert.equal(migration.allows(newTask, row(next)), true);
        assert.equal(migration.allows(prior.task), false);
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
