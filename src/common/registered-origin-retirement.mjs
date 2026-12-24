import { createHash, createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalEngineeringJson } from './engineering-scope.mjs';
const hash = (x) => createHash('sha256').update(x).digest('hex');
const hex = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const pos = (x) => Number.isSafeInteger(x) && x > 0;
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const exact = (x, k) =>
  x && typeof x === 'object' && !Array.isArray(x) && same(Object.keys(x).sort(), k.split(',').sort());
const check = (x) => {
  if (!x) throw Error('Registered-only successor held');
};
function signature(value, key, bytes) {
  check(typeof key === 'string' && key.length < 8192 && typeof value === 'string' && value.length <= 128);
  const der = Buffer.from(value, 'base64'),
    pub = createPublicKey(key);
  check(
    pub.asymmetricKeyType === 'ed25519' &&
      der.length === 64 &&
      der.toString('base64') === value &&
      verify(null, Buffer.from(bytes), pub, der),
  );
}
function signedEnvelope(envelope, key) {
  check(exact(envelope, 'record,signature'));
  signature(envelope.signature, key, canonicalEngineeringJson(envelope.record));
  return envelope.record;
}
const brokerKeys = 'broker_profile,broker_grant,broker_dispatch,broker_lane,broker_journal';
// Distinct root-authenticated absence: no server registration or physical
// enrollment ever existed. No canonical no-start/release receipt fabricated.
export function validatePreRegistrationRetirement(evidence, old, refPrefix) {
  check(
    exact(evidence, 'schema,kind,priorTaskSha256,finalEnvelope,poolPublicKey') &&
      evidence.schema === 1 &&
      evidence.kind === 'pre-registration-cancelled-v1' &&
      evidence.priorTaskSha256 === old.taskSha256,
  );
  const r = signedEnvelope(evidence.finalEnvelope, evidence.poolPublicKey),
    c = r.candidate,
    q = c?.request,
    a = c?.admission,
    input = c?.input,
    t = r.canonicalQueued,
    p = r.physical,
    server = r.serverAbsence;
  check(
    exact(
      r,
      'schema,kind,id,candidate,candidateJournalSha256,canonicalQueued,registryAbsent,physical,serverAbsence,nextSourceCommit,verifiedAt',
    ) &&
      r.schema === 1 &&
      r.kind === 'pre-registration-cancelled-v1' &&
      /^[a-f0-9]{32}$/.test(r.id) &&
      pos(r.verifiedAt) &&
      hex(r.candidateJournalSha256) &&
      r.candidateJournalSha256 === hash(JSON.stringify(c)) &&
      c.schema === 1 &&
      a.id === r.id &&
      a.devId === old.devId &&
      a.project === old.project &&
      a.generation === old.generation &&
      a.attempt === 1 &&
      q.queueId === old.queueId &&
      q.generation === old.generation &&
      q.expectedRev === old.rev &&
      q.attempt === 1 &&
      q.project === old.project &&
      q.profileId === 'bounded-engineering-v1' &&
      uuid(q.claimIdentity) &&
      uuid(q.invocation) &&
      input.devId === old.devId &&
      input.taskRef === refPrefix + old.devId &&
      input.queueId === old.queueId &&
      input.generation === old.generation &&
      input.expectedRev === old.rev &&
      input.project === old.project &&
      input.sourceCommit === q.engineeringScope?.sourceCommit &&
      /^[a-f0-9]{40}$/.test(r.nextSourceCommit) &&
      r.nextSourceCommit !== input.sourceCommit,
  );
  check(
    t?.id === refPrefix + old.devId &&
      t._externalDevId === old.devId &&
      t.project === old.project &&
      t.rev === old.rev &&
      t.queueGeneration === old.generation &&
      t.createdAt === old.createdAt &&
      t.queuedAt === old.queuedAt &&
      t.state === 'queued' &&
      t.workerMayTake === true &&
      typeof t.executor === 'string' &&
      ['claimId', 'claimHolder', 'claimTtl', 'claimExpiresAt', 'doneAt', 'result'].every((k) => t[k] === null) &&
      !t.blockedReason &&
      typeof t.body === 'string' &&
      t.body.split(input.sourceCommit).length === 2,
  );
  check(
    exact(r.registryAbsent, 'schema,admissionId,state,positiveControlAdmissionId,positiveControlReceiptSha256') &&
      r.registryAbsent.schema === 1 &&
      r.registryAbsent.admissionId === r.id &&
      r.registryAbsent.state === 'absent' &&
      /^[a-f0-9]{32}$/.test(r.registryAbsent.positiveControlAdmissionId) &&
      r.registryAbsent.positiveControlAdmissionId !== r.id &&
      hex(r.registryAbsent.positiveControlReceiptSha256),
  );
  check(
    exact(
      p,
      'schema,poolSha256,controlStateVersion,controlEpoch,localTaskSha256,localTaskStatus,attempts,nativePathsAbsent,brokerAbsent,poolAbsent',
    ) &&
      p.schema === 1 &&
      hex(p.poolSha256) &&
      pos(p.controlStateVersion) &&
      pos(p.controlEpoch) &&
      p.localTaskSha256 === old.taskSha256 &&
      p.localTaskStatus === 'pending' &&
      p.attempts === 0 &&
      p.nativePathsAbsent === true &&
      p.brokerAbsent === true &&
      p.poolAbsent === true,
  );
  check(
    exact(server, 'schema,admissionId,taskRef,queueId,generation,rev,claimIdentity,invocation,counts,verifiedAt') &&
      server.schema === 1 &&
      server.admissionId === r.id &&
      server.taskRef === t.id &&
      server.queueId === q.queueId &&
      server.generation === q.generation &&
      server.rev === q.expectedRev &&
      server.claimIdentity === q.claimIdentity &&
      server.invocation === q.invocation &&
      exact(
        server.counts,
        'engineering_registration,task_admissions,ordinary_launch,ordinary_evidence,worker_reconcile_control,worker_reconcile_receipt,ordinary_pair_receipt,ordinary_check_policy,engineering_lifecycle_report,ordinary_no_start_fence,ordinary_engineering_stopped_return',
      ) &&
      Object.values(server.counts).every((n) => n === 0) &&
      pos(server.verifiedAt) &&
      server.verifiedAt <= r.verifiedAt,
  );
  return r;
}
export function registrationPreviousQueueId(evidence) {
  return evidence.finalEnvelope.record.candidate.request.queueId;
}
export function preRegistrationRepinMatches(r, open, queued) {
  const old = r.canonicalQueued,
    source = r.candidate.input.sourceCommit;
  return (
    open.rev === old.rev + 2 &&
    open.workerMayTake === true &&
    open.body === old.body.replace(source, r.nextSourceCommit) &&
    ['title', 'kind', 'area', 'priority', 'checklist'].every((k) => same(open[k], old[k])) &&
    (queued === undefined || ['priority', 'checklist'].every((k) => same(queued[k], open[k])))
  );
}
export function validateRegisteredOriginRetirement(evidence, old, refPrefix) {
  if (evidence?.kind === 'pre-registration-cancelled-v1')
    return validatePreRegistrationRetirement(evidence, old, refPrefix);
  check(
    exact(
      evidence,
      'schema,kind,priorTaskSha256,finalEnvelope,physicalBytesBase64,poolPublicKey,registrationPublicKey',
    ) &&
      evidence.schema === 1 &&
      ['registered-never-native-v1', 'registered-native-withdrawn-v1'].includes(evidence.kind) &&
      evidence.priorTaskSha256 === old.taskSha256,
  );
  const withdrawn = evidence.kind === 'registered-native-withdrawn-v1';
  const r = signedEnvelope(evidence.finalEnvelope, evidence.poolPublicKey);
  check(
    exact(
      r,
      'schema,kind,id,candidate,registration,physicalEnvelope,physicalEnvelopeSha256,canonicalClosure,releaseRequest,releaseReceipt,readback,verifiedAt',
    ) &&
      r.schema === 1 &&
      r.kind === (withdrawn ? 'registered-native-withdrawn-released-v1' : 'registered-never-native-released-v1') &&
      /^[a-f0-9]{32}$/.test(r.id) &&
      pos(r.verifiedAt),
  );
  const raw = Buffer.from(evidence.physicalBytesBase64, 'base64');
  check(
    raw.length > 0 &&
      raw.length <= 65536 &&
      raw.toString('base64') === evidence.physicalBytesBase64 &&
      hash(raw) === r.physicalEnvelopeSha256 &&
      same(JSON.parse(raw), r.physicalEnvelope),
  );
  const p = signedEnvelope(r.physicalEnvelope, evidence.poolPublicKey),
    c = r.candidate,
    q = c?.request,
    a = c?.admission,
    input = c?.input;
  check(
    exact(
      p,
      'schema,kind,id,scopeHash,queueId,devId,generation,attempt,claimIdentity,invocation,executorId,planSha256,poolSha256,controlStateVersion,controlEpoch,localTaskStatus,attempts,physical,verifiedAt,' +
        (withdrawn ? 'withdrawal,retirement' : 'brokerCounts,nativePathsAbsent,draftUnitSha256,unitBefore,unitAfter'),
    ) &&
      p.schema === 1 &&
      p.kind === (withdrawn ? 'never-reserved-withdrawal' : 'never-native-enrolled') &&
      p.id === r.id &&
      hex(p.scopeHash) &&
      hex(p.planSha256) &&
      hex(p.poolSha256) &&
      (withdrawn || hex(p.draftUnitSha256)) &&
      p.queueId === old.queueId &&
      p.devId === old.devId &&
      p.generation === old.generation &&
      p.attempt === 1 &&
      uuid(p.claimIdentity) &&
      uuid(p.invocation) &&
      p.localTaskStatus === 'pending' &&
      p.attempts === 0 &&
      (withdrawn || p.nativePathsAbsent === true) &&
      p.physical === 'released' &&
      (withdrawn ||
        (exact(p.brokerCounts, brokerKeys) &&
          Object.values(p.brokerCounts).every((x) => x === 0) &&
          same(p.unitBefore, {
            LoadState: 'loaded',
            ActiveState: 'inactive',
            SubState: 'dead',
            MainPID: '0',
            ControlGroup: '',
          }) &&
          same(p.unitAfter, {
            LoadState: 'not-found',
            ActiveState: 'inactive',
            SubState: 'dead',
            MainPID: '0',
            ControlGroup: '',
          }))) &&
      pos(p.controlStateVersion) &&
      pos(p.controlEpoch) &&
      pos(p.verifiedAt) &&
      p.verifiedAt <= r.verifiedAt &&
      c?.schema === 1 &&
      a?.id === r.id &&
      a.devId === old.devId &&
      a.project === old.project &&
      a.generation === old.generation &&
      a.attempt === 1 &&
      input?.devId === old.devId &&
      input.taskRef === refPrefix + old.devId &&
      input.queueId === old.queueId &&
      input.generation === old.generation &&
      input.attempt === 1 &&
      input.expectedRev === old.rev &&
      input.project === old.project &&
      input.executorId === p.executorId &&
      q?.queueId === old.queueId &&
      q.project === old.project &&
      q.generation === old.generation &&
      q.attempt === 1 &&
      q.expectedRev === old.rev &&
      q.profileId === 'bounded-engineering-v1' &&
      q.claimIdentity === p.claimIdentity &&
      q.invocation === p.invocation &&
      q.executorId === p.executorId,
  );
  const reg = r.registration,
    released = r.releaseReceipt,
    readback = r.readback;
  const receiptKeys =
    'schema,state,admissionId,taskRef,queueId,generation,attempt,executorId,claimIdentity,invocation,profileSha256,candidateSha256,expiresAt,replayed';
  check(
    exact(reg, receiptKeys) &&
      exact(released, receiptKeys) &&
      exact(readback, receiptKeys) &&
      reg.schema === 1 &&
      (withdrawn ? ['registered', 'ready'].includes(reg.state) : reg.state === 'registered') &&
      released.state === 'released' &&
      readback.state === 'released' &&
      readback.replayed === true &&
      same({ ...reg, state: 'released', replayed: released.replayed }, released) &&
      same({ ...released, replayed: true }, readback) &&
      typeof reg.replayed === 'boolean' &&
      typeof released.replayed === 'boolean' &&
      reg.admissionId === r.id &&
      reg.taskRef === input.taskRef &&
      reg.queueId === old.queueId &&
      reg.generation === old.generation &&
      reg.attempt === 1 &&
      reg.executorId === q.executorId &&
      reg.claimIdentity === q.claimIdentity &&
      reg.invocation === q.invocation &&
      hex(reg.profileSha256) &&
      reg.candidateSha256 === hash(canonicalEngineeringJson(c)) &&
      reg.expiresAt === a.expiresAt,
  );
  const closure = r.canonicalClosure;
  check(
    exact(
      closure,
      'schema,protocol,kind,taskRef,taskId,verifiedRequest,stateVersion,controllerSpkiDerBase64,controllerSpkiSha256,completionId,closureProofSha256,canonicalClosureReceiptSha256',
    ) &&
      closure.schema === 1 &&
      closure.protocol === 'task-authority/v1' &&
      closure.kind === 'never-admitted' &&
      closure.taskRef === input.taskRef &&
      closure.taskId === old.devId &&
      same(closure.verifiedRequest, q) &&
      closure.stateVersion === p.controlStateVersion &&
      closure.completionId === q.invocation &&
      hex(closure.controllerSpkiSha256) &&
      hex(closure.closureProofSha256) &&
      hex(closure.canonicalClosureReceiptSha256),
  );
  if (withdrawn) {
    const w = p.withdrawal,
      t = p.retirement;
    check(
      exact(w, 'schema,id,scopeHash,released,withdrawn,boot,managerInvocation,pid,journalSequence,currentBoot') &&
        w.schema === 1 &&
        w.id === p.id &&
        w.scopeHash === p.scopeHash &&
        w.released === true &&
        w.withdrawn === true &&
        w.managerInvocation === null &&
        w.pid === null &&
        typeof w.boot === 'string' &&
        w.boot.length > 0 &&
        typeof w.currentBoot === 'string' &&
        w.currentBoot.length > 0 &&
        pos(w.journalSequence) &&
        exact(
          t,
          'schema,id,scopeHash,queueId,claimIdentity,invocation,generation,attempt,devId,executorId,kind,completionId,canonicalClosureSha256,rootReleaseSha256,physical,verifiedAt',
        ) &&
        t.schema === 1 &&
        t.id === p.id &&
        t.scopeHash === p.scopeHash &&
        t.queueId === p.queueId &&
        t.claimIdentity === p.claimIdentity &&
        t.invocation === p.invocation &&
        t.generation === p.generation &&
        t.attempt === p.attempt &&
        t.devId === p.devId &&
        t.executorId === p.executorId &&
        t.kind === 'never-admitted' &&
        t.completionId === q.invocation &&
        t.physical === 'released' &&
        t.canonicalClosureSha256 === closure.canonicalClosureReceiptSha256 &&
        t.rootReleaseSha256 === hash(canonicalEngineeringJson(w)) &&
        pos(t.verifiedAt) &&
        t.verifiedAt <= p.verifiedAt,
    );
  }
  const pub = Buffer.from(closure.controllerSpkiDerBase64, 'base64');
  check(
    pub.toString('base64') === closure.controllerSpkiDerBase64 &&
      hash(pub) === closure.controllerSpkiSha256 &&
      createPublicKey({ key: pub, format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519',
  );
  const release = r.releaseRequest;
  check(
    exact(release, 'schema,admissionId,kind,completionId,receiptSha256,physicalReleaseSha256,signature') &&
      release.schema === 1 &&
      release.admissionId === r.id &&
      release.kind === 'never-admitted' &&
      release.completionId === q.invocation &&
      release.receiptSha256 === closure.canonicalClosureReceiptSha256 &&
      release.physicalReleaseSha256 === r.physicalEnvelopeSha256,
  );
  const { signature: s, ...body } = release;
  signature(s, evidence.registrationPublicKey, canonicalEngineeringJson(body));
  return r;
}
export function registrationClosureMarker(evidence) {
  const r = evidence.finalEnvelope.record;
  if (r.kind === 'pre-registration-cancelled-v1')
    return {
      kind: r.kind,
      admissionId: r.id,
      claimIdentity: r.candidate.request.claimIdentity,
      invocation: r.candidate.request.invocation,
      tombstoneSha256: hash(canonicalEngineeringJson(r)),
      verifiedAt: r.verifiedAt,
    };
  return {
    kind: r.kind,
    admissionId: r.id,
    claimIdentity: r.readback.claimIdentity,
    invocation: r.readback.invocation,
    canonicalClosureSha256: r.canonicalClosure.canonicalClosureReceiptSha256,
    physicalEnvelopeSha256: r.physicalEnvelopeSha256,
    registryReceiptSha256: hash(canonicalEngineeringJson(r.readback)),
    verifiedAt: r.verifiedAt,
  };
}
export function registeredPreviousReady(task, evidence) {
  const r = evidence.finalEnvelope.record;
  if (
    !task ||
    task.id !== r.candidate.request.queueId ||
    task.devId !== r.candidate.input.devId ||
    task.project !== r.candidate.request.project ||
    task.queueGeneration !== r.candidate.request.generation ||
    !Array.isArray(task.attempts) ||
    task.attempts.length !== 0
  )
    return false;
  if (task.status === 'pending') return hash(JSON.stringify(task)) === evidence.priorTaskSha256;
  if (
    task.status !== 'cancelled' ||
    task.trackerQueueHold !== true ||
    !same(task.migrationRegistrationClosure, registrationClosureMarker(evidence))
  )
    return false;
  const original = { ...task, status: 'pending' };
  delete original.trackerQueueHold;
  delete original.migrationRegistrationClosure;
  return hash(JSON.stringify(original)) === evidence.priorTaskSha256;
}
export function retireRegisteredPrevious(task, evidence) {
  check(registeredPreviousReady(task, evidence));
  if (task.status === 'cancelled') return task;
  return {
    ...task,
    status: 'cancelled',
    trackerQueueHold: true,
    migrationRegistrationClosure: registrationClosureMarker(evidence),
  };
}

// A validated root-origin successor is the durable retired-registration proof;
// the same historical candidate must never hold a slot or be prepared again.
export function releasedRegistrationCandidate(records, candidate) {
  const proofs = records.filter(
    (p) => p.proof.predecessor?.registrationOnly?.finalEnvelope.record.id === candidate.admission.id,
  );
  if (!proofs.length) return false;
  check(
    proofs.length === 1 && same(proofs[0].proof.predecessor.registrationOnly.finalEnvelope.record.candidate, candidate),
  );
  return true;
}
