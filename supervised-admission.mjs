import { ENGINEERING_PROFILE, engineeringDescriptor } from './src/common/index.mjs';
import { join, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { brokerCommand } from './supervised-broker-cli.mjs';
import { loadDispatchEnrollment, dispatchScopeHash } from './supervised-broker.mjs';
import { checkBoundedExecutorAdmission } from './bounded-executor-admission.mjs';
import { publishControllerSigner } from './supervised-pair.mjs';
import { isolatedLauncher } from './supervised-launcher.mjs';
import { createOrdinaryTaskServiceReconciliation } from './task-service-reconciliation.mjs';
import { createTaskServiceClient } from './task-service-client.mjs';
import { readRegistration, registrationContext, registerPhysicalLaunch } from './supervised-registration.mjs';
import { readOrdinaryBrief } from './ordinary-tracker-admission.mjs';

const deny = () => {
  throw Error('Запуск удержан до сверки');
};

// Одна запись в закрытой БД контроллера. Отдельно от канонической карточки и решения Root.
export function supervisedIntent(db, scopeHash, e) {
  if (!/^[a-f0-9]{64}$/.test(scopeHash)) deny();
  const id = e.admission.id,
    r = e.request;
  db.exec(`CREATE TABLE IF NOT EXISTS supervised_intent(
 id TEXT PRIMARY KEY,scope_hash TEXT NOT NULL,queue TEXT NOT NULL,generation INTEGER NOT NULL,
 claim TEXT NOT NULL UNIQUE,invocation TEXT NOT NULL UNIQUE,phase TEXT NOT NULL,receipt TEXT,stop INTEGER NOT NULL DEFAULT 0,
 UNIQUE(queue,generation))`);
  const read = () => db.prepare('SELECT * FROM supervised_intent WHERE id=? AND scope_hash=?').get(id, scopeHash);
  const save = (from, to, receipt = null) => {
    if (
      !db
        .prepare(
          'UPDATE supervised_intent SET phase=?,receipt=coalesce(?,receipt) WHERE id=? AND scope_hash=? AND phase=? AND stop=0',
        )
        .run(to, receipt && JSON.stringify(receipt), id, scopeHash, from).changes
    )
      deny();
  };
  const expected = {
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
  return {
    read,
    claim() {
      if (
        !db
          .prepare(
            "INSERT OR IGNORE INTO supervised_intent(id,scope_hash,queue,generation,claim,invocation,phase) VALUES(?,?,?,?,?,?,'reserve-intent')",
          )
          .run(id, scopeHash, r.queueId, r.generation, r.claimIdentity, r.invocation).changes
      )
        deny();
    },
    beforeStart: () => save('reserve-intent', 'start-intent'),
    beforeConsume(receipt) {
      if (!isDeepStrictEqual(receipt, expected)) deny();
      save('start-intent', 'consume-intent', receipt);
      return true;
    },
    consumed(receipt) {
      if (!isDeepStrictEqual(receipt, expected)) deny();
      save('consume-intent', 'consumed');
    },
    beforeDispatch: () => save('consumed', 'dispatch-intent'),
    registered: () => save('dispatch-intent', 'registered'),
    stop() {
      if (!db.prepare('UPDATE supervised_intent SET stop=1 WHERE id=? AND scope_hash=?').run(id, scopeHash).changes)
        deny();
    },
    recoverForStop(inspection) {
      if (!isDeepStrictEqual(inspection, { recoveryOnly: true, startReceipt: expected })) deny();
      if (
        db
          .prepare(
            "update supervised_intent set receipt=? where id=? and scope_hash=? and phase='start-intent' and receipt is null and stop=1",
          )
          .run(JSON.stringify(expected), id, scopeHash).changes !== 1
      )
        deny();
    },
    receipt() {
      const row = read();
      if (!row?.receipt || !isDeepStrictEqual(JSON.parse(row.receipt), expected)) deny();
      return structuredClone(expected);
    },
  };
}

// Снимок публикует только действующий канал Worker. Ошибка ACK удерживает уже занятый слот.
export async function publishSupervisedSlot(worker, task, e, policy, stillReady) {
  const { store, directChannel } = worker;
  const { request: r } = e;
  const provider = policy.model.split('/')[0];
  if (
    !['nvidia', 'freellmapi', 'sybil'].includes(provider) ||
    (provider === 'sybil' &&
      (r.executorId !== 'freellmapi' ||
        r.engineeringScope?.providerRoute?.model !== policy.model ||
        r.engineeringScope.providerRoute.freeUntil <= Date.now())) ||
    policy.executorId !== r.executorId
  )
    deny();
  const ready = () =>
    stillReady() === true &&
    !worker.stopping &&
    worker.directChannel === directChannel &&
    directChannel?.control.version() === e.taskServiceStateVersion &&
    !store.paused() &&
    worker.executorEnabled(r.executorId) &&
    !worker.executorPaused(r.executorId);
  if (!directChannel || !ready()) deny();
  const startedAt = Date.now();
  const attempt = {
    number: 1,
    startedAt,
    activeMs: 0,
    branch: r.branch,
    provider,
    executorId: r.executorId,
    model: policy.model,
    ...(provider === 'sybil' && { transport: policy.transport }),
    unit: 'ocw-supervised-' + e.admission.id + '.service',
    supervisedId: e.admission.id,
    dir: join(dirname(store.file), 'supervised', e.admission.id),
    ordinaryAdmission: {
      claimIdentity: r.claimIdentity,
      queueId: r.queueId,
      devId: e.devId,
      project: r.project,
      generation: r.generation,
      trackerRev: r.expectedRev,
      executorId: r.executorId,
      profileId: r.profileId,
      digest: policy.scopeDigest,
      ...(r.profileId === ENGINEERING_PROFILE && { engineeringScope: r.engineeringScope }),
    },
  };
  let saved;
  store.db.exec('BEGIN IMMEDIATE');
  try {
    if (
      !ready() ||
      task.status !== 'pending' ||
      task.attempts.length ||
      task.id !== r.queueId ||
      task.queueGeneration !== r.generation ||
      task.devId !== e.devId ||
      task.project !== r.project ||
      !isDeepStrictEqual(task, store.get(task.id))
    )
      deny();
    saved = store.update(task.id, { status: 'running', slot: provider, startedAt, attempts: [attempt] });
    if (worker.conflictingSlots(store.runningTasks())) deny();
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
  const current = () =>
    ready() && isDeepStrictEqual(store.get(task.id), saved) && !worker.conflictingSlots(store.runningTasks());
  if (!current() || (await worker.publishSnapshot()) !== true || !current()) deny();
  return current;
}

// Переходы между процессами возобновляются чтением. Повторный запуск или повтор POST после сбоя запрещён.
export async function beginSupervisedAttempt({ intent, stage, reserve, publish, launch, stillReady }) {
  intent.claim();
  if ((await stage())?.state !== 'staged' || stillReady() !== true) deny();
  const current = await publish();
  if (current() !== true || stillReady() !== true) deny();
  intent.beforeStart();
  if ((await reserve())?.state !== 'reserved' || !current() || stillReady() !== true) deny();
  const result = await launch(
    (receipt) => current() === true && stillReady() === true && intent.beforeConsume(receipt),
  );
  if (result?.state !== 'started') deny();
  intent.consumed(result.receipt);
  return { state: 'consumed' };
}

export function supervisedAdmission(id, { db, worker, controller, controllerToken, refPrefix }) {
  const initial = loadDispatchEnrollment(id);
  const e = initial.enrollment,
    r = e.request,
    scopeHash = dispatchScopeHash(e);
  const engineering = r.profileId === ENGINEERING_PROFILE;
  if (
    process.getuid() !== e.controllerUid ||
    !e.taskServiceOrigin ||
    (!engineering && r.profileId !== 'bounded-docs-review-v1') ||
    (engineering && worker.config.ordinaryTaskService?.engineering !== true) ||
    e.ref !== refPrefix + e.devId ||
    !r.note
  )
    deny();
  const intent = supervisedIntent(db, scopeHash, e);
  const options = {
    url: e.taskServiceOrigin,
    project: r.project,
    executorId: r.executorId,
    profileId: r.profileId,
    admissionNote: r.note,
    ...(engineering && { engineeringRequest: r }),
  };
  const inspection = createTaskServiceClient({ ...options, token: controllerToken, instanceId: r.executorId });
  const protocol = createOrdinaryTaskServiceReconciliation({ ...options, token: controllerToken, refPrefix });
  const command = (op, mode) => brokerCommand(id, op, mode);
  const fresh = () => {
    const context = registrationContext(id);
    if (context.scopeHash !== scopeHash || intent.read()?.stop) deny();
    return context;
  };
  return Object.freeze({
    serveSigner: () => publishControllerSigner(id, intent),
    async submit(input) {
      const { spec, documentsHash } = fresh();
      const policy = checkBoundedExecutorAdmission({ ...input, now: Date.now() });
      const { task, project } = input;
      const profile = engineering ? project.ordinaryEngineering : project.ordinaryFree;
      if (
        !policy.ok ||
        policy.scopeDigest !== spec.scopeDigest ||
        policy.budgetBasis !==
          (policy.model.startsWith('nvidia/')
            ? 'owner-unlimited'
            : policy.model.startsWith('sybil/')
              ? 'owner-sybil-free'
              : 'owner-task-budget') ||
        !isDeepStrictEqual(policy.providerRoute, r.engineeringScope?.providerRoute) ||
        policy.executorId !== r.executorId ||
        policy.model !== spec.descriptor.model ||
        policy.transport !== spec.descriptor.transport ||
        policy.expiresAt > e.admission.expiresAt ||
        task.devId !== e.devId ||
        task.id !== r.queueId ||
        task.project !== r.project ||
        task.queueGeneration !== r.generation ||
        input.row.rev !== r.expectedRev ||
        r.attempt !== 1 ||
        profile.sourceCommit !== spec.documents.sourceCommit ||
        !isDeepStrictEqual(
          profile.files,
          spec.documents.files.map((f) => f.path),
        ) ||
        (engineering ? spec.documents.expectedFile !== null : profile.expectedFile !== spec.documents.expectedFile) ||
        (await protocol.negotiate(true, true)) !== 'v3'
      )
        deny();
      if (engineering) {
        if (worker.engineeringMigration?.allows(task, input.row) !== true) deny();
        const descriptor = engineeringDescriptor({ taskRef: e.ref, devId: e.devId, request: r, files: profile.files });
        if (descriptor.repository !== profile.repository || descriptor.sourceCommit !== profile.sourceCommit) deny();
        // Explicitly refuse engineering start until a trusted delivery route is provisioned.
        // The new route may use the root-owned checker; no candidate-only success.
        if (!worker.supervisedRuntime?.engineeringDeliveryReady?.(id)) deny();
      }
      const { brief } = await readOrdinaryBrief({
        task,
        profile,
        attempt: { ordinaryAdmission: { trackerRev: r.expectedRev } },
        taskService: inspection,
        taskRef: e.ref,
      });
      if (brief !== spec.documents.brief) deny();
      const stillReady = () =>
        fresh().documentsHash === documentsHash &&
        Date.now() < policy.expiresAt &&
        (!engineering || worker.supervisedRuntime?.engineeringDeliveryReady?.(id) === true);
      const launch = isolatedLauncher(id);
      const before = await command('inspect');
      if (
        !stillReady() ||
        before.state !== 'not-dispatched' ||
        before.mode !== 'normal' ||
        before.laneOwner !== null ||
        !worker?.directChannel ||
        worker.store.paused() ||
        worker.executorPaused(r.executorId)
      )
        deny();
      return beginSupervisedAttempt({
        intent,
        stage: () => command('stage'),
        reserve: () => command('reserve'),
        publish: () => publishSupervisedSlot(worker, task, e, policy, stillReady),
        stillReady,
        launch,
      });
    },
    // Разрешение готовит отдельный привилегированный процесс. Broker проверяет его до systemctl.
    async dispatch() {
      fresh();
      intent.beforeDispatch();
      const state = await command('start');
      if (state.state !== 'dispatched') deny();
      return state;
    },
    async register() {
      fresh();
      if (intent.read()?.phase !== 'dispatch-intent') deny();
      const result = await registerPhysicalLaunch(id, { controller, taskService: inspection });
      intent.registered();
      return result;
    },
    async withdraw() {
      const row = intent.read();
      if (!row || row.receipt || !['reserve-intent', 'start-intent'].includes(row.phase)) deny();
      if (
        row.phase === 'start-intent' &&
        !['staged', 'reserved', 'withdrawn'].includes((await command('inspect')).state)
      )
        return false;
      intent.stop();
      const result = await command('withdraw');
      if (result.state === 'held') return false;
      if (result.state !== 'withdrawn') deny();
      return true;
    },
    async stop() {
      intent.stop();
      const physical = await command('stop');
      const row = intent.read();
      if (
        engineering &&
        row.phase === 'start-intent' &&
        !row.receipt &&
        ((physical.state === 'cancelled-reserved-held' && physical.neverDispatched === true) ||
          (physical.state === 'released' && physical.managerInvocation === null))
      ) {
        let start = null;
        try {
          start = await inspection.inspectStart(e.ref, e.devId, r);
        } catch {
          /* exact server fence decides */
        }
        if (start?.startReceipt?.state === 'current') intent.recoverForStop(start);
        else {
          const control = await protocol.neverStart(e.devId, r);
          return { physical, control };
        }
      }
      if (!['cancelled-reserved-held', 'drained-held', 'stop-acked'].includes(physical.state))
        return { state: 'held', physical };
      if (!intent.read().receipt && intent.read().phase === 'start-intent') {
        intent.recoverForStop(await inspection.inspectStart(e.ref, e.devId, r));
      }
      const receipt = intent.receipt();
      const registered = controller.status().state !== 'unbound';
      const terminal = registered ? await controller.stop() : null;
      const control = await protocol.revoke(receipt, r.invocation, registered);
      return { physical, control, terminal };
    },
    async publishStopEvidence(binding, source, envelope) {
      const receipt = intent.receipt();
      if (!intent.read().stop || !isDeepStrictEqual(binding.start, receipt)) deny();
      const physical = await command('stop');
      if (
        !(physical.state === 'cancelled-reserved-held' && physical.neverDispatched === true) &&
        !(physical.state === 'drained-held' && physical.drained === true)
      )
        deny();
      const control = await protocol.revoke(receipt, r.invocation, true);
      if (control.state === 'stopped') return control;
      if (control.state !== 'stop-pending') deny();
      await protocol.publishStopEvidence(binding, source, envelope, r.invocation);
      return protocol.revoke(receipt, r.invocation, true);
    },
    async inspect() {
      return { intent: intent.read(), physical: await command('inspect'), journal: (await command('journal')).journal };
    },
    async reconcile() {
      const row = intent.read();
      if (!row) deny();
      if (row.stop) return controller.stop();
      if (row.phase === 'dispatch-intent') {
        const { record } = readRegistration(id);
        if (!controller.matchesActivation(record, intent.receipt())) deny();
        intent.registered();
      }
      if (intent.read().phase !== 'registered') deny();
      const state = await command('inspect');
      if (state.state !== 'drained-held' || state.drained !== true) deny();
      return controller.tick();
    },
    normal: () => {
      fresh();
      if (intent.read()) deny();
      return command('mode', 'normal');
    },
    async initialNormal(stillReady) {
      fresh();
      if (!engineering || intent.read() || stillReady() !== true) deny();
      const result = await command('mode', 'initial-normal');
      if (result?.mode !== 'normal' || result.initial !== true || stillReady() !== true || intent.read()) deny();
      return result;
    },
    hold: () => command('mode', 'hold'),
    release: () => command('release'),
  });
}
