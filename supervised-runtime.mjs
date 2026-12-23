import {
  ENGINEERING_PROFILE,
  engineeringDescriptor,
  validateEngineeringEffect,
  readEngineeringRoute,
  readEngineeringRecoveryManifest,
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
function immutable(directory, name, value, uid) {
  try {
    writeOnce(directory, name, value);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  if (!same(readRegistrationFile(join(directory, name), uid, 32768).data, value)) deny();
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
    if (!same(pins.pairScope[18], request.engineeringScope)) deny();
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
      !same(record.artifact, { sourceCommit: request.engineeringScope.sourceCommit, changes: [] }) ||
      !same(record.remainder, {
        num: 1,
        criterion: pins.pairScope[13],
        reason: outcome === 'partial' ? 'handoff' : 'local-validation-failed',
      })
    )
      deny();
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
export function engineeringStopRequested({ candidate, cancellation, e, scopeHash, currentBoot }) {
  if (
    e.request.profileId !== ENGINEERING_PROFILE ||
    candidate.action !== 'collect-stop' ||
    candidate.scopeHash !== scopeHash ||
    candidate.invocation !== null ||
    candidate.pid !== null ||
    candidate.boot !== currentBoot ||
    candidate.recovery?.scopeHash !== scopeHash ||
    !same(candidate.artifact, { sourceCommit: e.request.engineeringScope.sourceCommit, changes: [] }) ||
    !same(cancellation, { schema: 1, scopeHash, boot: currentBoot, managerInvocation: null })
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
    const witness = readRegistrationFile(join(root, 'operator', 'witness.json'), 0, 32768).data;
    const engineering =
      e.request.profileId === ENGINEERING_PROFILE
        ? {
            request: e.request,
            devId: e.devId,
            descriptor: engineeringDescriptor({
              taskRef: e.ref,
              devId: e.devId,
              request: e.request,
              files: readRegistrationFile(join(root, 'documents.json'), 0, 65536).data.documents.files.map(
                (f) => f.path,
              ),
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
    immutable(activation, 'signed-pair.json', packet, e.controllerUid);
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

async function openLane(worker, id, controllerToken) {
  const { root, enrollment: e } = loadDispatchEnrollment(id);
  const r = e.request,
    scopeHash = dispatchScopeHash(e);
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
  const spec = readRegistrationFile(join(root, 'documents.json'), 0, 65536).data;
  if (engineering) {
    const descriptor = engineeringDescriptor({
      taskRef: e.ref,
      devId: e.devId,
      request: r,
      files: spec.documents.files.map((f) => f.path),
    });
    const profile = worker.config.projects[project]?.ordinaryEngineering;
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
  const engineeringReady = () => {
    if (!engineering) return true;
    try {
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
  const active = () =>
    !worker.stopping &&
    !worker.store.paused() &&
    !worker.executorPaused(r.executorId) &&
    worker.sample.mode === 'normal' &&
    (!engineering ||
      (!worker.syncError &&
        Number.isSafeInteger(worker.engineeringQueueCheckedAt) &&
        Date.now() - worker.engineeringQueueCheckedAt <= worker.config.queueOrderTtlMs)) &&
    worker.directChannel.control.version() === e.taskServiceStateVersion;
  function matches(task) {
    return (
      task.id === r.queueId &&
      task.project === project &&
      task.devId === e.devId &&
      task.queueGeneration === r.generation
    );
  }
  async function settle(task, stopped = null) {
    const receipt = controller.committedReceipt() ?? stopped;
    if (!receipt) return;
    const physical = (await api.inspect()).physical;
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
    if (await withdraw(task)) return worker.store.get(task.id);
    const { physical, control } = await api.stop();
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
    // Engineering stop is deliberately limited to an unused physical
    // reservation with separately countersigned no-effect evidence.
    if (
      engineering &&
      physical.state !== 'released' &&
      !(physical.state === 'cancelled-reserved-held' && physical.neverDispatched === true)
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
        completionId: randomUUID(),
      };
      if (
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
      const witness = readRegistrationFile(path, 0, 32768).data;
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
            descriptor: engineeringDescriptor({
              taskRef: e.ref,
              devId: e.devId,
              request: r,
              files: spec.documents.files.map((f) => f.path),
            }),
          },
        }),
      });
      immutable(activation, 'signed-pair.json', packet, e.controllerUid);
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
    executorId: r.executorId,
    model: spec.descriptor.model,
    provider: spec.descriptor.model.split('/')[0],
    engineeringReady,
    matches,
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
      const { executorId, model, transport } = spec.descriptor;
      const input = {
        config: worker.config,
        project: worker.config.projects[project],
        task,
        row,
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
      await api.submit(input);
    },
    async recoverPending(tasks) {
      if (intent.read()?.phase !== 'reserve-intent') return;
      const task = tasks.find(matches);
      if (task?.status !== 'running' && task) await withdraw(task);
    },
    async reconcile(task) {
      const row = intent.read();
      if (!row || !matches(task)) deny();
      if (row.phase === 'reserve-intent' || row.phase === 'start-intent') {
        if (await withdraw(task)) return;
      }
      let rootStop = false;
      const stopArtifact = join(root, 'operator', 'stop-artifact.json');
      if (engineering && exists(stopArtifact)) {
        const candidate = readRegistrationFile(stopArtifact, 0, 32768).data;
        rootStop = engineeringStopRequested({
          candidate,
          e,
          scopeHash,
          currentBoot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
          cancellation: readRegistrationFile(join(root, 'cancelled'), 0, 4096).data,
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
      if (row.phase === 'consumed') {
        if (!active() || !permit('dispatch')) return;
        await api.dispatch();
      }
      if (intent.read().phase === 'dispatch-intent' && !exists(join(root, 'activation/registered.json'))) {
        if (!active()) return;
        await api.register();
      }
      if (!['registered', 'dispatch-intent'].includes(intent.read().phase)) return;
      const state = (await api.inspect()).physical;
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

export async function openSupervisedRuntime(worker, filename) {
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
  const { data: ids } = readRegistrationFile(filename, 0, 1024);
  if (
    !Array.isArray(ids) ||
    ids.length !== 2 ||
    new Set(ids).size !== 2 ||
    ids.some((x) => typeof x !== 'string' || !/^[a-f0-9]{32}$/.test(x))
  )
    deny();
  const controllerToken = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'controller-token'), 'utf8').trim();
  if (!/^ocw_[A-Za-z0-9_-]{43}$/.test(controllerToken)) deny();
  const value = JSON.stringify(ids);
  if (marker && marker.value !== value) deny();
  const lanes = [];
  try {
    for (const id of ids) lanes.push(await openLane(worker, id, controllerToken));
    for (const field of ['runnerUid', 'devId']) if (lanes[0].e[field] === lanes[1].e[field]) deny();
    if (lanes[0].executorId === lanes[1].executorId) deny();
    if (!marker) store.db.prepare("insert into settings values('supervised-pool',?)").run(value);
  } catch (error) {
    for (const lane of lanes) lane.close();
    throw error;
  }
  const find = (task) => {
    const lane = lanes.find((l) => l.id === task.attempts.at(-1)?.supervisedId && l.matches(task));
    if (!lane) deny();
    return lane;
  };
  return {
    // Exact adapter binary and independent signed readiness are required.
    // Scope enrollment or local candidate generation alone grants no launch.
    engineeringDeliveryReady: (id) => lanes.find((l) => l.id === id)?.engineeringReady() === true,
    waitingFit(task) {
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
    has: (id) => lanes.some((l) => l.executorId === id),
    provider: (id) => lanes.find((l) => l.executorId === id)?.provider,
    async tick() {
      const tasks = store.list();
      const active = tasks.filter((t) => t.status === 'running');
      const work =
        worker.sample.mode === 'normal' && worker.normalSince && Date.now() - worker.normalSince >= config.settleMs
          ? selectSupervisedWork(tasks, lanes)
          : [];
      const results = await Promise.allSettled([
        ...lanes.map((lane) => lane.recoverPending(tasks)),
        ...active.map(async (task) => find(task).reconcile(task)),
        ...work.map(({ lane, task }) => lane.submit(task)),
      ]);
      if (results.some((r) => r.status === 'rejected')) deny();
    },
    reconcile: (task) => find(task).reconcile(task),
    stop: (task) => find(task).stop(task),
    close() {
      for (const lane of lanes) lane.close();
    },
  };
}
