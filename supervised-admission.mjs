import { isDeepStrictEqual } from 'node:util';
import { brokerCommand } from './supervised-broker-cli.mjs';
import { loadDispatchEnrollment, dispatchScopeHash } from './supervised-broker.mjs';
import { checkBoundedExecutorAdmission } from './bounded-executor-admission.mjs';
import { createTaskServiceLauncher, createOrdinaryTaskServiceReconciliation } from './task-service-reconciliation.mjs';
import { createTaskServiceClient } from './task-service-client.mjs';
import { registrationContext, registerPhysicalLaunch } from './supervised-registration.mjs';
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

// Переходы между процессами возобновляются чтением. Повторный запуск или повтор POST после сбоя запрещён.
export async function beginSupervisedAttempt({ intent, reserve, launch, stillReady }) {
  intent.claim();
  const reservation = await reserve();
  if (reservation?.state !== 'reserved' || stillReady() !== true) deny();
  intent.beforeStart();
  const result = await launch((receipt) => stillReady() === true && intent.beforeConsume(receipt));
  if (result?.state !== 'started') deny();
  intent.consumed(result.receipt);
  return { state: 'consumed' };
}

export function supervisedAdmission(id, { db, controller, launcherToken, controllerToken, refPrefix }) {
  const initial = loadDispatchEnrollment(id);
  const e = initial.enrollment,
    r = e.request,
    scopeHash = dispatchScopeHash(e);
  if (
    process.getuid() !== e.controllerUid ||
    !e.taskServiceOrigin ||
    r.profileId !== 'bounded-docs-review-v1' ||
    e.ref !== refPrefix + e.devId ||
    launcherToken === controllerToken ||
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
  };
  const launch = createTaskServiceLauncher({ ...options, token: launcherToken });
  const admission = createTaskServiceClient({ ...options, token: launcherToken, instanceId: r.executorId });
  const inspection = createTaskServiceClient({ ...options, token: controllerToken, instanceId: r.executorId });
  const protocol = createOrdinaryTaskServiceReconciliation({ ...options, token: controllerToken, refPrefix, launch });
  const command = (op, mode) => brokerCommand(id, op, mode);
  const fresh = () => {
    const context = registrationContext(id);
    if (context.scopeHash !== scopeHash || intent.read()?.stop) deny();
    return context;
  };
  return Object.freeze({
    async submit(input) {
      const { spec, documentsHash } = fresh();
      const policy = checkBoundedExecutorAdmission({ ...input, now: Date.now() });
      const { task, project } = input;
      if (
        !policy.ok ||
        policy.scopeDigest !== spec.scopeDigest ||
        policy.budgetBasis !== (r.executorId === 'main' ? 'owner-unlimited' : 'owner-task-budget') ||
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
        project.ordinaryFree.sourceCommit !== spec.documents.sourceCommit ||
        !isDeepStrictEqual(
          project.ordinaryFree.files,
          spec.documents.files.map((f) => f.path),
        ) ||
        project.ordinaryFree.expectedFile !== spec.documents.expectedFile ||
        (await protocol.negotiate(true, true)) !== 'v3'
      )
        deny();
      const { brief } = await readOrdinaryBrief({
        task,
        profile: project.ordinaryFree,
        attempt: { ordinaryAdmission: { trackerRev: r.expectedRev } },
        taskService: admission,
        taskRef: e.ref,
      });
      if (brief !== spec.documents.brief) deny();
      const stillReady = () => fresh().documentsHash === documentsHash && Date.now() < policy.expiresAt;
      if (!stillReady()) deny();
      return beginSupervisedAttempt({
        intent,
        reserve: () => command('reserve'),
        stillReady,
        launch: (save) => launch(e.ref, e.devId, r, save),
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
    async stop() {
      intent.stop();
      const physical = await command('stop');
      if (!['cancelled-reserved-held', 'drained-held', 'stop-acked'].includes(physical.state))
        return { state: 'held', physical };
      if (!intent.read().receipt && intent.read().phase === 'start-intent') {
        intent.recoverForStop(await inspection.inspectStart(e.ref, e.devId, r));
      }
      const receipt = intent.receipt();
      const control = await protocol.revoke(receipt, r.invocation);
      return { physical, control };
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
      if (intent.read()?.phase !== 'registered' || intent.read().stop) deny();
      const state = await command('inspect');
      if (state.state !== 'drained-held' || state.drained !== true) deny();
      return controller.tick();
    },
    hold: () => command('mode', 'hold'),
    release: () => command('release'),
  });
}
