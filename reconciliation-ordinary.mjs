import { ordinaryContract, LOCAL_CODE_PROFILE } from './ordinary-execution.mjs';
import { readOrdinaryBrief } from './ordinary-tracker-admission.mjs';
import { REASONS } from './instance.mjs';
import { terminalIntent, validateTerminalReconciliationReceipt } from './terminal-reconciliation.mjs';
import { sign } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const startSchema = `create table if not exists ordinary_start_scope(
    claim text primary key not null, principal text not null, branch text not null, quota_id integer
  );
  create table if not exists ordinary_start_intent(
    queue_id text not null, attempt integer not null, claim text unique not null,
    invocation text unique not null, admission text not null, receipt text, granted integer not null default 0,
    primary key(queue_id,attempt))`;

function attemptQuotas(db, id, number) {
  return db
    .prepare('select id,status from quota_reservations where task_id=? and attempt_id=?')
    .all(id, String(number));
}

// Изолированный вход контроллера. Планировщик его не включает.
export async function startOrdinaryReconciliation({
  client,
  tracker,
  claimIdentity,
  principal,
  branch,
  invocation,
  store,
  ...context
}) {
  const profile = ordinaryContract(context);
  const { task, attempt } = context;
  const admission = attempt.ordinaryAdmission;
  if (
    typeof client?.publishEvidence !== 'function' ||
    typeof principal !== 'string' ||
    !principal.trim() ||
    typeof branch !== 'string' ||
    !branch.trim() ||
    profile.profile !== LOCAL_CODE_PROFILE ||
    task.cancelRequested ||
    task.status !== 'running' ||
    attempt.executorId !== admission.executorId ||
    !isDeepStrictEqual(task.attempts.at(-1), attempt)
  )
    throw new Error('Нет текущей обычной попытки');
  // Адресный допуск не заменяет проверку фактического провайдера планировщика.
  if (attempt.provider !== admission.executorId) throw Error('Нет точной квитанции запуска: провайдер не совпадает');
  const { brief, rev } = await readOrdinaryBrief({ tracker, task, attempt, profile });
  const { db } = store;
  requireAutocommit(db);
  db.exec(startSchema);
  if (!isDeepStrictEqual(task, store.get(task.id))) throw new Error('Локальное назначение изменилось');
  db.prepare('insert into ordinary_start_intent(queue_id,attempt,claim,invocation,admission) values(?,?,?,?,?)').run(
    task.id,
    attempt.number,
    claimIdentity,
    invocation,
    JSON.stringify(admission),
  );
  // Worker.launch записывает ссылку в попытку только после возврата исполнителя.
  const quotas = attemptQuotas(db, task.id, attempt.number);
  if (quotas.length > 1 || (quotas.length === 1 && quotas[0].status !== 'active'))
    throw Error('Неоднозначный резерв попытки');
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
      requireAutocommit(db);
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
      !isDeepStrictEqual(quotas, attemptQuotas(db, task.id, attempt.number)) ||
      db
        .prepare(
          'update ordinary_start_intent set granted=1 where claim=? and receipt=? and invocation=? and granted=0',
        )
        .run(claimIdentity, JSON.stringify(started.receipt), invocation).changes !== 1
    )
      throw new Error('Право запуска не подтверждено');
    db.prepare('insert into ordinary_start_scope values(?,?,?,?)').run(
      claimIdentity,
      principal,
      branch,
      quotas[0]?.id ?? null,
    );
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
  const scope = store.db.prepare('select quota_id from ordinary_start_scope where claim=?').get(start.claimIdentity);
  const quotas = attemptQuotas(store.db, task.id, start.attempt);
  if (
    !scope ||
    (attempt.quotaReservationId ?? null) !== scope.quota_id ||
    (scope.quota_id === null
      ? quotas.length !== 0
      : quotas.length !== 1 || quotas[0].id !== scope.quota_id || !['released', 'settled'].includes(quotas[0].status))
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
create table if not exists ordinary_terminal_statement(
 claim text primary key not null references ordinary_terminal_lock(claim),
 payload text not null, signature blob not null
);
create table if not exists ordinary_terminal_send(
 claim text primary key not null references ordinary_terminal_lock(claim)
);
create unique index if not exists ordinary_terminal_active on ordinary_terminal_lock(dev_id) where decision is null;
create trigger if not exists ordinary_terminal_quota_insert before insert on quota_reservations
when exists(select 1 from ordinary_terminal_lock where decision is null and queue_id=new.task_id)
begin select raise(abort,'Ожидается решение Pack'); end;
create trigger if not exists ordinary_terminal_quota_update before update on quota_reservations
when exists(select 1 from ordinary_terminal_lock where decision is null and queue_id in (old.task_id,new.task_id))
begin select raise(abort,'Ожидается решение Pack'); end;
create trigger if not exists ordinary_terminal_quota_delete before delete on quota_reservations
when exists(select 1 from ordinary_terminal_lock where decision is null and queue_id=old.task_id)
begin select raise(abort,'Ожидается решение Pack'); end;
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

function requireAutocommit(db) {
  if (db.isTransaction !== false) throw new Error('Согласование требует отдельной транзакции');
}

function confirmsPair(record, reply) {
  const proof = reply?.proof;
  if (
    !proof ||
    !Number.isSafeInteger(reply.validUntil) ||
    reply.validUntil <= Date.now() ||
    reply.validUntil > record.validUntil ||
    !isDeepStrictEqual(reply.binding, record.binding) ||
    proof.invocation !== record.invocation ||
    proof.safeTerminal !== true ||
    proof.noCompetingClaim !== true
  )
    return false;
  if (record.outcome === 'success')
    return proof.kind === 'accepted' && proof.deliverySatisfied === true && proof.reportId === record.binding.reportId;
  return ['failed', 'partial'].includes(record.outcome) && proof.kind === 'releasable' && proof.safeToReturn === true;
}

export function openOrdinaryReservations(store, client, { tracker, principal, signingKey, active = () => true } = {}) {
  if (typeof client?.revoke !== 'function' || typeof client.readReceipt !== 'function')
    throw new Error('Нужен упорядоченный протокол Pack');
  const { db } = store;
  if (typeof principal !== 'string' || !principal.trim()) throw Error('Не указан контроллер попытки');
  requireAutocommit(db);
  db.exec(startSchema);
  db.exec(schema);
  const own = "json_extract(record,'$.binding.principal')=?";
  const lookup = db.prepare('select record,decision,stopping from ordinary_terminal_lock where claim=? and ' + own);
  const find = (claim) => lookup.get(claim, principal);
  const insert = db.prepare(
    'insert into ordinary_terminal_lock(dev_id,queue_id,claim,completion,record) values(?,?,?,?,?)',
  );
  // Только новая резервация получает право на одну отправку. Старые записи остаются на сверке.
  const grant = db.prepare('insert into ordinary_terminal_send values(?)');
  const statement = db.prepare(`select payload,signature from ordinary_terminal_statement
    join ordinary_terminal_send using(claim) where claim=?`);
  const seal = db.prepare('insert into ordinary_terminal_statement values(?,?,?)');
  const consume = db.prepare(`delete from ordinary_terminal_send where claim=?
    and not exists(select 1 from settings where key='paused' and value='true') and exists(
    select 1 from ordinary_terminal_lock where claim=ordinary_terminal_send.claim
    and record=? and stopping=0 and decision is null
    and exists(select 1 from ordinary_start_scope s where s.claim=ordinary_terminal_lock.claim and s.principal=?))`);
  const settle = db.prepare(
    'update ordinary_terminal_lock set decision=? where claim=? and record=? and decision is null',
  );
  const eligible = `select i.claim,i.receipt,i.invocation,s.branch
    from ordinary_start_intent i join ordinary_start_scope s using(claim)
    join attempt_results r on r.task_id=i.queue_id and r.number=i.attempt
    join tasks t on t.id=i.queue_id and t.status=r.outcome
    where i.granted=1 and s.principal=? and r.outcome in ('completed','failed')`;
  function reserve(fields, row, source) {
    const { invocation } = row;
    const { start, fence } = fields;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!active() || store.paused() || !isDeepStrictEqual(row, source.get(principal, start.claimIdentity))) {
        db.exec('ROLLBACK');
        return null;
      }
      const existing = find(start.claimIdentity);
      let record;
      if (existing) {
        record = JSON.parse(existing.record);
        if (
          existing.stopping ||
          existing.decision !== null ||
          record.invocation !== invocation ||
          record.validUntil <= Date.now() ||
          !isDeepStrictEqual(record.binding, { ...fields, completionId: record.binding.completionId })
        )
          record = null;
      } else {
        if (db.prepare(`select 1 from tasks where ${inconsistentIdentity('tasks')} limit 1`).get())
          throw new Error('Несогласованные данные очереди');
        const { completionId } = terminalIntent(start, fence);
        record = localControllerRecord(store, { ...fields, completionId }, invocation);
        if (record) {
          insert.run(start.devId, start.queueId, start.claimIdentity, completionId, JSON.stringify(record));
          if (signingKey?.type !== 'private' || signingKey.asymmetricKeyType !== 'ed25519')
            throw Error('Нет локальной подписи контроллера');
          const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'controller', record });
          seal.run(start.claimIdentity, payload, sign(null, Buffer.from(payload), signingKey));
          grant.run(start.claimIdentity);
        }
      }
      db.exec('COMMIT');
      return record;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const controller = {
    candidates() {
      requireAutocommit(db);
      return db
        .prepare(
          eligible + ' and not exists(select 1 from ordinary_terminal_lock l where l.claim=i.claim) order by i.rowid',
        )
        .all(principal)
        .map((row) => row.claim);
    },
    async prepare(claim) {
      requireAutocommit(db);
      const source = db.prepare(eligible + ' and i.claim=?');
      const row = source.get(principal, claim);
      if (!row || !tracker) return null;
      const start = JSON.parse(row.receipt);
      if (start.claimIdentity !== claim || !localControllerRecord(store, { start }, row.invocation)) return null;
      const exact = await client.readStart({
        ...start,
        invocation: row.invocation,
        branch: row.branch,
        baseRev: start.committedRev - 1,
      });
      if (!isDeepStrictEqual(start, exact)) return null;
      const fence = await client.readFence(start);
      if (!fence) return null;
      const { task, notes } = await tracker.request('GET', 'tasks/' + start.devId);
      const report = Array.isArray(notes) && notes.findLast((n) => n.kind === 'report');
      if (
        task?.id !== start.devId ||
        task.project !== start.project ||
        task.queueGeneration !== start.generation ||
        task.status !== 'doing' ||
        task.rev !== start.committedRev ||
        task.branch !== row.branch ||
        task.assignee !== start.holder ||
        task.claimId ||
        report?.task !== start.devId ||
        !Number.isSafeInteger(report.id) ||
        report.id < 1 ||
        !/^ordinary-review[.]json sha256 [a-f0-9]{64}$/.test(report.text) ||
        (await client.readFence(start)) !== fence
      )
        return null;
      requireAutocommit(db);
      // После последнего await выбираем единственное завершение под той же блокировкой, что и резерв.
      return reserve({ principal, start, fence, reportId: report.id }, row, source);
    },
    pending() {
      return db
        .prepare('select record from ordinary_terminal_lock where decision is null and ' + own)
        .all(principal)
        .map((row) => JSON.parse(row.record));
    },
    async deliver(intent) {
      requireAutocommit(db);
      const row = find(intent.claimIdentity);
      if (!row) return { state: 'held' };
      const record = JSON.parse(row.record);
      const { start, completionId, fence } = record.binding;
      const sealed = terminalIntent(start, fence, completionId);
      if (!isDeepStrictEqual(intent, sealed)) return { state: 'conflict' };
      if (row.decision !== null) {
        const decision = JSON.parse(row.decision);
        return decision.state === 'committed' ? decision : { state: 'held' };
      }
      if (row.stopping) return { state: 'held' };
      const saved = statement.get(start.claimIdentity);
      // После расходования разрешения остаётся только чтение точной квитанции.
      if (!saved || !(record.validUntil > Date.now())) return controller.resolve(start.claimIdentity);
      if (
        typeof client.publishEvidence !== 'function' ||
        saved.payload !== JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'controller', record })
      )
        return { state: 'held' };
      let reply;
      try {
        const envelope = {
          payload: saved.payload,
          signature: Buffer.from(saved.signature).toString('base64'),
        };
        reply = await client.publishEvidence(record.binding, 'controller', envelope);
      } catch {
        return { state: 'unknown' };
      }
      requireAutocommit(db);
      if (!active() || store.paused() || !confirmsPair(record, reply) || !(record.validUntil > Date.now()))
        return { state: 'held' };
      if (!consume.run(start.claimIdentity, row.record, principal).changes)
        return controller.resolve(start.claimIdentity);
      const result = await client.deliver(sealed);
      return result.state === 'committed' ? controller.resolve(start.claimIdentity) : result;
    },
    async resume(claim) {
      requireAutocommit(db);
      const row = find(claim);
      if (!row) return { state: 'held' };
      if (row.stopping || row.decision !== null) return controller.resolve(claim);
      const {
        binding: { start, fence, completionId },
      } = JSON.parse(row.record);
      if (start.claimIdentity !== claim) return { state: 'conflict' };
      return controller.deliver(terminalIntent(start, fence, completionId));
    },
    async resolve(claim, { cancel = false } = {}) {
      requireAutocommit(db);
      // Фиксируем остановку до сети. После сбоя можно только подтвердить исход или повторить отзыв.
      if (cancel)
        db.prepare('update ordinary_terminal_lock set stopping=1 where claim=? and decision is null and ' + own).run(
          claim,
          principal,
        );
      const row = find(claim);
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
      requireAutocommit(db);
      settle.run(JSON.stringify(decision), claim, row.record);
      return JSON.parse(find(claim).decision);
    },
  };
  return controller;
}
