import { ordinaryContract, LOCAL_CODE_PROFILE } from './ordinary-execution.mjs';
import { readOrdinaryBrief } from './ordinary-tracker-admission.mjs';
import { REASONS } from './instance.mjs';
import { terminalIntent, validateTerminalReconciliationReceipt } from './terminal-reconciliation.mjs';
import { isDeepStrictEqual } from 'node:util';

// Изолированный вход контроллера. Планировщик его не включает.
export async function startOrdinaryReconciliation({
  client,
  tracker,
  claimIdentity,
  branch,
  invocation,
  store,
  ...context
}) {
  const profile = ordinaryContract(context);
  const { task, attempt } = context;
  const admission = attempt.ordinaryAdmission;
  if (
    profile.profile !== LOCAL_CODE_PROFILE ||
    task.cancelRequested ||
    task.status !== 'running' ||
    attempt.executorId !== admission.executorId ||
    !isDeepStrictEqual(task.attempts.at(-1), attempt)
  )
    throw new Error('Нет текущей обычной попытки');
  const { brief, rev } = await readOrdinaryBrief({ tracker, task, attempt, profile });
  const { db } = store;
  db.exec(`create table if not exists ordinary_start_intent(
    queue_id text not null, attempt integer not null, claim text unique not null,
    invocation text unique not null, admission text not null, receipt text, granted integer not null default 0,
    primary key(queue_id,attempt))`);
  if (!isDeepStrictEqual(task, store.get(task.id))) throw new Error('Локальное назначение изменилось');
  db.prepare('insert into ordinary_start_intent(queue_id,attempt,claim,invocation,admission) values(?,?,?,?,?)').run(
    task.id,
    attempt.number,
    claimIdentity,
    invocation,
    JSON.stringify(admission),
  );
  const started = await client.startExclusive(
    {
      devId: task.devId,
      queueId: task.id,
      generation: task.queueGeneration,
      project: task.project,
      attempt: attempt.number,
      claimIdentity,
      baseRev: rev,
      holder: 'ocworker',
      executorId: admission.executorId,
      profileId: admission.profileId,
    },
    branch,
    invocation,
    (receipt) => {
      if (!isDeepStrictEqual(task, store.get(task.id))) return false;
      return (
        db
          .prepare('update ordinary_start_intent set receipt=? where claim=? and invocation=? and receipt is null')
          .run(JSON.stringify(receipt), claimIdentity, invocation).changes === 1
      );
    },
  );
  if (started.state !== 'started') throw new Error('Нет точной квитанции запуска');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (
      !isDeepStrictEqual(task, store.get(task.id)) ||
      db
        .prepare(
          'update ordinary_start_intent set granted=1 where claim=? and receipt=? and invocation=? and granted=0',
        )
        .run(claimIdentity, JSON.stringify(started.receipt), invocation).changes !== 1
    )
      throw new Error('Право запуска не подтверждено');
    const attempts = task.attempts.slice();
    attempts[attempts.length - 1] = { ...attempt, invocation, startReceipt: started.receipt };
    store.update(task.id, { attempts });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { brief, receipt: started.receipt };
}

// Только локальный результат без доставки. Читаем полное хранилище закрытого контура.
function localControllerRecord(store, binding, invocation) {
  const { start } = binding;
  const task = store.get(start.queueId);
  const grant = store.db
    .prepare('select * from ordinary_start_intent where claim=? and invocation=? and granted=1')
    .get(start.claimIdentity, invocation);
  if (
    !grant ||
    grant.queue_id !== start.queueId ||
    grant.attempt !== start.attempt ||
    !isDeepStrictEqual(JSON.parse(grant.receipt), start) ||
    !isDeepStrictEqual(JSON.parse(grant.admission), task?.attempts.at(-1)?.ordinaryAdmission)
  )
    return null;
  const attempt = task?.attempts.at(-1);
  const result = store.attemptResult(start.queueId, start.attempt);
  const release = store.attemptRelease(start.queueId, start.attempt);
  if (
    !task ||
    task.devId !== start.devId ||
    task.project !== start.project ||
    task.queueGeneration !== start.generation ||
    task.waitNetwork ||
    task.nvidiaFailover ||
    task.loop ||
    attempt?.number !== start.attempt ||
    attempt.ordinaryAdmission?.queueId !== start.queueId ||
    task.cancelRequested ||
    task.notBefore ||
    attempt.ordinaryAdmission.profileId !== LOCAL_CODE_PROFILE ||
    attempt.ordinaryAdmission.devId !== start.devId ||
    attempt.ordinaryAdmission.generation !== start.generation ||
    attempt.ordinaryAdmission.trackerRev + 1 !== start.committedRev ||
    attempt.ordinaryAdmission.project !== start.project ||
    attempt.executorId !== 'freellmapi' ||
    attempt.ordinaryAdmission.executorId !== attempt.executorId ||
    !isDeepStrictEqual(attempt.startReceipt, start) ||
    attempt.invocation !== invocation ||
    attempt.outcome !== task.status ||
    attempt.pilot ||
    attempt.recovery ||
    task.recovery ||
    result?.outcome !== task.status ||
    result.result?.runnerOutcome !== task.status ||
    result.result?.attemptNumber !== start.attempt ||
    result.result?.executionProfile !== LOCAL_CODE_PROFILE ||
    result.result?.project !== task.project ||
    result.result?.stageEvidence?.claimOutcomeUncertain ||
    result.result?.retryable ||
    result.result?.resumeable ||
    result.result?.dependencyBlocked ||
    result.result?.network ||
    store.list().some((other) => other.devId === start.devId && other.id !== task.id)
  )
    return null;
  let outcome;
  if (task.status === 'failed') {
    if (
      release ||
      result.result?.ok !== false ||
      result.result?.claimOutcomeUncertain ||
      result.result?.error !== 'local-validation-failed' ||
      result.reason !== REASONS.failed
    )
      return null;
    outcome = 'failed';
  } else {
    if (
      task.status !== 'completed' ||
      result.result?.ok !== true ||
      release?.ready !== false ||
      release.checks !== 'not-run' ||
      release.delivery !== 'pilot-hold' ||
      result.result.ordinaryReview !== 'ordinary-review.json'
    )
      return null;
    if (result.result.completionKind === 'handoff' && result.result.warning) outcome = 'partial';
    else if (!result.result.warning && !result.result.completionKind) outcome = 'success';
    else return null;
  }
  const issuedAt = Date.now();
  return {
    binding,
    invocation,
    issuedAt,
    validUntil: issuedAt + 30000,
    outcome,
    released: true,
    exclusiveTerminal: true,
  };
}

// Устанавливается только при явном открытии изолированного хранилища.
// Ограничения видны и соединениям, открытым до резервирования.
const inconsistentIdentity = (row) => `
 json_type(${row}.data,'$.devId') is not 'integer' or
 exists(select 1 from json_each(${row}.data) group by key having count(*)>1) or
 json_extract(${row}.data,'$.devId') is not ${row}.dev_id or
 json_extract(${row}.data,'$.id') is not ${row}.id or
 json_extract(${row}.data,'$.project') is not ${row}.project or
 json_extract(${row}.data,'$.status') is not ${row}.status`;
const schema = `
create table if not exists ordinary_terminal_lock(
 dev_id integer not null, queue_id text not null, claim text primary key,
 completion text unique not null, record text not null, stopping integer not null default 0, decision text
);
create table if not exists ordinary_terminal_send(
 claim text primary key not null references ordinary_terminal_lock(claim)
);
create unique index if not exists ordinary_terminal_active on ordinary_terminal_lock(dev_id) where decision is null;
create trigger if not exists ordinary_terminal_insert_v2 before insert on tasks
when ${inconsistentIdentity('new')} or exists(select 1 from ordinary_terminal_lock where decision is null and (dev_id=new.dev_id or queue_id=new.id))
begin select raise(abort,'Ожидается решение Pack'); end;
create trigger if not exists ordinary_terminal_update_v2 before update on tasks
when ${inconsistentIdentity('new')} or exists(select 1 from ordinary_terminal_lock where decision is null and
 (dev_id in (old.dev_id,new.dev_id) or queue_id in (old.id,new.id)))
begin select raise(abort,'Ожидается решение Pack'); end;
create trigger if not exists ordinary_terminal_delete before delete on tasks
when exists(select 1 from ordinary_terminal_lock where decision is null and (dev_id=old.dev_id or queue_id=old.id))
begin select raise(abort,'Ожидается решение Pack'); end;
`;

export function openOrdinaryReservations(store, client) {
  if (typeof client?.revoke !== 'function' || typeof client.readReceipt !== 'function')
    throw new Error('Нужен упорядоченный протокол Pack');
  const { db } = store;
  db.exec(schema);
  const find = db.prepare('select record,decision,stopping from ordinary_terminal_lock where claim=?');
  const insert = db.prepare(
    'insert into ordinary_terminal_lock(dev_id,queue_id,claim,completion,record) values(?,?,?,?,?)',
  );
  // Только новая резервация получает право на одну отправку. Старые записи остаются на сверке.
  const grant = db.prepare('insert into ordinary_terminal_send values(?)');
  const consume = db.prepare(`delete from ordinary_terminal_send where claim=? and exists(
    select 1 from ordinary_terminal_lock where claim=ordinary_terminal_send.claim
    and record=? and stopping=0 and decision is null)`);
  const settle = db.prepare(
    'update ordinary_terminal_lock set decision=? where claim=? and record=? and decision is null',
  );
  function requireAutocommit() {
    if (db.isTransaction !== false) throw new Error('Согласование требует отдельной транзакции');
  }
  const controller = {
    reserve(binding, invocation) {
      const { start, completionId, fence } = binding;
      terminalIntent(start, fence, completionId);
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = find.get(start.claimIdentity);
        let record;
        if (existing) {
          record = JSON.parse(existing.record);
          if (
            existing.stopping ||
            existing.decision !== null ||
            record.invocation !== invocation ||
            !isDeepStrictEqual(record.binding, binding)
          )
            throw new Error('Попытка уже связана с другим решением');
        } else {
          if (db.prepare(`select 1 from tasks where ${inconsistentIdentity('tasks')} limit 1`).get())
            throw new Error('Несогласованные данные очереди');
          record = localControllerRecord(store, binding, invocation);
          if (record) {
            insert.run(start.devId, start.queueId, start.claimIdentity, completionId, JSON.stringify(record));
            grant.run(start.claimIdentity);
          }
        }
        db.exec('COMMIT');
        return record;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    pending() {
      return db
        .prepare('select record from ordinary_terminal_lock where decision is null')
        .all()
        .map((row) => JSON.parse(row.record));
    },
    async deliver(intent) {
      requireAutocommit();
      const row = find.get(intent.claimIdentity);
      if (!row) return { state: 'held' };
      const {
        binding: { start, completionId, fence },
      } = JSON.parse(row.record);
      const sealed = terminalIntent(start, fence, completionId);
      if (!isDeepStrictEqual(intent, sealed)) return { state: 'conflict' };
      if (row.decision !== null) {
        const decision = JSON.parse(row.decision);
        return decision.state === 'committed' ? decision : { state: 'held' };
      }
      if (row.stopping) return { state: 'held' };
      if (!consume.run(start.claimIdentity, row.record).changes) return controller.resolve(start.claimIdentity);
      const result = await client.deliver(sealed);
      return result.state === 'committed' ? controller.resolve(start.claimIdentity) : result;
    },
    async resume(claim) {
      requireAutocommit();
      const row = find.get(claim);
      if (!row) return { state: 'held' };
      if (row.stopping || row.decision !== null) return controller.resolve(claim);
      const {
        binding: { start, fence, completionId },
      } = JSON.parse(row.record);
      if (start.claimIdentity !== claim) return { state: 'conflict' };
      return controller.deliver(terminalIntent(start, fence, completionId));
    },
    async resolve(claim, { cancel = false } = {}) {
      requireAutocommit();
      // Фиксируем остановку до сети. После сбоя можно только подтвердить исход или повторить отзыв.
      if (cancel)
        db.prepare('update ordinary_terminal_lock set stopping=1 where claim=? and decision is null').run(claim);
      const row = find.get(claim);
      if (!row) throw new Error('Нет резервирования попытки');
      if (row.decision !== null) return JSON.parse(row.decision);
      const {
        binding: { start, completionId, fence },
      } = JSON.parse(row.record);
      const intent = terminalIntent(start, fence, completionId);
      let decision;
      if (row.stopping && (await client.revoke(start)).state === 'revoked') decision = { state: 'revoked' };
      else {
        const receipt = validateTerminalReconciliationReceipt(await client.readReceipt(intent), intent);
        if (!receipt) return { state: 'unknown' };
        decision = { state: 'committed', receipt };
      }
      requireAutocommit();
      settle.run(JSON.stringify(decision), claim, row.record);
      return JSON.parse(find.get(claim).decision);
    },
  };
  return controller;
}
