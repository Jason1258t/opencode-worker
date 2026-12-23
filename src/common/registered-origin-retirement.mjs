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
export function validateRegisteredOriginRetirement(evidence, old, refPrefix) {
  check(
    exact(
      evidence,
      'schema,kind,priorTaskSha256,finalEnvelope,physicalBytesBase64,poolPublicKey,registrationPublicKey',
    ) &&
      evidence.schema === 1 &&
      evidence.kind === 'registered-never-native-v1' &&
      evidence.priorTaskSha256 === old.taskSha256,
  );
  const r = signedEnvelope(evidence.finalEnvelope, evidence.poolPublicKey);
  check(
    exact(
      r,
      'schema,kind,id,candidate,registration,physicalEnvelope,physicalEnvelopeSha256,canonicalClosure,releaseRequest,releaseReceipt,readback,verifiedAt',
    ) &&
      r.schema === 1 &&
      r.kind === 'registered-never-native-released-v1' &&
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
      'schema,kind,id,scopeHash,queueId,devId,generation,attempt,claimIdentity,invocation,executorId,planSha256,poolSha256,controlStateVersion,controlEpoch,brokerCounts,localTaskStatus,attempts,nativePathsAbsent,draftUnitSha256,unitBefore,unitAfter,physical,verifiedAt',
    ) &&
      p.schema === 1 &&
      p.kind === 'never-native-enrolled' &&
      p.id === r.id &&
      hex(p.scopeHash) &&
      hex(p.planSha256) &&
      hex(p.poolSha256) &&
      hex(p.draftUnitSha256) &&
      p.queueId === old.queueId &&
      p.devId === old.devId &&
      p.generation === old.generation &&
      p.attempt === 1 &&
      uuid(p.claimIdentity) &&
      uuid(p.invocation) &&
      p.localTaskStatus === 'pending' &&
      p.attempts === 0 &&
      p.nativePathsAbsent === true &&
      p.physical === 'released' &&
      exact(p.brokerCounts, brokerKeys) &&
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
      }) &&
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
      reg.state === 'registered' &&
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
  return {
    kind: 'registered-never-native-released-v1',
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
    task.id !== r.readback.queueId ||
    task.devId !== r.canonicalClosure.taskId ||
    task.project !== r.canonicalClosure.verifiedRequest.project ||
    task.queueGeneration !== r.readback.generation ||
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
