import {
  ENGINEERING_PROFILE,
  validDispatchedEngineeringFailure,
  ENGINEERING_DOCUMENT_BYTES,
  ENGINEERING_EVIDENCE_BYTES,
  supervisedExecutionPhase,
  supervisedExecutionIdentity,
  engineeringDescriptor,
  engineeringArtifactHash,
  validateEngineeringEffect,
  readEngineeringRoute,
  readEngineeringRecoveryManifest,
  validEngineeringLaunchAuthorization,
  verifyPoolMembership,
  verifyPoolTransition,
  validateDynamicLaneReceipts,
  dynamicPoolValue,
  parsePoolMarker,
  poolSha256,
  readRootMigrationFile,
  canonicalEngineeringJson,
  validateCandidateOrdinaryProfile,
  engineeringOrdinaryScopeDigest,
  remainingOriginBudget,
} from './src/common/index.mjs';
import { stopReviewRoute } from './supervised-review.mjs';
import { gateReady } from './supervised-gate-ready.mjs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { lstatSync, readFileSync } from 'node:fs';
import { createHash, sign, verify, createPublicKey, randomUUID } from 'node:crypto';
import { supervisedAdmission, supervisedIntent } from './supervised-admission.mjs';
import { loadDispatchEnrollment, dispatchScopeHash, writeOnce } from './supervised-broker.mjs';
import { readRegistrationFile, registrationContext } from './supervised-registration.mjs';
import { createOrdinaryTaskServiceReconciliation } from './task-service-reconciliation.mjs';
import { openReconciliationController } from './reconciliation-controller.mjs';
import { openTerminalReconciliationOutbox } from './terminal-reconciliation.mjs';
import { openSupervisedEvidence, supervisedEffectBinding } from './supervised-evidence.mjs';
import { loadSupervisedEnrollment } from './supervised-process-witness.mjs';
import { checkBoundedExecutorAdmission } from './bounded-executor-admission.mjs';
import { checkLaunchRoles } from './supervised-launcher.mjs';
import { pairSigningKey } from './supervised-pair.mjs';

const deny = () => {
  throw Error('Очередь supervisor удержана до сверки');
};
const exists = (path) => Boolean(lstatSync(path, { throwIfNoEntry: false }));
const checkerId = 'document-effect';
function immutable(directory, name, value, uid, limit = 32768) {
  try {
    writeOnce(directory, name, value);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  if (!same(readRegistrationFile(join(directory, name), uid, limit).data, value)) deny();
}

// A claimed task correctly disappears from the canonical queued list. The
// root consume permit is an independent proof for only this already-existing
// intent; it must never authorize reserve, submit or a different generation.
export function engineeringConsumedContinuation({
  baseActive,
  row,
  e,
  scopeHash,
  boot,
  receipt,
  permit,
  now = Date.now(),
}) {
  const r = e.request;
  return (
    baseActive === true &&
    row?.id === e.admission.id &&
    row.scope_hash === scopeHash &&
    row.queue === r.queueId &&
    row.generation === r.generation &&
    row.claim === r.claimIdentity &&
    row.invocation === r.invocation &&
    ['consumed', 'dispatch-intent'].includes(row.phase) &&
    row.stop === 0 &&
    receipt?.state === 'current' &&
    receipt.holder === 'ocworker' &&
    receipt.devId === e.devId &&
    receipt.project === r.project &&
    receipt.queueId === r.queueId &&
    receipt.generation === r.generation &&
    receipt.attempt === r.attempt &&
    receipt.claimIdentity === r.claimIdentity &&
    receipt.committedRev === r.expectedRev + 1 &&
    permit?.schema === 1 &&
    permit.scopeHash === scopeHash &&
    permit.boot === boot &&
    permit.managerInvocation === null &&
    permit.source === 'taskservice-authority' &&
    permit.purpose === 'consume' &&
    typeof permit.receiptSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(permit.receiptSha256) &&
    permit.launchAuthorization?.receiptSha256 === permit.receiptSha256 &&
    validEngineeringLaunchAuthorization(permit.launchAuthorization, e.admission.expiresAt, now)
  );
}

// Восстановление по сохранённой квитанции предшествует любой передаче доказательств.
export async function publishTerminalPair({
  protocol,
  intent,
  binding,
  controller,
  witness,
  active,
  readAck = () => null,
  saveAck = () => {},
}) {
  if (await protocol.readReceipt(intent)) return true;
  if (
    !active() ||
    !same(binding.start.claimIdentity, intent.claimIdentity) ||
    binding.fence !== intent.fence ||
    binding.completionId !== intent.completionId
  )
    deny();
  const digest = createHash('sha256')
    .update(JSON.stringify([intent, binding, controller, witness]))
    .digest('hex');
  const ack = readAck();
  if (ack) {
    if (ack.digest !== digest || !Number.isSafeInteger(ack.validUntil) || ack.validUntil <= Date.now()) deny();
    return true;
  }
  await protocol.publishEvidence(binding, 'controller', controller);
  if (!active()) deny();
  const result = await protocol.publishEvidence(binding, 'witness', witness);
  if (
    result.proof?.safeTerminal !== true ||
    result.proof?.noCompetingClaim !== true ||
    !Number.isSafeInteger(result.validUntil) ||
    result.validUntil <= Date.now()
  )
    return false;
  saveAck({ digest, validUntil: result.validUntil });
  return active();
}

export function terminalPacket({ binding, witness, pins, key, expectedInvocation, success, engineering }) {
  const { payload, signature } = witness;
  if (
    !verify(
      null,
      Buffer.from(payload),
      createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(pins.pairScope[16], 'base64') }),
      Buffer.from(signature, 'base64'),
    )
  )
    deny();
  const message = JSON.parse(payload);
  if (message.protocol !== 'ocw-ordinary-v1' || message.source !== 'witness') deny();
  const record = message.record;
  const { issuedAt, validUntil, outcome, invocation } = record;
  if (
    !same(record.binding, binding) ||
    invocation !== expectedInvocation ||
    !Number.isSafeInteger(issuedAt) ||
    !Number.isSafeInteger(validUntil) ||
    issuedAt > Date.now() ||
    validUntil <= Date.now() ||
    validUntil - issuedAt > 45000 ||
    (success ? outcome !== 'success' : !['partial', 'failed'].includes(outcome))
  )
    deny();
  if ((pins.pairScope.length === 19) !== Boolean(engineering)) deny();
  if (engineering) {
    const { request, devId, descriptor } = engineering;
    if (
      !same(pins.pairScope[18], request.engineeringScope) ||
      (engineering.dispatchedFailureNoResult === true && (success || engineering.dispatchedNoEffect !== true))
    )
      deny();
    if (success) {
      const effect = validateEngineeringEffect(request, devId, descriptor, record.artifact, record.effect);
      if (
        record.noIrreversibleEffect !== false ||
        record.requiredDelivery !== 'verified' ||
        record.acceptance !== 'verified' ||
        !same(record.acceptedCheck?.effect, effect) ||
        !same(record.acceptedCheck?.engineeringScope, request.engineeringScope) ||
        record.acceptedCheck.protocol !== 'ordinary-engineering-check-v1'
      )
        deny();
    } else if (
      record.noIrreversibleEffect !== true ||
      record.effect !== undefined ||
      record.safeRemainder !== true ||
      record.requiredDelivery !== 'none-pending' ||
      record.acceptance !== 'incomplete' ||
      ((engineering.dispatchedNoEffect !== true || engineering.dispatchedFailureNoResult === true) &&
        !same(record.artifact, { sourceCommit: request.engineeringScope.sourceCommit, changes: [] })) ||
      !same(record.remainder, {
        num: 1,
        criterion: pins.pairScope[13],
        reason: outcome === 'partial' ? 'handoff' : 'local-validation-failed',
      })
    )
      deny();
    if (!success && engineering.dispatchedNoEffect === true && engineering.dispatchedFailureNoResult !== true)
      engineeringArtifactHash(descriptor, record.artifact);
  }
  const text = JSON.stringify({
    protocol: 'ocw-ordinary-v1',
    source: 'controller',
    record: { binding, invocation, issuedAt, validUntil, outcome, released: true, exclusiveTerminal: true },
  });

  return {
    binding,
    witness,
    controller: { payload: text, signature: sign(null, Buffer.from(text), key).toString('base64') },
  };
}

// Protected root collection is the stop request in strict direct mode.
// No ordinary panel/CLI status mutation or operator DB edit may manufacture
// it. Root collection already made a native never-dispatched observation;
// the broker repeats the stop fence before control revocation.
export function engineeringStopRequested({ candidate, cancellation, e, scopeHash, currentBoot, descriptor }) {
  const dispatched = candidate.dispatchedNoEffect === true;
  const failure = candidate.dispatchedFailureNoResult === true;
  if (failure) {
    if (!validDispatchedEngineeringFailure(candidate, e)) deny();
  } else if (dispatched) engineeringArtifactHash(descriptor, candidate.artifact);
  if (
    e.request.profileId !== ENGINEERING_PROFILE ||
    candidate.action !== 'collect-stop' ||
    candidate.scopeHash !== scopeHash ||
    (dispatched
      ? !/^[a-f0-9]{32}$/.test(candidate.invocation ?? '') || !/^[1-9]\d*$/.test(String(candidate.pid))
      : candidate.invocation !== null || candidate.pid !== null) ||
    candidate.boot !== currentBoot ||
    candidate.recovery?.scopeHash !== scopeHash ||
    (!dispatched &&
      !same(candidate.artifact, { sourceCommit: e.request.engineeringScope.sourceCommit, changes: [] })) ||
    !same(cancellation, {
      schema: 1,
      scopeHash,
      boot: currentBoot,
      managerInvocation: dispatched ? candidate.invocation : null,
    })
  )
    deny();
  return true;
}

function terminalPreparation({ id, pins, e, root, protocol, intent, key, checkerId }) {
  return async (sealed) => {
    if (await protocol.readReceipt(sealed)) return true;
    const proof = openSupervisedEvidence(id, checkerId);
    const frame = proof.readHistoricalLaunch();
    const effectBinding = supervisedEffectBinding(loadSupervisedEnrollment(id, 'controller').enrollment, frame);
    const terminal = proof.readWitness(effectBinding),
      effect = proof.readEffectReceipt(effectBinding);
    const success = terminal?.phase === 'process-exited-success';
    if (
      !effect ||
      effect.kind !== (success ? 'accepted' : 'releasable') ||
      !Number.isSafeInteger(effect.reportId) ||
      effect.reportId <= 0 ||
      effect.fence !== sealed.fence ||
      (effect.completionId !== undefined && effect.completionId !== sealed.completionId) ||
      (!success && terminal?.phase !== 'definitive-process-failure')
    )
      deny();
    const binding = {
      principal: pins.pairScope[1],
      completionId: sealed.completionId,
      start: intent.receipt(),
      reportId: effect.reportId,
      fence: sealed.fence,
    };
    const activation = join(root, 'activation');
    immutable(activation, 'completion.json', binding, e.controllerUid);
    const witness = readRegistrationFile(
      join(root, 'operator', 'witness.json'),
      0,
      e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_EVIDENCE_BYTES : 32768,
    ).data;
    const engineering =
      e.request.profileId === ENGINEERING_PROFILE
        ? {
            request: e.request,
            devId: e.devId,
            descriptor: engineeringDescriptor({
              taskRef: e.ref,
              devId: e.devId,
              request: e.request,
              files: readRegistrationFile(
                join(root, 'documents.json'),
                0,
                e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_DOCUMENT_BYTES : 65536,
              ).data.documents.files.map((f) => f.path),
            }),
          }
        : undefined;
    const packet = terminalPacket({
      binding,
      witness,
      pins,
      key,
      expectedInvocation: e.request.invocation,
      success,
      engineering,
    });
    immutable(
      activation,
      'signed-pair.json',
      packet,
      e.controllerUid,
      e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_EVIDENCE_BYTES : 32768,
    );
    return publishTerminalPair({
      protocol,
      intent: sealed,
      ...packet,
      readAck: () =>
        exists(join(root, 'controller', 'evidence-ack.json'))
          ? readRegistrationFile(join(root, 'controller', 'evidence-ack.json'), e.controllerUid, 1024).data
          : null,
      saveAck: (ack) => immutable(join(root, 'controller'), 'evidence-ack.json', ack, e.controllerUid),
      active: () => !intent.read().stop && !exists(join(root, 'cancelled')),
    });
  };
}

export function selectSupervisedWork(tasks, lanes) {
  const selected = [],
    busy = new Set(),
    used = new Set();
  for (const task of tasks)
    if (task.status === 'running') {
      const attempt = task.attempts.at(-1);
      if (!attempt?.supervisedId) deny();
      busy.add(attempt.executorId);
      used.add(task.devId);
    }
  for (const task of tasks) {
    if (
      task.status !== 'pending' ||
      task.attempts.length ||
      task.cancelRequested ||
      task.trackerQueueHold ||
      used.has(task.devId)
    )
      continue;
    const lane = lanes.find((item) => !busy.has(item.executorId) && item.accepts(task));
    if (!lane) continue;
    selected.push({ lane, task });
    busy.add(lane.executorId);
    used.add(task.devId);
  }
  return selected;
}

// Root protected manifest adds a scope, not a second scheduler or an
// authorization by itself. Each member still needs its independently enrolled
// native roles, exact server registration and live signed readiness.
export function readDynamicSlotScope(slot, config, candidatePolicyFresh) {
  const { root, enrollment: e } = loadDispatchEnrollment(slot.id),
    scopeHash = dispatchScopeHash(e);
  if (
    scopeHash !== slot.scopeHash ||
    e.request.executorId !== slot.executorId ||
    e.request.profileId !== ENGINEERING_PROFILE ||
    !config.projects[e.request.project]
  )
    deny();
  const profileFile = join(root, 'ordinaryEngineering.json');
  const profile = readRegistrationFile(profileFile, 0, 65536);
  if (profile.hash !== slot.profileSha256) deny();
  const receipt = validateDynamicLaneReceipts({
    registration: readRegistrationFile(join(root, 'provisioner-registration.json'), 0, 65536).data,
    ready: readRegistrationFile(join(root, 'provisioner-ready.json'), 0, 65536).data,
    e,
    slot,
  });
  const candidate = readRegistrationFile(join(root, 'candidate.json'), 0, 1048576).data;
  const spec = readRegistrationFile(
    join(root, 'documents.json'),
    0,
    e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_DOCUMENT_BYTES : 65536,
  ).data;
  const i = candidate.input;
  if (
    candidate.schema !== 1 ||
    !same(candidate.admission, e.admission) ||
    !same(candidate.request, e.request) ||
    !same(candidate.profile, profile.data) ||
    poolSha256(canonicalEngineeringJson(candidate)) !== receipt.candidateSha256 ||
    i.taskRef !== e.ref ||
    i.devId !== e.devId ||
    i.queueId !== e.request.queueId ||
    i.project !== e.request.project ||
    i.generation !== e.request.generation ||
    i.attempt !== e.request.attempt ||
    i.expectedRev !== e.request.expectedRev ||
    i.executorId !== slot.executorId ||
    i.model !== spec.descriptor.model ||
    i.expiresAt !== e.admission.expiresAt ||
    !same(i.providerRoute, e.request.engineeringScope?.providerRoute) ||
    spec.descriptor.transport !== 'opencode'
  )
    deny();
  const laneProject = { ...config.projects[e.request.project], ordinaryEngineering: profile.data };
  // This private config view applies only to the exact candidate; the
  // global scheduler/model fallback map is never modified.
  const laneConfig = {
    ...config,
    ...(i.providerRoute
      ? {
          sybilFreeAdmission: {
            model: i.providerRoute.model,
            transport: i.providerRoute.transport,
            freeUntil: i.providerRoute.freeUntil,
          },
        }
      : { nvidiaUnlimitedAdmission: { model: i.model, transport: spec.descriptor.transport } }),
  };
  const p = validateCandidateOrdinaryProfile(profile.data, i);
  const descriptor = engineeringDescriptor({
    taskRef: e.ref,
    devId: e.devId,
    request: e.request,
    files: spec.documents.files.map((f) => f.path),
  });
  if (
    p.devId !== e.devId ||
    p.generation !== e.request.generation ||
    p.expectedRev !== e.request.expectedRev ||
    p.repository !== descriptor.repository ||
    p.sourceCommit !== descriptor.sourceCommit ||
    !same(p.files, descriptor.files) ||
    !same(p.providerRoute, descriptor.providerRoute) ||
    spec.scopeDigest !== engineeringOrdinaryScopeDigest(e.request.project, p) ||
    spec.scopeHash !== scopeHash
  )
    deny();
  const modelPolicyFresh = () => typeof candidatePolicyFresh === 'function' && candidatePolicyFresh(i) === true;
  return { e, scopeHash, profile: p, laneProject, laneConfig, modelPolicyFresh, retryBudget: i.retryBudget };
}
function protectedPoolKey() {
  const filename = '/etc/ocw-supervised/pool-signing.pub';
  if ((lstatSync(filename).mode & 0o7777) !== 0o444) deny();
  return createPublicKey(readRootMigrationFile(filename, 8192));
}
const poolHistoryDir = '/var/lib/ocw-supervised/pool-membership-history';
function archivedPool(version) {
  const path = join(poolHistoryDir, String(version) + '.json');
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if ((st.mode & 0o7777) !== 0o444) deny();
  return dynamicPoolValue(verifyPoolMembership(JSON.parse(readRootMigrationFile(path, 32768)), protectedPoolKey()));
}
function readPool(filename) {
  const { data } = readRegistrationFile(filename, 0, 32768);
  if (Array.isArray(data)) {
    if (
      data.length !== 2 ||
      new Set(data).size !== 2 ||
      data.some((x) => typeof x !== 'string' || !/^[a-f0-9]{32}$/.test(x))
    )
      deny();
    if (archivedPool(1)) deny(); // A pending signed transition is not permission to keep dispatching legacy.
    return { legacy: true, ids: data, value: JSON.stringify(data) };
  }
  const envelope = verifyPoolMembership(data, protectedPoolKey()),
    value = dynamicPoolValue(envelope);
  if (archivedPool(envelope.record.version) !== value || archivedPool(envelope.record.version + 1)) deny();
  return { legacy: false, envelope, ids: envelope.record.slots.map((s) => s.id), value };
}
function readPoolRetirement(id) {
  const path = '/var/lib/ocw-supervised/pool-retirements/' + id + '.json';
  const { data, hash } = readRegistrationFile(path, 0, 65536);
  if (poolSha256(readRootMigrationFile(path, 65536)) !== hash) deny();
  const { enrollment: e } = loadDispatchEnrollment(id);
  if (
    !same(
      Object.keys(data).sort(),
      'attempt,canonicalClosureSha256,claimIdentity,completionId,devId,executorId,generation,id,invocation,kind,physical,queueId,rootReleaseSha256,schema,scopeHash,verifiedAt'
        .split(',')
        .sort(),
    ) ||
    data.schema !== 1 ||
    data.id !== id ||
    data.scopeHash !== dispatchScopeHash(e) ||
    data.queueId !== e.request.queueId ||
    data.claimIdentity !== e.request.claimIdentity ||
    data.invocation !== e.request.invocation ||
    data.generation !== e.request.generation ||
    data.attempt !== e.request.attempt ||
    data.devId !== e.devId ||
    data.executorId !== e.request.executorId ||
    !['terminal', 'stopped', 'unused', 'never-admitted'].includes(data.kind) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(data.completionId ?? '') ||
    (['unused', 'never-admitted'].includes(data.kind) && data.completionId !== e.request.invocation) ||
    !/^[a-f0-9]{64}$/.test(data.canonicalClosureSha256 ?? '') ||
    !/^[a-f0-9]{64}$/.test(data.rootReleaseSha256 ?? '') ||
    data.physical !== 'released' ||
    !Number.isSafeInteger(data.verifiedAt) ||
    data.verifiedAt < 1 ||
    data.verifiedAt > Date.now()
  )
    deny();
  return { id, scopeHash: data.scopeHash, sha256: hash };
}
async function openLane(worker, id, controllerToken, slot, candidatePolicyFresh) {
  const { root, enrollment: e } = loadDispatchEnrollment(id);
  const r = e.request,
    scopeHash = dispatchScopeHash(e);
  const dynamic = slot ? readDynamicSlotScope(slot, worker.config, candidatePolicyFresh) : null;
  const source = worker.config.ordinaryTaskService;
  const { refPrefix, url } = source;
  const project = source.engineering ? r.project : source.project;
  const engineering = r.profileId === ENGINEERING_PROFILE;
  const laneChecker = engineering ? 'code-effect' : checkerId;
  if (
    process.getuid() !== e.controllerUid ||
    project !== r.project ||
    !(source.engineering ? source.projects.includes(project) : source.project === project) ||
    engineering !== (source.engineering === true) ||
    url !== e.taskServiceOrigin ||
    worker.tracker.ref(e.devId) !== e.ref
  )
    deny();
  const pins = readRegistrationFile(join(root, 'execution-pins.json'), 0, 65536).data;
  const spec = readRegistrationFile(
    join(root, 'documents.json'),
    0,
    e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_DOCUMENT_BYTES : 65536,
  ).data;
  if (engineering) {
    const descriptor = engineeringDescriptor({
      taskRef: e.ref,
      devId: e.devId,
      request: r,
      files: spec.documents.files.map((f) => f.path),
    });
    const profile = dynamic?.profile ?? worker.config.projects[project]?.ordinaryEngineering;
    if (
      !profile ||
      profile.repository !== descriptor.repository ||
      profile.sourceCommit !== descriptor.sourceCommit ||
      !same(profile.files, descriptor.files) ||
      !same(profile.providerRoute, descriptor.providerRoute) ||
      !same(pins.pairScope[18], r.engineeringScope) ||
      pins.protocols?.engineeringEffect !== 'git-branch-created-v1'
    )
      deny();
  }
  const roles = checkLaunchRoles(readRegistrationFile(join(root, 'launch-roles.json'), 0, 2048).data, {
    scopeHash,
    e,
    spec,
  });
  let custody = null;
  if (dynamic) {
    // Membership can reload in-place only when the systemd controller already
    // has the exact independently provisioned slot groups. No privilege change
    // or partial fallback on a new scope.
    const groups = process.getgroups();
    const pair = lstatSync(join(root, 'pair')),
      ready = lstatSync(join(root, 'gate-status'));
    const manifest = readRegistrationFile(join(root, 'engineering-route.json'), 0, 65536).data;
    const controllerGroups = [e.supervisorControlGid, e.witnessReadGid, roles.controlGid, pair.gid, ready.gid];
    const privateGroups = [...controllerGroups, spec.documents.runnerGid, manifest.semanticGid, manifest.testGid];
    const dedicatedUids = [e.runnerUid, spec.gateUid, manifest.semanticUid];
    const sharedUids = [e.controllerUid, e.witnessUid, roles.admissionUid, roles.operatorUid, roles.effectUid];
    if (
      !controllerGroups.every((g) => groups.includes(g)) ||
      new Set(privateGroups).size !== privateGroups.length ||
      new Set(dedicatedUids).size !== dedicatedUids.length ||
      dedicatedUids.some((u) => sharedUids.includes(u))
    )
      deny();
    custody = { privateGroups, dedicatedUids, sharedUids };
  }
  const engineeringReady = () => {
    if (!engineering) return true;
    if (dynamic && !dynamic.modelPolicyFresh()) return false;
    try {
      if (
        dynamic &&
        (lstatSync(join(root, 'readiness-renewal-hold.json'), { throwIfNoEntry: false }) ||
          readRegistrationFile(join(root, 'engineering-ready.json'), 0, 8192).data.record.validUntil - Date.now() <
            10000)
      )
        return false;
      readEngineeringRoute({
        root,
        scopeHash,
        e,
        roles: { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid },
        pins,
      });
      return true;
    } catch {
      return false;
    }
  };
  const key = pairSigningKey(pins, 15);
  const db = worker.store.db;
  const intent = supervisedIntent(db, scopeHash, e);
  const protocol = createOrdinaryTaskServiceReconciliation({
    url,
    token: controllerToken,
    project,
    refPrefix,
    executorId: r.executorId,
    profileId: r.profileId,
    admissionNote: r.note,
    ...(engineering && { engineeringRequest: r }),
  });
  const scope = {
    admissionId: id,
    devId: e.devId,
    project,
    checkerId: laneChecker,
    queueId: r.queueId,
    executorId: r.executorId,
    profileId: r.profileId,
    attempt: r.attempt,
    generation: r.generation,
  };
  const privateDir = join(root, 'controller');
  const st = lstatSync(privateDir);
  if (!st.isDirectory() || st.uid !== e.controllerUid || (st.mode & 0o7777) !== 0o700) deny();
  const outbox = openTerminalReconciliationOutbox(join(privateDir, 'outbox.db'));
  const controller = openReconciliationController({
    enabled: true,
    filename: join(privateDir, 'terminal.db'),
    scope,
    orderedControl: true,
    outbox,
    tracker: {
      ...protocol,
      revoke: async (receipt) => {
        const previous = await protocol.revoke(receipt, r.invocation, true);
        return previous.state === 'unknown' ? protocol.revoke(receipt, r.invocation) : previous;
      },
    },
    readWitness: (binding) => openSupervisedEvidence(id, laneChecker).readWitness(binding),
    readEffectReceipt: (binding) => openSupervisedEvidence(id, laneChecker).readEffectReceipt(binding),
    prepareDelivery: terminalPreparation({ id, pins, e, root, protocol, intent, key, checkerId: laneChecker }),
  });
  const api = supervisedAdmission(id, { db, worker, controller, controllerToken, refPrefix });
  const signer = await api.serveSigner();
  const permit = (purpose) => exists(join(root, 'supervisor', purpose + '-permit.json'));
  const baseActive = () =>
    !worker.stopping &&
    worker.supervisedRuntime?.membershipReady(id) === true &&
    !worker.store.paused() &&
    !worker.executorPaused(r.executorId) &&
    worker.sample.mode === 'normal' &&
    worker.directChannel.control.version() === e.taskServiceStateVersion;
  const active = () =>
    baseActive() &&
    (!engineering ||
      (!worker.syncError &&
        Number.isSafeInteger(worker.engineeringQueueCheckedAt) &&
        Date.now() - worker.engineeringQueueCheckedAt <= worker.config.queueOrderTtlMs));
  const continuing = () => {
    if (!engineering) return active();
    if (!baseActive() || !permit('dispatch')) return false;
    return engineeringConsumedContinuation({
      baseActive: true,
      row: intent.read(),
      e,
      scopeHash,
      boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
      receipt: intent.receipt(),
      permit: readRegistrationFile(join(root, 'supervisor', 'dispatch-permit.json'), 0, 16384).data,
    });
  };
  function matches(task) {
    return (
      task.id === r.queueId &&
      task.project === project &&
      task.devId === e.devId &&
      task.queueGeneration === r.generation
    );
  }
  // Presentation cache only. Never invoke a broker operation from snapshot:
  // inspect consumes an authenticated nonce and may durably record drainage.
  let phaseObservation = null;
  const phaseIdentity = {
    scopeId: id,
    queueId: r.queueId,
    devId: e.devId,
    generation: r.generation,
    attempt: r.attempt,
    executorId: r.executorId,
  };
  function capturePhase(task, physical, extra = {}) {
    const identity = supervisedExecutionIdentity(task);
    if (!matches(task) || !same(identity, phaseIdentity)) {
      phaseObservation = null;
      return;
    }
    phaseObservation = { identity, physical, observedAt: Date.now(), ...extra };
  }
  async function inspectPhysical(task) {
    phaseObservation = null; // errors must never leave a green prior observation
    const physical = (await api.inspect()).physical;
    capturePhase(task, physical);
    return physical;
  }
  async function settle(task, stopped = null) {
    const receipt = controller.committedReceipt() ?? stopped;
    if (!receipt) return;
    const physical = await inspectPhysical(task);
    if (physical.state !== 'released') {
      if (!permit('release')) return;
      if ((await api.release()).state !== 'released') deny();
    }
    const current = worker.store.get(task.id);
    if (!matches(current) || current.status !== 'running' || current.attempts.at(-1)?.supervisedId !== id) deny();
    const ok = receipt.status === 'review',
      at = Date.now();
    const attempt = {
      ...current.attempts.at(-1),
      finishedAt: at,
      outcome: receipt === stopped ? 'cancelled' : ok ? 'completed' : 'failed',
      terminalReceipt: receipt,
    };
    worker.store.update(task.id, {
      attempts: [attempt],
      status: attempt.outcome,
      finishedAt: at,
      cancelRequested: false,
      trackerQueueHold: true,
    });
  }
  async function withdraw(task) {
    const row = intent.read();
    if (row?.phase === 'withdrawn') return true;
    if (!row || row.receipt || !['reserve-intent', 'start-intent'].includes(row.phase)) return false;
    if (!(await api.withdraw())) return false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const latest = worker.store.get(task.id);
      if (!matches(latest) || !same(task, latest)) deny();
      if (
        db
          .prepare(
            "update supervised_intent set phase='withdrawn' where scope_hash=? and id=? and stop=1 and phase=? and receipt is null",
          )
          .run(scopeHash, id, row.phase).changes !== 1
      )
        deny();
      if (latest.status === 'running' && latest.attempts.at(-1)?.supervisedId === id) {
        const at = Date.now();
        worker.store.update(latest.id, {
          status: 'cancelled',
          finishedAt: at,
          cancelRequested: false,
          trackerQueueHold: true,
          attempts: [
            { ...latest.attempts.at(-1), finishedAt: at, outcome: 'cancelled', reason: 'withdrawn-before-start' },
          ],
        });
      } else if (latest.status === 'pending' && !latest.attempts.length)
        worker.store.update(latest.id, { trackerQueueHold: true, blockedReason: 'Предварительный резерв отозван' });
      db.exec('COMMIT');
      return true;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  async function stop(task) {
    phaseObservation = null;
    if (await withdraw(task)) return worker.store.get(task.id);
    const { physical, control } = await api.stop();
    capturePhase(task, physical, { stopRequested: true });
    if (engineering && control?.state === 'never-admitted') {
      // Only a canonical no-start fence can release a reservation after an
      // ambiguous start POST. Independent Root permit is mandatory.
      if (
        !same(control, {
          state: 'never-admitted',
          claimIdentity: r.claimIdentity,
          invocation: r.invocation,
          recordedAt: control.recordedAt,
        }) ||
        !Number.isSafeInteger(control.recordedAt) ||
        control.recordedAt <= 0 ||
        !permit('release')
      )
        return;
      if (physical.state !== 'released') {
        if (
          physical.state !== 'cancelled-reserved-held' ||
          physical.neverDispatched !== true ||
          (await api.release()).state !== 'released'
        )
          deny();
      }
      const row = intent.read();
      db.exec('BEGIN IMMEDIATE');
      try {
        const latest = worker.store.get(task.id);
        if (
          !matches(latest) ||
          latest.status !== 'running' ||
          latest.attempts.at(-1)?.supervisedId !== id ||
          row.phase !== 'start-intent' ||
          row.receipt ||
          row.stop !== 1
        )
          deny();
        if (
          db
            .prepare(
              "update supervised_intent set phase='never-admitted' where id=? and scope_hash=? and phase='start-intent' and stop=1 and receipt is null",
            )
            .run(id, scopeHash).changes !== 1
        )
          deny();
        const at = Date.now();
        worker.store.update(latest.id, {
          status: 'cancelled',
          finishedAt: at,
          cancelRequested: false,
          trackerQueueHold: true,
          attempts: [
            {
              ...latest.attempts.at(-1),
              finishedAt: at,
              outcome: 'cancelled',
              reason: 'canonical-never-admitted',
              noStartReceipt: control,
            },
          ],
        });
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return;
    }
    if (controller.committedReceipt()) return settle(task);
    const stopCandidateFile = join(root, 'operator', 'stop-artifact.json');
    const stopCandidate =
      engineering && exists(stopCandidateFile)
        ? readRegistrationFile(stopCandidateFile, 0, ENGINEERING_DOCUMENT_BYTES).data
        : null;
    const dispatchedNoEffect = stopCandidate?.dispatchedNoEffect === true;
    const dispatchedFailureNoResult = stopCandidate?.dispatchedFailureNoResult === true;
    if (dispatchedFailureNoResult && !validDispatchedEngineeringFailure(stopCandidate, e)) deny();
    // The dispatched route is allowed only with a Root collected exact local
    // artifact and a separate independent no-external-effect witness.
    if (
      engineering &&
      physical.state !== 'released' &&
      !(physical.state === 'cancelled-reserved-held' && physical.neverDispatched === true) &&
      !(dispatchedNoEffect && physical.state === 'drained-held' && physical.drained === true)
    )
      return;
    let outcome = physical.state === 'released' ? await protocol.revoke(intent.receipt(), r.invocation, true) : control;
    if (outcome?.state === 'stop-pending') {
      if (
        !(physical.state === 'cancelled-reserved-held' && physical.neverDispatched === true) &&
        !(physical.state === 'drained-held' && physical.drained === true)
      )
        return;
      const route = stopReviewRoute(root);
      const prior = route !== 'remainder';
      if (engineering && prior) return;
      const ticket = join(root, 'operator', prior ? 'fence.json' : 'stop-fence.json');
      if (!exists(ticket)) return;
      const request = readRegistrationFile(ticket, 0, 4096).data;
      const start = intent.receipt(),
        fence = await protocol.readFence(start);
      if (
        !fence ||
        request.scopeHash !== scopeHash ||
        request.fence !== fence ||
        !Number.isSafeInteger(request.reportId) ||
        request.reportId <= 0
      )
        deny();
      const activation = join(root, 'activation'),
        name = 'stop-completion.json';
      const prevPath = join(activation, route === 'sealed' ? 'completion.json' : name);
      const previous = exists(prevPath) ? readRegistrationFile(prevPath, e.controllerUid, 8192).data : null;
      const binding = previous ?? {
        principal: pins.pairScope[1],
        start,
        fence,
        reportId: request.reportId,
        completionId: engineering && request.completionId !== undefined ? request.completionId : randomUUID(),
      };
      if (
        (engineering &&
          request.completionId !== undefined &&
          (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.completionId) ||
            binding.completionId !== request.completionId)) ||
        !same(binding, {
          principal: pins.pairScope[1],
          start,
          fence,
          reportId: request.reportId,
          completionId: binding.completionId,
        })
      )
        deny();
      immutable(activation, name, binding, e.controllerUid);
      const path = join(root, 'operator', prior ? 'witness.json' : 'stop.json');
      if (!exists(path)) return;
      const witness = readRegistrationFile(
        path,
        0,
        e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_EVIDENCE_BYTES : 32768,
      ).data;
      const success =
        prior && readRegistrationFile(join(root, 'operator', 'effect.json'), 0, 8192).data.kind === 'accepted';
      if (route === 'checked' && !success) deny();
      const packet = terminalPacket({
        binding,
        witness,
        pins,
        key,
        expectedInvocation: r.invocation,
        success,
        ...(engineering && {
          engineering: {
            request: r,
            devId: e.devId,
            dispatchedNoEffect,
            dispatchedFailureNoResult,
            descriptor: engineeringDescriptor({
              taskRef: e.ref,
              devId: e.devId,
              request: r,
              files: spec.documents.files.map((f) => f.path),
            }),
          },
        }),
      });
      immutable(
        activation,
        'signed-pair.json',
        packet,
        e.controllerUid,
        e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_EVIDENCE_BYTES : 32768,
      );
      for (const source of ['controller', 'witness']) {
        outcome = await api.publishStopEvidence(packet.binding, source, packet[source]);
        if (outcome.state === 'stopped') break;
        if (outcome.state !== 'stop-pending') deny();
      }
    }
    if (!['revoked', 'stopped'].includes(outcome?.state)) return;
    if (outcome.state === 'revoked' && physical.state !== 'released' && physical.neverDispatched !== true) deny();
    await settle(task, outcome);
  }
  return {
    id,
    e,
    dynamic: !!dynamic,
    custody,
    executorId: r.executorId,
    model: spec.descriptor.model,
    provider: spec.descriptor.model.split('/')[0],
    engineeringReady,
    matches,
    executionPhase: (task) => supervisedExecutionPhase(task, phaseObservation),
    accepts: (task) =>
      matches(task) &&
      active() &&
      !intent.read() &&
      (!engineering ||
        (worker.engineeringMigration?.allows(task) === true &&
          worker.supervisedRuntime?.engineeringDeliveryReady?.(id))),
    async submit(task) {
      const { spec: current } = registrationContext(id);
      if (!same(spec, current) || !active() || !worker.boundedReviewHistoryClear(task)) deny();
      if (
        engineering &&
        (worker.engineeringMigration?.allows(task) !== true ||
          !worker.supervisedRuntime?.engineeringDeliveryReady?.(id))
      )
        deny();
      const row = (await worker.tracker.request('GET', 'tasks/' + task.devId)).task;
      if (engineering && worker.engineeringMigration?.allows(task, row) !== true) deny();
      if (
        dynamic &&
        !same(dynamic.retryBudget, remainingOriginBudget(worker.engineeringMigration.records(), task.id) ?? undefined)
      )
        deny();
      const { executorId, model, transport } = spec.descriptor;
      const input = {
        config: dynamic?.laneConfig ?? worker.config,
        project: dynamic?.laneProject ?? worker.config.projects[project],
        task,
        row,
        ...(dynamic?.retryBudget !== undefined && { retryBudget: dynamic.retryBudget }),
        executor: { id: executorId, model, transport, enabled: true, ready: true, busy: false },
        grant: {
          version: 1,
          executorId,
          model,
          transport,
          scopeDigest: spec.scopeDigest,
          queueId: r.queueId,
          devId: e.devId,
          project,
          generation: r.generation,
          trackerRev: r.expectedRev,
          expiresAt: e.admission.expiresAt,
        },
      };
      const policy = checkBoundedExecutorAdmission({ ...input, now: Date.now() });
      if (!policy.ok || !same(policy, readRegistrationFile(join(root, 'gate-policy.json'), 0, 4096).data)) deny();
      if (!(await gateReady(id)) || !active()) deny();
      if (dynamic) await api.initialNormal(() => active() && !intent.read() && engineeringReady());
      await api.submit(input);
    },
    async recoverPending(tasks) {
      if (intent.read()?.phase !== 'reserve-intent') return;
      const task = tasks.find(matches);
      if (task?.status !== 'running' && task) await withdraw(task);
    },
    async reconcile(task) {
      phaseObservation = null;
      const row = intent.read();
      if (!row || !matches(task)) deny();
      if (row.phase === 'reserve-intent' || row.phase === 'start-intent') {
        if (await withdraw(task)) return;
      }
      let rootStop = false;
      const stopArtifact = join(root, 'operator', 'stop-artifact.json');
      if (engineering && exists(stopArtifact)) {
        const candidate = readRegistrationFile(stopArtifact, 0, ENGINEERING_DOCUMENT_BYTES).data;
        rootStop = engineeringStopRequested({
          candidate,
          e,
          scopeHash,
          currentBoot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
          cancellation: readRegistrationFile(join(root, 'cancelled'), 0, 4096).data,
          descriptor: engineeringDescriptor({
            taskRef: e.ref,
            devId: e.devId,
            request: r,
            files: spec.documents.files.map((f) => f.path),
          }),
        });
        readEngineeringRecoveryManifest({
          root,
          scopeHash,
          e,
          pins,
          recovery: candidate.recovery,
          roles: { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid },
        });
      }
      if (
        rootStop ||
        row.stop ||
        task.cancelRequested ||
        controller.status().state === 'stopping' ||
        controller.status().reason === 'ordered-revoked'
      ) {
        return stop(task);
      }
      const lifecycleHold = join(root, 'operator', 'lifecycle-hold.json');
      if (engineering && exists(lifecycleHold)) {
        if (controller.committedReceipt()) return settle(task);
        const held = readRegistrationFile(lifecycleHold, 0, 8192).data;
        if (
          held.schema !== 1 ||
          held.id !== id ||
          held.scopeHash !== scopeHash ||
          held.claimIdentity !== r.claimIdentity ||
          held.invocation !== r.invocation ||
          typeof held.reason !== 'string'
        )
          deny();
        const reasons = {
          'objective-semantic-check-failed-or-unverified':
            'Объективная проверка не пройдена или не подтверждена; выпуск остановлен',
          'native-process-failure-needs-no-effect-recovery':
            'Процесс завершился со сбоем; требуется независимая сверка отсутствия эффекта',
          'git-effect-unknown-or-unverified': 'Эффект Git не подтверждён; повторная отправка запрещена',
          'native-artifact-invalid-or-unverified': 'Результат модели не подтверждён; выпуск остановлен',
          'objective-auto-approval-policy-not-enrolled': 'Требуется подтверждённая объективная политика приёмки',
          'consumed-admission-expired-before-dispatch': 'Допуск истёк до физического запуска; требуется сверка',
          'consumed-short-launch-authorization-expired': 'Короткий допуск физического запуска истёк; требуется сверка',
        };
        capturePhase(task, null, { lifecycleHeld: true });
        worker.error = reasons[held.reason] ?? 'Инженерная приёмка удержана до независимой сверки';
        return;
      }
      if (row.phase === 'consumed') {
        if (!continuing() || !permit('dispatch')) return;
        if (engineering) {
          const p = readRegistrationFile(join(root, 'supervisor', 'dispatch-permit.json'), 0, 16384).data;
          if (
            p.launchAuthorization
              ? !validEngineeringLaunchAuthorization(p.launchAuthorization, e.admission.expiresAt)
              : e.admission.expiresAt - Date.now() > 120000
          )
            return;
        }
        await api.dispatch();
      }
      if (intent.read().phase === 'dispatch-intent' && !exists(join(root, 'activation/registered.json'))) {
        if (!continuing()) return;
        await api.register();
      }
      if (!['registered', 'dispatch-intent'].includes(intent.read().phase)) return;
      const state = await inspectPhysical(task);
      if (state.state === 'dispatched') return;
      if (state.state !== 'released') {
        const result = await api.reconcile();
        if (result.state === 'stopping' || result.reason === 'ordered-revoked') return stop(task);
      }
      await settle(task);
    },
    stop,
    close() {
      signer.close();
      controller.close();
      outbox.close();
    },
  };
}

export async function openSupervisedRuntime(worker, filename, { candidatePolicyFresh, poolLedger } = {}) {
  const { store, config } = worker;
  const marker = store.db.prepare("select value from settings where key='supervised-pool'").get();
  if (filename === undefined) {
    if (marker) deny();
    return null;
  }
  if (
    filename !== '/var/lib/ocw-supervised/pool.json' ||
    !worker.directChannel ||
    !config.strictDirectPanel ||
    !config.ordinaryTaskService ||
    config.ordinaryTaskService.observeOnly ||
    !process.env.CREDENTIALS_DIRECTORY
  )
    deny();
  const controllerToken = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'controller-token'), 'utf8').trim();
  if (!/^ocw_[A-Za-z0-9_-]{43}$/.test(controllerToken)) deny();
  if (
    !poolLedger ||
    typeof poolLedger.marker !== 'function' ||
    typeof poolLedger.history !== 'function' ||
    typeof poolLedger.commit !== 'function'
  )
    deny();
  const ledger = poolLedger;
  const markerValue = () => ledger.marker();
  let lanes = [],
    poolHold = null,
    dynamic = false,
    loadedValue = null;
  const history = () => ledger.history();
  function priorState(value) {
    const p = parsePoolMarker(value),
      records = history();
    if (value !== undefined && p.version > 0) {
      const current = verifyPoolMembership(JSON.parse(value), protectedPoolKey());
      if (
        records.length !== p.version ||
        records.at(-1)?.version !== p.version ||
        records.at(-1)?.digest !== poolSha256(value) ||
        records.at(-1)?.manifest !== value
      )
        deny();
      let priorDigest, priorManifest;
      for (const [index, row] of records.entries()) {
        const signed = verifyPoolMembership(JSON.parse(row.manifest), protectedPoolKey());
        if (
          row.version !== index + 1 ||
          signed.record.version !== row.version ||
          poolSha256(row.manifest) !== row.digest ||
          archivedPool(row.version) !== row.manifest ||
          signed.record.previousSha256 !== row.previous_digest ||
          poolSha256(row.previous_value ?? '') !== row.previous_digest ||
          (index > 0 && (signed.record.previousSha256 !== priorDigest || row.previous_value !== priorManifest))
        )
          deny();
        priorDigest = row.digest;
        priorManifest = row.manifest;
      }
      return { ...p, envelope: current, records };
    }
    if (records.length) deny(); // A marker rollback cannot revive a retired scope.
    return { ...p, records };
  }
  function validateLanes(next) {
    if (
      next.length > 2 ||
      new Set(next.map((l) => l.e.runnerUid)).size !== next.length ||
      new Set(next.map((l) => l.e.devId)).size !== next.length ||
      new Set(next.map((l) => l.executorId)).size !== next.length
    )
      deny();
    if (next.some((l) => l.dynamic)) {
      if (next.some((l) => !l.custody)) deny();
      const groups = next.flatMap((l) => l.custody.privateGroups),
        dedicated = next.flatMap((l) => l.custody.dedicatedUids),
        shared = next.flatMap((l) => l.custody.sharedUids);
      if (
        new Set(groups).size !== groups.length ||
        new Set(dedicated).size !== dedicated.length ||
        dedicated.some((u) => shared.includes(u))
      )
        deny();
    }
  }
  const stageLanes = async (ids, slots) => {
    const staged = [];
    try {
      const next = [];
      for (const id of ids) {
        const old = lanes.find((l) => l.id === id);
        if (old) {
          // A legacy member must be separately opened from a protected profile
          // when converting to the versioned format; no implicit relabel.
          if (slots?.find((s) => s.id === id) && !old.dynamic) deny();
          next.push(old);
        } else {
          const lane = await openLane(
            worker,
            id,
            controllerToken,
            slots?.find((s) => s.id === id),
            candidatePolicyFresh,
          );
          staged.push(lane);
          next.push(lane);
        }
      }
      validateLanes(next);
      return { staged, next };
    } catch (error) {
      for (const lane of staged) lane.close();
      throw error;
    }
  };
  function localRunning() {
    return store
      .list()
      .filter((t) => t.status === 'running')
      .map((t) => t.attempts.at(-1)?.supervisedId);
  }
  async function establish(pool, previous) {
    const prior = priorState(previous);
    let transition = null;
    if (pool.legacy) {
      if (prior.version || (previous !== undefined && pool.value !== previous)) deny();
    } else {
      if (!config.ordinaryTaskService.engineering) deny();
      if (pool.value !== previous) {
        const retiredEver = prior.records.flatMap((row) => JSON.parse(row.manifest).record.retired.map((s) => s.id));
        transition = verifyPoolTransition({
          previous,
          next: pool.envelope,
          retiredEver,
          scopeOf: (id) => dispatchScopeHash(loadDispatchEnrollment(id).enrollment),
          readRetirement: readPoolRetirement,
          localRunning: localRunning(),
        });
      }
    }
    const slots = pool.legacy ? undefined : pool.envelope.record.slots;
    const { staged, next } = await stageLanes(pool.ids, slots);
    try {
      // No new lane may be activated by an incomplete root publish. Re-read
      // the exact signed manifest after all native enrollments opened.
      if (readPool(filename).value !== pool.value || localRunning().some((id) => !pool.ids.includes(id))) deny();
      if (pool.value !== previous) ledger.commit({ previous, pool, transition, localRunning });
    } catch (error) {
      for (const lane of staged) lane.close();
      throw error;
    }
    const removed = lanes.filter((l) => !next.includes(l));
    lanes = next;
    dynamic = !pool.legacy;
    for (const lane of removed) lane.close();
    loadedValue = pool.value;
    poolHold = null;
  }
  // Recover the durable membership for reconciliation ONLY if a newer
  // publication is invalid/incomplete. Never dispatch against a stale manifest.
  async function recoverPrior(previous) {
    if (lanes.length || previous === undefined) return;
    const prior = priorState(previous);
    const recovered = [];
    for (const id of prior.ids) {
      try {
        recovered.push(
          await openLane(
            worker,
            id,
            controllerToken,
            prior.slots.find((s) => s.id === id),
            candidatePolicyFresh,
          ),
        );
      } catch {
        /* one bad scope cannot erase another reconciler */
      }
    }
    try {
      validateLanes(recovered);
    } catch (error) {
      for (const lane of recovered) lane.close();
      throw error;
    }
    lanes = recovered;
    dynamic = prior.version > 0;
  }
  async function reload() {
    const previous = markerValue();
    try {
      const pool = readPool(filename);
      if (
        !poolHold &&
        loadedValue === pool.value &&
        pool.value === previous &&
        lanes.length === pool.ids.length &&
        same(
          lanes.map((l) => l.id),
          pool.ids,
        )
      )
        return;
      await establish(pool, previous);
    } catch {
      poolHold = 'Защищённый состав исполнителей удержан до сверки';
      try {
        await recoverPrior(previous);
      } catch {
        /* status remains readable; no dispatch */
      }
    }
  }
  await reload();
  if (poolHold && !config.ordinaryTaskService.engineering) {
    for (const lane of lanes) lane.close();
    deny();
  }
  const find = (task) => {
    const lane = lanes.find((l) => l.id === task.attempts.at(-1)?.supervisedId && l.matches(task));
    if (!lane) deny();
    return lane;
  };
  return {
    // Exact adapter binary and independent signed readiness are required.
    // Scope enrollment or local candidate generation alone grants no launch.
    membershipReady: (id) => !poolHold && lanes.some((l) => l.id === id),
    engineeringDeliveryReady: (id) => !poolHold && lanes.find((l) => l.id === id)?.engineeringReady() === true,
    waitingFit(task) {
      if (poolHold) return { provider: null, model: null, reason: poolHold, eligibleExecutorIds: [] };
      const lane = lanes.find((item) => item.matches(task));
      if (config.ordinaryTaskService.engineering && worker.engineeringMigration?.allows(task) !== true)
        return {
          provider: null,
          model: null,
          reason: 'Инженерная очередь удержана до сверки миграции',
          eligibleExecutorIds: [],
        };
      if (config.ordinaryTaskService.engineering && (!lane || !lane.engineeringReady()))
        return {
          provider: null,
          model: null,
          reason: 'Инженерный delivery checker не подтверждён',
          eligibleExecutorIds: [],
        };
      return {
        provider: lane?.provider ?? null,
        model: lane?.model ?? null,
        reason: lane ? null : 'Нет зарегистрированного допуска',
        eligibleExecutorIds: lane ? [lane.executorId] : [],
      };
    },
    // Fixed executor identities stay visible in status even when a dynamic
    // slot is empty/held. Empty membership is never route readiness.
    has: (id) => (dynamic || poolHold ? ['main', 'freellmapi'].includes(id) : lanes.some((l) => l.executorId === id)),
    provider: (id) => lanes.find((l) => l.executorId === id)?.provider,
    async tick() {
      await reload();
      const tasks = store.list();
      const active = tasks.filter((t) => t.status === 'running');
      const work =
        !poolHold &&
        worker.sample.mode === 'normal' &&
        worker.normalSince &&
        Date.now() - worker.normalSince >= config.settleMs
          ? selectSupervisedWork(tasks, lanes)
          : [];
      const results = await Promise.allSettled([
        ...lanes.map((lane) => lane.recoverPending(tasks)),
        ...active.map(async (task) => {
          const lane = lanes.find((l) => l.id === task.attempts.at(-1)?.supervisedId && l.matches(task));
          if (!lane) {
            if (!poolHold) deny();
            return;
          }
          return lane.reconcile(task);
        }),
        ...work.map(({ lane, task }) => lane.submit(task)),
      ]);
      if (results.some((r) => r.status === 'rejected')) worker.error ??= 'Очередь supervisor удержана до сверки';
      if (poolHold) worker.error = poolHold;
    },
    executionPhase(task) {
      // A stale/invalid pool cannot supply public positive activity. The
      // exact local reservation remains visible as unknown.
      const lane = !poolHold && lanes.find((l) => l.id === task.attempts.at(-1)?.supervisedId && l.matches(task));
      return lane ? lane.executionPhase(task) : supervisedExecutionPhase(task, null);
    },
    reconcile: (task) => find(task).reconcile(task),
    stop: (task) => find(task).stop(task),
    close() {
      for (const lane of lanes) lane.close();
    },
  };
}
