import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash, randomUUID } from 'node:crypto';
import { canonicalEngineeringJson } from '../src/common/engineering-scope.mjs';
import {
  validateRegisteredOriginRetirement,
  preRegistrationRepinMatches,
  registeredPreviousReady,
  retireRegisteredPrevious,
  releasedRegistrationCandidate,
} from '../src/common/registered-origin-retirement.mjs';
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
test('pre-registration cancellation is a distinct authenticated absence, not fabricated release or attempt', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519'),
    key = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const id = 'a'.repeat(32),
    source = 'b'.repeat(40),
    next = 'c'.repeat(40),
    claimIdentity = randomUUID(),
    invocation = randomUUID(),
    queueId = randomUUID(),
    devId = 1178,
    project = 'opencode-worker',
    ref = 'tfc:pack/pack:' + devId;
  const local = { id: queueId, devId, project, status: 'pending', attempts: [], queueGeneration: 1 },
    old = { queueId, devId, project, generation: 1, rev: 3, createdAt: 100, queuedAt: 200, taskSha256: hash(local) };
  const request = {
    queueId,
    generation: 1,
    expectedRev: 3,
    attempt: 1,
    project,
    profileId: 'bounded-engineering-v1',
    claimIdentity,
    invocation,
    engineeringScope: { sourceCommit: source },
  };
  const candidate = {
    schema: 1,
    admission: { id, devId, project, generation: 1, attempt: 1 },
    request,
    input: { devId, project, taskRef: ref, queueId, generation: 1, expectedRev: 3, sourceCommit: source },
  };
  const canonicalQueued = {
    id: ref,
    _externalDevId: devId,
    project,
    rev: 3,
    queueGeneration: 1,
    createdAt: 100,
    queuedAt: 200,
    state: 'queued',
    workerMayTake: true,
    executor: 'OpenCode',
    claimId: null,
    claimHolder: null,
    claimTtl: null,
    claimExpiresAt: null,
    doneAt: null,
    result: null,
    title: 'task',
    body: 'source ' + source,
    kind: 'feature',
    area: null,
    priority: 1,
    checklist: [{ text: 'criterion', done: false }],
  };
  const counts = Object.fromEntries(
    'engineering_registration,task_admissions,ordinary_launch,ordinary_evidence,worker_reconcile_control,worker_reconcile_receipt,ordinary_pair_receipt,ordinary_check_policy,engineering_lifecycle_report,ordinary_no_start_fence,ordinary_engineering_stopped_return'
      .split(',')
      .map((k) => [k, 0]),
  );
  const record = {
    schema: 1,
    kind: 'pre-registration-cancelled-v1',
    id,
    candidate,
    candidateJournalSha256: hash(candidate),
    canonicalQueued,
    registryAbsent: {
      schema: 1,
      admissionId: id,
      state: 'absent',
      positiveControlAdmissionId: 'd'.repeat(32),
      positiveControlReceiptSha256: 'e'.repeat(64),
    },
    physical: {
      schema: 1,
      poolSha256: 'f'.repeat(64),
      controlStateVersion: 17,
      controlEpoch: 500,
      localTaskSha256: old.taskSha256,
      localTaskStatus: 'pending',
      attempts: 0,
      nativePathsAbsent: true,
      brokerAbsent: true,
      poolAbsent: true,
    },
    serverAbsence: {
      schema: 1,
      admissionId: id,
      taskRef: ref,
      queueId,
      generation: 1,
      rev: 3,
      claimIdentity,
      invocation,
      counts,
      verifiedAt: 600,
    },
    nextSourceCommit: next,
    verifiedAt: 601,
  };
  const evidence = (r = record) => ({
    schema: 1,
    kind: record.kind,
    priorTaskSha256: old.taskSha256,
    finalEnvelope: {
      record: r,
      signature: sign(null, Buffer.from(canonicalEngineeringJson(r)), privateKey).toString('base64'),
    },
    poolPublicKey: key,
  });
  const e = evidence();
  assert.equal(validateRegisteredOriginRetirement(e, old, 'tfc:pack/pack:'), record);
  assert.equal(registeredPreviousReady(local, e), true);
  const closed = retireRegisteredPrevious(local, e);
  assert.equal(closed.status, 'cancelled');
  assert.equal(closed.attempts.length, 0);
  assert.equal(closed.migrationRegistrationClosure.kind, record.kind);
  assert.equal(closed.migrationRegistrationClosure.canonicalClosureSha256, undefined);
  assert.equal(registeredPreviousReady(closed, e), true);
  assert.equal(releasedRegistrationCandidate([{ proof: { predecessor: { registrationOnly: e } } }], candidate), true);
  const open = { ...canonicalQueued, state: 'open', executor: null, rev: 5, queuedAt: null, body: 'source ' + next };
  assert.equal(preRegistrationRepinMatches(record, open), true);
  const queued = { ...open, state: 'queued', rev: 6, queueGeneration: 2 };
  assert.equal(preRegistrationRepinMatches(record, open, queued), true);
  assert.equal(preRegistrationRepinMatches(record, open, { ...queued, checklist: [] }), false);
  assert.equal(preRegistrationRepinMatches(record, open, { ...queued, priority: 'changed' }), false);
  assert.equal(preRegistrationRepinMatches(record, { ...open, body: open.body + ' altered' }), false);
  assert.equal(preRegistrationRepinMatches(record, { ...open, checklist: [] }), false);
  assert.throws(() =>
    validateRegisteredOriginRetirement(
      evidence({ ...record, serverAbsence: { ...record.serverAbsence, counts: { ...counts, ordinary_launch: 1 } } }),
      old,
      'tfc:pack/pack:',
    ),
  );
  assert.throws(() =>
    validateRegisteredOriginRetirement(
      evidence({ ...record, registryAbsent: { ...record.registryAbsent, state: 'released' } }),
      old,
      'tfc:pack/pack:',
    ),
  );
  assert.throws(() =>
    validateRegisteredOriginRetirement(
      evidence({ ...record, physical: { ...record.physical, nativePathsAbsent: false } }),
      old,
      'tfc:pack/pack:',
    ),
  );
  assert.equal(registeredPreviousReady({ ...local, attempts: [{}] }, e), false);
});
