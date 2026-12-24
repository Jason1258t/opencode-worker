import { verifyTrustedEngineeringReceipt } from './src/delivery/index.mjs';
import {
  ENGINEERING_PROFILE,
  validDispatchedEngineeringFailure,
  ENGINEERING_EVIDENCE_BYTES,
  engineeringDescriptor,
  engineeringArtifactHash,
  readEngineeringCandidate,
  validateEngineeringEffect,
  readEngineeringRoute,
  readEngineeringRecoveryManifest,
} from './src/common/index.mjs';
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { constants, openSync, fstatSync, readSync, closeSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { fileURLToPath } from 'node:url';
import { verifyPilotArtifact } from './pilot-workspace.mjs';
import { readSupervisedReleaseObservation, writeOnce } from './supervised-broker.mjs';
import { registrationArchive, readRegistrationFile } from './supervised-registration.mjs';
import { checkLaunchRoles } from './supervised-launcher.mjs';
import { pairSigningKey } from './supervised-pair.mjs';
import { supervisedEffectBinding, validateSupervisedEffect } from './supervised-evidence.mjs';
import { terminalIntent } from './terminal-reconciliation.mjs';

const deny = () => {
  throw Error('Проверка результата удержана');
};
const hash = (x) => createHash('sha256').update(x).digest('hex');
const json = (x) => JSON.stringify(x);
const bytes = (x) => Buffer.from(json(x));
const keyAt = (p, i) => createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(p[i], 'base64') });
function directory(path, uid, mode) {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o7777) !== mode) deny();
}
export function stopReviewRoute(root, present = (path) => Boolean(lstatSync(path, { throwIfNoEntry: false }))) {
  if (present(join(root, 'activation/completion.json'))) return 'sealed';
  if (present(join(root, 'operator/check.json'))) return 'checked';
  return 'remainder';
}
export function reviewPrefix(cancelled, prior, action, read, checked = false) {
  if (checked) {
    if (!cancelled || prior || !['effect', 'witness'].includes(action)) deny();
    return 'operator/';
  }
  if (prior) {
    const original = read('activation/completion');
    const stop = read('activation/stop-completion');
    if (!cancelled || !same(original, stop) || !['approve', 'witness'].includes(action)) deny();
  }
  return cancelled && !prior ? 'operator/stop-' : 'operator/';
}
export async function inspectReview(work, d) {
  directory(work, d.runnerUid, 0o700);
  const artifact = await verifyPilotArtifact(
    { workspace: join(work, 'review'), inputs: new Map(d.files.map((f) => [f.path, f.sha256])) },
    'review.md',
    { maxLines: 60 },
  );
  const fd = openSync(
    join(work, 'ordinary-docs-review.md'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = fstatSync(fd),
      buf = Buffer.alloc(16385);
    if (
      !st.isFile() ||
      st.uid !== d.runnerUid ||
      st.nlink !== 1 ||
      st.size !== artifact.bytes ||
      readSync(fd, buf) !== artifact.bytes ||
      hash(buf.subarray(0, st.size)) !== artifact.sha256
    )
      deny();
    return { sourceCommit: d.sourceCommit, changes: [artifact] };
  } finally {
    closeSync(fd);
  }
}

export function reviewScope(p, request, artifact, reportId, engineering) {
  const [, , , devId, project, branch, queueId, generation, attempt, baseRev, invocation, commit, pinned, criterion] =
    p;
  if (
    !Number.isSafeInteger(reportId) ||
    reportId <= 0 ||
    !same(
      [project, branch, queueId, generation, attempt, baseRev, invocation],
      [
        request.project,
        request.branch,
        request.queueId,
        request.generation,
        request.attempt,
        request.expectedRev,
        request.invocation,
      ],
    ) ||
    artifact.sourceCommit !== commit ||
    pinned !== null ||
    !criterion ||
    !Array.isArray(artifact.changes)
  )
    deny();
  const receipt = {
    schema: 1,
    state: 'current',
    holder: 'ocworker',
    devId,
    project,
    queueId,
    generation,
    attempt,
    claimIdentity: request.claimIdentity,
    committedRev: baseRev + 1,
  };
  if (request.profileId === ENGINEERING_PROFILE) {
    if (!engineering || !same(p[18], request.engineeringScope)) deny();
    validateEngineeringEffect(request, devId, engineering.descriptor, artifact, engineering.effect);
  } else if (engineering) deny();
  return {
    protocol: engineering ? 'ordinary-engineering-check-v1' : 'ordinary-check-fixture-v1',
    receipt,
    invocation,
    reportId,
    commit,
    artifact: hash(bytes(artifact)),
    num: 1,
    criterion,
    ...(engineering && { engineeringScope: request.engineeringScope, effect: engineering.effect }),
  };
}
export function counterData(p, scope) {
  return bytes(['ordinary-operator-v1', p[2], p[1], p[5], scope]);
}
export function checkCounter(p, expected, decision, now = Date.now()) {
  const { scope, operatorSignature } = decision;
  const { issuedAt, validUntil, ...binding } = scope;
  if (
    !same(binding, expected) ||
    !Number.isSafeInteger(issuedAt) ||
    issuedAt > now ||
    !Number.isSafeInteger(validUntil) ||
    validUntil <= now ||
    validUntil - issuedAt >
      (binding.protocol === 'ordinary-remainder-v1'
        ? 45000
        : binding.protocol === 'ordinary-engineering-check-v1'
          ? 90000
          : 10000) ||
    !verify(null, counterData(p, scope), keyAt(p, 14), Buffer.from(operatorSignature, 'base64'))
  )
    deny();
  return scope;
}
export function envelope(record, key, source = 'witness') {
  const payload = json({ protocol: 'ocw-ordinary-v1', source, record });
  return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
}

// Only the physical never-dispatched route is supported here. The broker
// proves the cancellation marker, inactive exact unit, no PID/cgroup/job and
// unchanged root ledger on both sides of observation. No arbitrary failed
// engineering candidate is eligible for this shortcut.
export function neverDispatchedArtifact(observation, scopeHash, sourceCommit) {
  if (
    observation.scopeHash !== scopeHash ||
    observation.purpose !== 'unused-revocation' ||
    observation.managerInvocation !== null ||
    observation.saved?.state !== 'reserved' ||
    observation.saved.manager !== null ||
    observation.saved.pid !== null ||
    observation.saved.stop_ack !== 0
  )
    deny();
  return {
    action: 'collect-stop',
    scopeHash,
    invocation: null,
    boot: observation.boot,
    pid: null,
    artifact: { sourceCommit, changes: [] },
  };
}

export function engineeringStopRemainder({ e, p, candidate, decision, fence, binding, descriptor }) {
  const r = e.request,
    artifact = candidate.artifact;
  const dispatched = candidate.dispatchedNoEffect === true;
  const failure = candidate.dispatchedFailureNoResult === true;
  if (failure) {
    if (!validDispatchedEngineeringFailure(candidate, e)) deny();
  } else if (dispatched) engineeringArtifactHash(descriptor, artifact);
  const expectedStart = {
    schema: 1,
    state: 'current',
    holder: 'ocworker',
    devId: e.devId,
    project: r.project,
    queueId: r.queueId,
    generation: r.generation,
    attempt: r.attempt,
    claimIdentity: r.claimIdentity,
    committedRev: r.expectedRev + 1,
  };
  if (
    r.profileId !== ENGINEERING_PROFILE ||
    !same(p[18], r.engineeringScope) ||
    (!dispatched && !same(artifact, { sourceCommit: r.engineeringScope.sourceCommit, changes: [] })) ||
    candidate.action !== 'collect-stop' ||
    (dispatched
      ? !/^[a-f0-9]{32}$/.test(candidate.invocation ?? '') || !/^[1-9]\d*$/.test(String(candidate.pid))
      : candidate.invocation !== null || candidate.pid !== null) ||
    decision.scopeHash !== candidate.scopeHash ||
    decision.approvedDigest !== hash(bytes(artifact)) ||
    decision.deliveryVerified !== true ||
    decision.noIrreversibleEffect !== true ||
    decision.safeRemainder !== true ||
    fence.scopeHash !== candidate.scopeHash ||
    fence.reportId !== decision.reportId ||
    !Number.isSafeInteger(decision.reportId) ||
    decision.reportId < 1 ||
    !same(binding, {
      principal: p[1],
      start: expectedStart,
      reportId: decision.reportId,
      fence: fence.fence,
      completionId: binding.completionId,
    })
  )
    deny();
  terminalIntent(expectedStart, fence.fence, binding.completionId);
  return {
    protocol: 'ordinary-remainder-v1',
    engineeringScope: r.engineeringScope,
    binding,
    invocation: r.invocation,
    commit: r.engineeringScope.sourceCommit,
    artifact: hash(bytes(artifact)),
    outcome: 'failed',
    remainder: { num: 1, criterion: p[13], reason: 'local-validation-failed' },
  };
}

function assertNoEngineeringIntent(root, e, allowCollected = false) {
  for (const name of [
    ...(allowCollected ? [] : ['artifact']),
    'engineering-prepared',
    'engineering-receipt',
    'effect',
    'approval',
    'check',
  ]) {
    if (lstatSync(join(root, 'operator', name + '.json'), { throwIfNoEntry: false })) deny();
  }
  const intents = join(root, 'engineering-writer', 'intents');
  directory(intents, e.controllerUid, 0o700);
  if (readdirSync(intents).length !== 0) deny();
}

// The actual writer/reader/checker is enrolled separately. This path does not
// run Git or accept a local patch as delivery. All terminal actions require its
// role-16 signed readback and original role-14 approval of the exact effect.
async function engineeringReview({ action, id, ctx, pins, roles, read, inspect }) {
  const { root, e, scopeHash, spec } = ctx,
    p = pins.pairScope,
    r = e.request,
    uid = process.getuid();
  if (lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false })) deny(); // no engineering success through stop
  const route = readEngineeringRoute({
    root,
    scopeHash,
    e,
    roles: { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid },
    pins,
    fresh: false,
  });
  const candidate = read('operator/artifact'),
    decision = read('operator/decision');
  const artifact = candidate.artifact,
    prepared = read('operator/engineering-prepared');
  const descriptor = engineeringDescriptor({
    taskRef: e.ref,
    devId: e.devId,
    request: r,
    files: spec.documents.files.map((f) => f.path),
  });
  const scope = reviewScope(p, r, artifact, decision.reportId, { descriptor, effect: prepared.effect });
  const context = {
    request: r,
    devId: e.devId,
    taskRef: e.ref,
    files: descriptor.files,
    scopeHash,
    pairScope: p,
    reportId: scope.reportId,
    requiredChecks: route.requiredChecks,
  };
  if (
    candidate.action !== 'collect' ||
    candidate.scopeHash !== scopeHash ||
    decision.scopeHash !== scopeHash ||
    decision.approvedDigest !== scope.artifact ||
    !same(prepared.checkScope, scope) ||
    !prepared.semanticReceipt
  )
    deny();
  if (action === 'approve') {
    if (uid !== roles.operatorUid) deny();
    const issuedAt = Date.now(),
      ticket = { ...scope, issuedAt, validUntil: issuedAt + 90000 };
    return {
      scope: ticket,
      operatorSignature: sign(null, counterData(p, ticket), pairSigningKey(pins, 14)).toString('base64'),
    };
  }
  const approval = read('operator/approval'),
    receipt = read('operator/engineering-receipt');
  const effect = verifyTrustedEngineeringReceipt({ context, artifact, prepared, approval, receipt });
  if (action === 'check') {
    if (uid !== roles.effectUid) deny();
    const ticket = checkCounter(p, scope, approval);
    return { scope: ticket, operatorSignature: approval.operatorSignature, signature: receipt.checkSignature };
  }
  const check = read('operator/check');
  if (
    !same(check.scope, approval.scope) ||
    check.operatorSignature !== approval.operatorSignature ||
    check.signature !== receipt.checkSignature
  )
    deny();
  checkCounter(p, scope, approval, check.scope.issuedAt);
  const fence = read('operator/fence');
  if (
    fence.scopeHash !== scopeHash ||
    fence.reportId !== scope.reportId ||
    (decision.completionId !== undefined &&
      (fence.completionId !== decision.completionId ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(decision.completionId)))
  )
    deny();
  if (action === 'effect') {
    if (uid !== 0) deny();
    const observed = readSupervisedReleaseObservation(id);
    if (
      observed.managerInvocation !== candidate.invocation ||
      observed.saved.pid !== candidate.pid ||
      observed.boot !== candidate.boot ||
      !same(artifact, await inspect())
    )
      deny();
    const enrollment = { ...e, managerInvocation: candidate.invocation };
    const launch = {
      ref: e.ref,
      devId: e.devId,
      request: r,
      launch: {
        admission: e.admission,
        boot: candidate.boot,
        invocation: candidate.invocation,
        pid: candidate.pid,
        cgroup: '/system.slice/ocw-supervised-' + id + '.service',
      },
    };
    const binding = supervisedEffectBinding(enrollment, launch);
    const result = validateSupervisedEffect(
      {
        schema: 1,
        binding,
        checkerId: 'code-effect',
        kind: 'accepted',
        checks: 'passed',
        delivery: 'verified',
        recordedAt: Date.now(),
        reportId: scope.reportId,
        fence: fence.fence,
        ...(decision.completionId !== undefined && { completionId: decision.completionId }),
      },
      binding,
      'code-effect',
    );
    if (!same(observed, readSupervisedReleaseObservation(id))) deny();
    writeOnce(join(root, 'operator'), 'effect.json', result);
    return { state: 'recorded' };
  }
  if (action !== 'witness' || uid !== roles.effectUid) deny();
  const localEffect = read('operator/effect');
  if (
    localEffect.kind !== 'accepted' ||
    localEffect.checkerId !== 'code-effect' ||
    localEffect.delivery !== 'verified' ||
    localEffect.reportId !== scope.reportId ||
    localEffect.fence !== fence.fence
  )
    deny();
  const binding = read('activation/completion', e.controllerUid);
  if (decision.completionId !== undefined && binding.completionId !== decision.completionId) deny();
  terminalIntent(scope.receipt, fence.fence, binding.completionId);
  if (
    !same(binding, {
      principal: p[1],
      start: scope.receipt,
      reportId: scope.reportId,
      fence: fence.fence,
      completionId: binding.completionId,
    })
  )
    deny();
  const issuedAt = Date.now();
  return envelope(
    {
      binding,
      invocation: r.invocation,
      issuedAt,
      validUntil: issuedAt + 45000,
      outcome: 'success',
      noIrreversibleEffect: false,
      acceptance: 'verified',
      requiredDelivery: 'verified',
      acceptedCheck: scope,
      artifact,
      effect,
    },
    pairSigningKey(pins, 16),
  );
}

async function run(action, id) {
  const ctx = registrationArchive(id);
  const { root, e, spec, scopeHash } = ctx;
  const read = (name, uid = 0) =>
    readRegistrationFile(
      join(root, name + '.json'),
      uid,
      e.request.profileId === ENGINEERING_PROFILE && ['operator/artifact', 'operator/stop-artifact'].includes(name)
        ? ENGINEERING_EVIDENCE_BYTES
        : 65536,
    ).data;
  const pins = read('execution-pins'),
    p = pins.pairScope,
    roles = checkLaunchRoles(read('launch-roles'), ctx);
  const r = e.request,
    engineering = r.profileId === ENGINEERING_PROFILE,
    descriptor = engineering
      ? engineeringDescriptor({
          taskRef: e.ref,
          devId: e.devId,
          request: r,
          files: spec.documents.files.map((f) => f.path),
        })
      : null,
    inspect = () =>
      engineering
        ? readEngineeringCandidate(join(root, 'runner'), spec.documents, descriptor)
        : inspectReview(join(root, 'runner'), spec.documents),
    uid = process.getuid(),
    dir = join(root, 'operator');
  directory(dir, 0, 0o755);
  if (
    p[3] !== e.devId ||
    p[11] !== spec.documents.sourceCommit ||
    !same(pins.request, r) ||
    pins.roles.operator !== roles.operatorUid ||
    pins.roles.effectAuthority !== roles.effectUid
  )
    deny();
  if (['collect', 'collect-failure', 'collect-stop'].includes(action)) {
    if (uid !== 0 || (engineering && action === 'collect-failure')) deny();
    const before = readSupervisedReleaseObservation(id);
    const stopped = action === 'collect-stop';
    if (
      before.scopeHash !== scopeHash ||
      (!stopped && before.purpose !== 'terminal-or-revocation') ||
      Boolean(lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false })) !== stopped
    )
      deny();
    if (engineering && stopped) {
      if (stopReviewRoute(root) !== 'remainder') deny();
      const dispatched = before.purpose === 'terminal-or-revocation';
      const failure =
        dispatched &&
        lstatSync(join(root, 'operator', 'dispatched-failure-stop-request.json'), { throwIfNoEntry: false }) !==
          undefined;
      assertNoEngineeringIntent(root, e, dispatched && !failure);
      const { recovery } = readEngineeringRecoveryManifest({
        root,
        scopeHash,
        e,
        pins,
        roles: { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid },
      });
      let candidate;
      if (failure) {
        const request = read('operator/dispatched-failure-stop-request'),
          artifact = { sourceCommit: descriptor.sourceCommit, changes: [] };
        candidate = {
          action: 'collect-stop',
          scopeHash,
          invocation: before.managerInvocation,
          pid: before.saved.pid,
          boot: before.boot,
          artifact,
          dispatchedNoEffect: true,
          dispatchedFailureNoResult: true,
          failureEvidence: request.failureEvidence,
          recovery,
        };
        if (
          before.saved.state !== 'drained-held' ||
          request.schema !== 1 ||
          request.id !== id ||
          request.scopeHash !== scopeHash ||
          request.claimIdentity !== r.claimIdentity ||
          request.invocation !== r.invocation ||
          request.managerInvocation !== candidate.invocation ||
          request.pid !== candidate.pid ||
          request.boot !== candidate.boot ||
          request.artifactSha256 !== hash(bytes(artifact)) ||
          !validDispatchedEngineeringFailure(candidate, e) ||
          lstatSync(join(root, 'runner', 'ordinary-review.json'), { throwIfNoEntry: false }) ||
          lstatSync(join(root, 'operator', 'dispatched-stop-request.json'), { throwIfNoEntry: false })
        )
          deny();
      } else if (dispatched) {
        const original = read('operator/artifact'),
          request = read('operator/dispatched-stop-request');
        if (
          before.saved.state !== 'drained-held' ||
          before.managerInvocation === null ||
          before.saved.pid === null ||
          original.action !== 'collect' ||
          original.scopeHash !== scopeHash ||
          original.boot !== before.boot ||
          original.invocation !== before.managerInvocation ||
          original.pid !== before.saved.pid ||
          request.scopeHash !== scopeHash ||
          request.managerInvocation !== original.invocation ||
          request.pid !== original.pid ||
          request.artifactSha256 !== engineeringArtifactHash(descriptor, original.artifact) ||
          !same(await inspect(), original.artifact)
        )
          deny();
        candidate = { ...original, action: 'collect-stop', dispatchedNoEffect: true, recovery };
      } else candidate = { ...neverDispatchedArtifact(before, scopeHash, descriptor.sourceCommit), recovery };
      if (!same(before, readSupervisedReleaseObservation(id))) deny();
      assertNoEngineeringIntent(root, e, dispatched && !failure);
      if (failure && lstatSync(join(root, 'runner', 'ordinary-review.json'), { throwIfNoEntry: false })) deny();
      readEngineeringRecoveryManifest({
        root,
        scopeHash,
        e,
        pins,
        recovery,
        roles: { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid },
      });
      writeOnce(dir, 'stop-artifact.json', candidate);
      return { report: 'ordinary-review.json sha256 ' + hash(bytes(candidate.artifact)), artifact: candidate.artifact };
    }
    const artifact =
      action === 'collect' ? await inspect() : { sourceCommit: spec.documents.sourceCommit, changes: [] };
    if (!same(before, readSupervisedReleaseObservation(id))) deny();
    if (stopped && stopReviewRoute(root) !== 'remainder') deny();
    writeOnce(dir, stopped ? 'stop-artifact.json' : 'artifact.json', {
      action,
      scopeHash,
      invocation: before.managerInvocation,
      boot: before.boot,
      pid: before.saved.pid,
      artifact,
    });
    return { report: 'ordinary-review.json sha256 ' + hash(bytes(artifact)), artifact };
  }
  if (engineering && lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false })) {
    if (action !== 'approve' || uid !== roles.operatorUid || stopReviewRoute(root) !== 'remainder') deny();
    const candidate = read('operator/stop-artifact');
    if (candidate.scopeHash !== scopeHash || !candidate.recovery) deny();
    readEngineeringRecoveryManifest({
      root,
      scopeHash,
      e,
      pins,
      recovery: candidate.recovery,
      roles: { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid },
    });
    const expected = engineeringStopRemainder({
      e,
      p,
      candidate,
      decision: read('operator/stop-decision'),
      fence: read('operator/stop-fence'),
      binding: read('activation/stop-completion', e.controllerUid),
      descriptor,
    });
    const issuedAt = Date.now(),
      ticket = { ...expected, issuedAt, validUntil: issuedAt + 45000 };
    return {
      scope: ticket,
      operatorSignature: sign(null, counterData(p, ticket), pairSigningKey(pins, 14)).toString('base64'),
    };
  }
  if (engineering) return engineeringReview({ action, id, ctx, pins, roles, read, inspect });
  const cancelled = Boolean(lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false }));
  const route = cancelled ? stopReviewRoute(root) : null;
  const prior = route === 'sealed',
    checked = route === 'checked';
  const prefix = reviewPrefix(cancelled, prior, action, (name) => read(name, e.controllerUid), checked);
  const candidate = read(prefix + 'artifact'),
    decision = read(prefix + 'decision');
  const { artifact } = candidate;
  const stopped = candidate.action === 'collect-stop';
  const success = candidate.action === 'collect';
  if (!success && !stopped && candidate.action !== 'collect-failure') deny();
  const scope = reviewScope(p, r, artifact, decision.reportId);
  if (
    candidate.scopeHash !== scopeHash ||
    decision.approvedDigest !== scope.artifact ||
    decision.scopeHash !== scopeHash ||
    decision.deliveryVerified !== true ||
    decision.noIrreversibleEffect !== true ||
    (success
      ? artifact.changes.length !== 1 || artifact.changes[0].file !== 'review.md'
      : !same(artifact.changes, []) || decision.safeRemainder !== true) ||
    (route === 'remainder') !== stopped ||
    (checked && !success) ||
    (prior && success && action !== 'witness')
  )
    deny();
  if (!success && action !== 'effect') {
    const fence = read(prefix + 'fence');
    if (fence.scopeHash !== scopeHash || fence.reportId !== scope.reportId) deny();
    const binding = read(stopped ? 'activation/stop-completion' : 'activation/completion', e.controllerUid);
    terminalIntent(scope.receipt, fence.fence, binding.completionId);
    if (
      !same(binding, {
        principal: p[1],
        start: scope.receipt,
        reportId: scope.reportId,
        fence: fence.fence,
        completionId: binding.completionId,
      })
    )
      deny();
    const expected = {
      protocol: 'ordinary-remainder-v1',
      binding,
      invocation: r.invocation,
      commit: scope.commit,
      artifact: scope.artifact,
      outcome: 'failed',
      remainder: { num: 1, criterion: scope.criterion, reason: 'local-validation-failed' },
    };
    if (action === 'approve' && uid === roles.operatorUid) {
      const issuedAt = Date.now(),
        ticket = { ...expected, issuedAt, validUntil: issuedAt + 45000 };
      return {
        scope: ticket,
        operatorSignature: sign(null, counterData(p, ticket), pairSigningKey(pins, 14)).toString('base64'),
      };
    }
    if (action !== 'witness' || uid !== roles.effectUid) deny();
    const approval = read(prefix + 'approval');
    const { issuedAt, validUntil, outcome, remainder, invocation } = checkCounter(p, expected, approval);
    return envelope(
      {
        binding,
        invocation,
        issuedAt,
        validUntil,
        outcome,
        noIrreversibleEffect: true,
        safeRemainder: true,
        requiredDelivery: 'none-pending',
        acceptance: 'incomplete',
        artifact,
        remainder,
        remainderSignature: approval.operatorSignature,
      },
      pairSigningKey(pins, 16),
    );
  }
  if (success) {
    if (action === 'approve') {
      if (uid !== roles.operatorUid) deny();
      const issuedAt = Date.now(),
        ticket = { ...scope, issuedAt, validUntil: issuedAt + 10000 };
      return {
        scope: ticket,
        operatorSignature: sign(null, counterData(p, ticket), pairSigningKey(pins, 14)).toString('base64'),
      };
    }
    const approval = read(prefix + 'approval');
    if (action === 'check') {
      if (uid !== roles.effectUid) deny();
      const ticket = checkCounter(p, scope, approval);
      return {
        scope: ticket,
        operatorSignature: approval.operatorSignature,
        signature: sign(null, bytes(ticket), pairSigningKey(pins, 16)).toString('base64'),
      };
    }
    const check = read('operator/check');
    if (
      !same(check.scope, approval.scope) ||
      check.operatorSignature !== approval.operatorSignature ||
      !verify(null, bytes(check.scope), keyAt(p, 16), Buffer.from(check.signature, 'base64'))
    )
      deny();
    checkCounter(p, scope, approval, check.scope.issuedAt);
  }
  const fence = read(prefix + 'fence');
  if (fence.scopeHash !== scopeHash || fence.reportId !== scope.reportId) deny();
  if (action === 'effect') {
    if (uid !== 0 || stopped) deny();
    const observed = readSupervisedReleaseObservation(id);
    if (
      observed.managerInvocation !== candidate.invocation ||
      observed.saved.pid !== candidate.pid ||
      observed.boot !== candidate.boot ||
      (success && !same(artifact, await inspectReview(join(root, 'runner'), spec.documents)))
    )
      deny();
    const enrollment = { ...e, managerInvocation: candidate.invocation };
    const launch = {
      ref: e.ref,
      devId: e.devId,
      request: r,
      launch: {
        admission: e.admission,
        boot: candidate.boot,
        invocation: candidate.invocation,
        pid: candidate.pid,
        cgroup: '/system.slice/ocw-supervised-' + id + '.service',
      },
    };
    const binding = supervisedEffectBinding(enrollment, launch);
    const effect = validateSupervisedEffect(
      {
        schema: 1,
        binding,
        checkerId: 'document-effect',
        kind: success ? 'accepted' : 'releasable',
        checks: success ? 'passed' : 'not-run',
        delivery: success ? 'verified' : 'confirmed-no-effect',
        recordedAt: Date.now(),
        reportId: scope.reportId,
        fence: fence.fence,
      },
      binding,
      'document-effect',
    );
    if (!same(observed, readSupervisedReleaseObservation(id))) deny();
    writeOnce(dir, 'effect.json', effect);
    return { state: 'recorded' };
  }
  if (action !== 'witness' || uid !== roles.effectUid) deny();
  const binding = read(checked ? 'activation/stop-completion' : 'activation/completion', e.controllerUid);
  terminalIntent(scope.receipt, fence.fence, binding.completionId);
  if (
    !same(binding, {
      principal: p[1],
      start: scope.receipt,
      reportId: scope.reportId,
      fence: fence.fence,
      completionId: binding.completionId,
    })
  )
    deny();
  const issuedAt = Date.now();
  return envelope(
    {
      binding,
      invocation: r.invocation,
      issuedAt,
      validUntil: issuedAt + 45000,
      outcome: 'success',
      noIrreversibleEffect: true,
      acceptance: 'verified',
      requiredDelivery: 'verified',
      acceptedCheck: scope,
      artifact,
    },
    pairSigningKey(pins, 16),
  );
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) deny();
    console.log(json(await run(process.argv[2], process.argv[3])));
  } catch {
    console.error('Результат не подтверждён');
    process.exitCode = 78;
  }
}
