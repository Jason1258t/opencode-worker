import { ENGINEERING_PROFILE, validEngineeringLaunchAuthorization } from './src/common/index.mjs';
// Fixed canary adapter. No automatic import, scheduler registration or credentials.
import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { terminalIntent, validateTerminalReconciliationReceipt } from './terminal-reconciliation.mjs';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX32 = /^[a-f0-9]{32}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const SLUG = /^[a-z][a-z0-9-]{0,47}$/;
const CGROUP = /^\/system\.slice\/[a-zA-Z0-9_.-]{1,120}\.service$/;
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const xmatch = (v, pattern) => typeof v === 'string' && pattern.test(v);
const keys = (v, shape) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join(',') === shape;
const fields = (a, b) => a && Object.keys(b).every((key) => a[key] === b[key]);
const exact = (a, b) => keys(a, Object.keys(b).sort().join(',')) && fields(a, b);
const TERMINAL = 'admission,boot,cgroup,exit,invocation,phase';
const ADMISSION = 'attempt,devId,expiresAt,generation,id,project,version';
const LAUNCH = 'admission,boot,cgroup,invocation,pid';
const START = 'attempt,claimIdentity,committedRev,devId,generation,holder,project,queueId,schema,state';
const SCOPE = 'admissionId,attempt,checkerId,devId,executorId,generation,profileId,project,queueId';
const EFFECT = 'binding,checkerId,checks,delivery,fence,kind,recordedAt,reportId,schema';
const pendingWitnesses = new Set(['held-no-definitive-exit', 'held-not-empty', 'held-no-trusted-effect']);
const unsafeWitnesses = new Set(['held-invocation', 'held-cancelled-unconfirmed', 'held-cgroup-unobserved']);

function validScope(s) {
  return (
    keys(s, SCOPE) &&
    xmatch(s.admissionId, HEX32) &&
    xmatch(s.queueId, UUID) &&
    [s.devId, s.generation, s.attempt].every(positive) &&
    [s.project, s.profileId, s.checkerId].every((v) => xmatch(v, SLUG)) &&
    ['main', 'freellmapi'].includes(s.executorId)
  );
}
function input(spec, scope, now) {
  if (
    !keys(
      spec,
      scope.profileId === ENGINEERING_PROFILE && Object.hasOwn(spec ?? {}, 'launchAuthorization')
        ? 'executorId,launch,launchAuthorization,profileId,queuedRev,startReceipt'
        : 'executorId,launch,profileId,queuedRev,startReceipt',
    ) ||
    spec.executorId !== scope.executorId ||
    spec.profileId !== scope.profileId ||
    !positive(spec.queuedRev)
  )
    throw new TypeError('Invalid controller admission');
  const { launch, startReceipt } = spec;
  const a = launch?.admission;
  if (
    !keys(launch, LAUNCH) ||
    !keys(a, ADMISSION) ||
    !fields(a, {
      id: scope.admissionId,
      project: scope.project,
      devId: scope.devId,
      generation: scope.generation,
      attempt: scope.attempt,
      version: 1,
    }) ||
    !positive(a.expiresAt) ||
    a.expiresAt <= now ||
    (spec.launchAuthorization
      ? !validEngineeringLaunchAuthorization(spec.launchAuthorization, a.expiresAt, now)
      : a.expiresAt - now > 120_000) ||
    !xmatch(launch.boot, UUID) ||
    !xmatch(launch.invocation, HEX32) ||
    !xmatch(launch.cgroup, CGROUP) ||
    !xmatch(launch.pid, /^[1-9]\d{0,14}$/)
  )
    throw new TypeError('Missing exact trusted live launch binding');
  if (
    !keys(startReceipt, START) ||
    !xmatch(startReceipt.claimIdentity, UUID) ||
    !fields(startReceipt, {
      schema: 1,
      state: 'current',
      holder: 'ocworker',
      project: scope.project,
      devId: scope.devId,
      queueId: scope.queueId,
      generation: scope.generation,
      attempt: scope.attempt,
      committedRev: spec.queuedRev + 1,
    })
  )
    throw new TypeError('Missing exact Pack start receipt');
  return {
    admission: Object.fromEntries(ADMISSION.split(',').map((k) => [k, a[k]])),
    boot: launch.boot,
    invocation: launch.invocation,
    cgroup: launch.cgroup,
    pid: launch.pid,
    receipt: Object.fromEntries(START.split(',').map((k) => [k, startReceipt[k]])),
    ...(spec.launchAuthorization && { launchAuthorization: spec.launchAuthorization }),
  };
}

function witnessState(w, d) {
  if (w == null || (keys(w, 'phase') && pendingWitnesses.has(w.phase))) return 'pending';
  if (keys(w, 'phase') && unsafeWitnesses.has(w.phase)) return 'unsafe';
  if (
    !keys(w, TERMINAL) ||
    !exact(w.admission, d.admission) ||
    !fields(w, { boot: d.boot, invocation: d.invocation, cgroup: d.cgroup })
  )
    return 'mismatch';
  if (['verified-synthetic-effect', 'process-exited-success'].includes(w.phase) && w.exit === 0) return 'accepted';
  if (w.phase === 'definitive-process-failure' && Number.isSafeInteger(w.exit) && w.exit > 0 && w.exit <= 255)
    return 'releasable';
  return 'mismatch';
}

function effectBinding(d, scope) {
  const r = d.receipt;
  return {
    admissionId: d.admission.id,
    executorId: scope.executorId,
    profileId: scope.profileId,
    boot: d.boot,
    invocation: d.invocation,
    cgroup: d.cgroup,
    claimIdentity: r.claimIdentity,
    queueId: r.queueId,
    generation: r.generation,
    attempt: r.attempt,
    devId: r.devId,
    project: r.project,
    baseRev: r.committedRev,
  };
}
function effectState(e, binding, checker, wanted, registeredAt, now) {
  if (e == null) return 'pending';
  if (
    !keys(
      e,
      binding.profileId === ENGINEERING_PROFILE && Object.hasOwn(e, 'completionId')
        ? 'binding,checkerId,checks,completionId,delivery,fence,kind,recordedAt,reportId,schema'
        : EFFECT,
    ) ||
    (e.completionId !== undefined && !xmatch(e.completionId, UUID)) ||
    e.schema !== 1 ||
    e.checkerId !== checker ||
    e.kind !== wanted ||
    !exact(e.binding, binding) ||
    !xmatch(e.fence, HEX64) ||
    !positive(e.recordedAt) ||
    e.recordedAt < registeredAt ||
    e.recordedAt > now
  )
    return 'mismatch';
  if (
    wanted === 'accepted' &&
    e.checks === 'passed' &&
    (binding.profileId === 'bounded-engineering-v1'
      ? checker === 'code-effect' && e.delivery === 'verified'
      : ['verified', 'not-required'].includes(e.delivery)) &&
    positive(e.reportId)
  )
    return 'review';
  if (
    wanted === 'releasable' &&
    e.checks === 'not-run' &&
    e.delivery === 'confirmed-no-effect' &&
    (e.reportId === null || (binding.profileId === 'bounded-docs-review-v1' && positive(e.reportId)))
  )
    return 'todo';
  return 'mismatch';
}

const table = `
create table if not exists canary (
  id integer primary key check(id=1), scope text not null, binding text not null, registered integer not null,
  deadline integer not null, state text not null, intent text, expected text, attempts integer not null default 0,
  lease text, lease_until integer, next_at integer not null default 0, outcome text, reason text
)`;
const proof = (row) => JSON.parse(row.binding);
const intentFor = (row) => JSON.parse(row.intent);
const token = {
  proofHold: 'held',
  'attempt-budget-exhausted': 'attempt-budget-exhausted',
  conflict: 'conflict',
  held: 'held',
  rejected: 'rejected',
};
function initializePrivateLedger(filename) {
  if (!isAbsolute(filename) || typeof process.getuid !== 'function')
    throw new TypeError('Private ledger path required');
  const owner = process.getuid();
  const dir = lstatSync(dirname(filename));
  if (!dir.isDirectory() || dir.uid !== owner || (dir.mode & 0o7777) !== 0o700)
    throw new Error('Canary ledger parent must be an owner-only directory');
  try {
    closeSync(openSync(filename, 'wx', 0o600));
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const file = lstatSync(filename);
  if (!file.isFile() || file.uid !== owner || file.nlink !== 1 || (file.mode & 0o7777) !== 0o600)
    throw new Error('Canary ledger must be a private controller file');
}
const summary = (r) =>
  r ? { state: r.state, attempts: r.attempts, ...(r.reason && { reason: r.reason }) } : { state: 'unbound' };

export function openReconciliationController({
  enabled = false,
  filename,
  scope,
  readWitness,
  readEffectReceipt,
  outbox,
  tracker,
  orderedControl = false,
  prepareDelivery,
  now = Date.now,
  timeoutMs = 20 * 60_000,
  leaseMs = 120_000,
  retryDelayMs = 5_000,
  maxAttempts = 2,
} = {}) {
  if (!enabled) return null;
  if (
    !validScope(scope) ||
    typeof filename !== 'string' ||
    typeof readWitness !== 'function' ||
    typeof readEffectReceipt !== 'function' ||
    typeof now !== 'function' ||
    !['enqueue', 'settle', 'hold'].every((k) => typeof outbox?.[k] === 'function') ||
    !['deliver', 'readReceipt'].every((k) => typeof tracker?.[k] === 'function') ||
    (orderedControl && typeof tracker.revoke !== 'function') ||
    (prepareDelivery !== undefined && typeof prepareDelivery !== 'function') ||
    !positive(timeoutMs) ||
    timeoutMs > 30 * 60_000 ||
    !positive(leaseMs) ||
    leaseMs > 120_000 ||
    !positive(retryDelayMs) ||
    !positive(maxAttempts) ||
    maxAttempts > 3
  )
    throw new TypeError('Dedicated fixed canary, authority readers and private stores are required');
  scope = Object.freeze({ ...scope });
  // The protocol family is durable: a guarded store must not reopen in v1.
  const scopeFields = Object.fromEntries(SCOPE.split(',').map((k) => [k, scope[k]]));
  const scopeBytes = JSON.stringify(orderedControl ? { ...scopeFields, control: 'server-cas-v1' } : scopeFields);
  // Composition must supply a private controller-owned db path; neither runner paths nor arbitrary
  // production env are consulted. One retained row per controller DB, with no automatic purge/reuse.
  initializePrivateLedger(filename);
  const db = new DatabaseSync(filename);
  db.exec('pragma journal_mode=wal; pragma busy_timeout=1000; ' + table);
  const read = db.prepare('select * from canary where id=1');
  const get = () => {
    const row = read.get();
    if (row && row.scope !== scopeBytes) throw new Error('Canary store is bound to another scope');
    return row;
  };
  try {
    get();
  } catch (error) {
    db.close();
    throw error;
  }
  const register = db.prepare(
    "insert into canary (id,scope,binding,registered,deadline,state) values(1,?,?,?,?,'admitted') on conflict(id) do nothing",
  );
  const save = db.prepare("update canary set state='sealed',intent=?,expected=? where id=1 and state='admitted'");
  const held = db.prepare("update canary set state='held',reason=? where id=1 and state='admitted'");
  const take = db.prepare(`update canary set attempts=attempts+?,lease=?,lease_until=?
    where id=1 and state='sealed' and attempts=? and next_at<=? and (lease_until is null or lease_until<=?)`);
  const finish = db.prepare(
    "update canary set state=?,reason=?,outcome=?,lease=null,lease_until=null where id=1 and state='sealed' and lease=?",
  );
  const wait = db.prepare(
    "update canary set lease=null,lease_until=null,next_at=? where id=1 and state='sealed' and lease=?",
  );
  const beginStop = db.prepare(
    "update canary set state='stopping',reason=? where id=1 and state in ('admitted','sealed')",
  );
  const settleStop = db.prepare(
    "update canary set state=?,reason=?,outcome=?,lease=null,lease_until=null where id=1 and state='stopping'",
  );

  function recordAdmission(spec) {
    const t = now();
    const bytes = JSON.stringify(input(spec, scope, t));
    register.run(scopeBytes, bytes, t, t + timeoutMs);
    const row = get();
    if (row.scope !== scopeBytes || row.binding !== bytes)
      throw new Error('Cannot replace the fixed trusted launch binding');
    return summary(row);
  }
  async function seal() {
    const row = get();
    if (!row || row.state !== 'admitted') return row;
    const d = proof(row);
    const target = Object.freeze(effectBinding(d, scope));
    let ws;
    try {
      ws = witnessState(await readWitness(target), d);
    } catch {
      ws = 'pending';
    }
    if (ws === 'unsafe') held.run('terminal-witness-unsafe');
    else if (ws === 'mismatch') held.run('terminal-witness-mismatch');
    else if (now() >= row.deadline) held.run('proof-timeout');
    else if (ws !== 'pending') {
      let e;
      try {
        e = await readEffectReceipt(target);
      } catch {
        /* No independent proof yet. */
      }
      const state = effectState(e, target, scope.checkerId, ws, row.registered, now());
      if (state === 'mismatch') held.run('effect-receipt-mismatch');
      else if (now() >= row.deadline) held.run('proof-timeout');
      else if (state !== 'pending') {
        // Seal the independently observed fence exactly once; no tracker refresh/re-fence path.
        save.run(JSON.stringify(terminalIntent(d.receipt, e.fence, e.completionId)), state);
      }
    }
    return get();
  }

  function flush(row) {
    if (!row?.intent) return;
    const intent = intentFor(row);
    outbox.enqueue(intent);
    if (row.state === 'committed') {
      if (row.reason === 'historical-accepted-recovery') outbox.recoverAccepted(intent, JSON.parse(row.outcome));
      else outbox.settle(intent, JSON.parse(row.outcome));
    }
    if (row.state === 'held') outbox.hold(intent, token[row.reason] ?? token.proofHold);
  }

  async function stop(reason = 'operator-request') {
    // The local state first disables sends and resealing, but is not a successful stop
    // acknowledgement. Only Pack can order the stop against an in-flight terminal POST.
    beginStop.run(reason);
    let row = get();
    // A previous fail-closed revoke can later acquire a verified historical
    // accepted-effect receipt. Read-only recovery is exact (same immutable intent),
    // never a new arm/send. No legacy or no-effect held intent is reopened.
    if (
      scope.profileId === ENGINEERING_PROFILE &&
      row?.intent &&
      row.expected === 'review' &&
      ['stopping', 'held'].includes(row.state)
    ) {
      const intent = intentFor(row);
      let receipt;
      try {
        receipt = validateTerminalReconciliationReceipt(await tracker.readReceipt(intent), intent);
      } catch {}
      if (receipt?.status === 'review') {
        db.prepare(
          "update canary set state='committed',reason='historical-accepted-recovery',outcome=?,lease=null,lease_until=null where id=1 and state in ('stopping','held') and intent=? and expected='review'",
        ).run(JSON.stringify(receipt), row.intent);
        row = get();
        flush(row);
        return summary(row);
      }
    }
    if (row?.state !== 'stopping') return summary(row);
    let control;
    try {
      control = await tracker.revoke(proof(row).receipt);
    } catch {
      /* Leave a durable unconfirmed stop. An explicit retry is the same exact revoke. */
    }
    if (control?.state === 'revoked' || control?.state === 'stopped') {
      settleStop.run('held', 'ordered-revoked', null);
    } else if (control?.state === 'committed' && row.intent) {
      const intent = intentFor(row);
      let receipt;
      try {
        receipt = validateTerminalReconciliationReceipt(await tracker.readReceipt(intent), intent);
      } catch {
        /* Keep stopping until exact historical receipt is available. */
      }
      if (receipt?.status === row.expected) settleStop.run('committed', 'terminal-won-order', JSON.stringify(receipt));
    }
    row = get();
    flush(row);
    return summary(row);
  }

  async function tick() {
    let row = await seal();
    if (!row) return summary(row);
    flush(row);
    if (row.state !== 'sealed') return summary(row);
    const current = now();
    // Only the lease owner may save a result. A crash consumes its send reservation; exact same
    // pending intent survives, no subsequent fresh start/re-fencing is possible.
    const readOnly = row.attempts >= maxAttempts || current >= row.deadline;
    if (!readOnly && prepareDelivery) {
      // Не тратим сетевую попытку и не вооружаем Pack до приёма независимого доказательства.
      try {
        if ((await prepareDelivery(intentFor(row))) !== true) return summary(get());
      } catch {
        return summary(get());
      }
    }
    const lease = randomUUID();
    if (!take.run(readOnly ? 0 : 1, lease, current + leaseMs, row.attempts, current, current).changes)
      return summary(get());
    row = get();
    const intent = intentFor(row);
    let response;
    try {
      if (readOnly) {
        const receipt = await tracker.readReceipt(intent);
        response = receipt ? { state: 'committed', receipt } : { state: 'unknown' };
      } else response = await tracker.deliver(intent);
    } catch {
      response = { state: 'unknown' };
    }
    const receipt = response?.state === 'committed' && validateTerminalReconciliationReceipt(response.receipt, intent);
    if (receipt?.status === row.expected) {
      finish.run('committed', null, JSON.stringify(receipt), lease);
    } else if (response?.state === 'committed') {
      if (orderedControl) return stop('unexpected-receipt-status');
      finish.run('held', 'unexpected-receipt-status', null, lease);
    } else if (['conflict', 'held', 'rejected'].includes(response?.state)) {
      if (orderedControl) return stop(response.state);
      finish.run('held', response.state, null, lease);
    } else if (readOnly) {
      if (orderedControl) return stop('attempt-budget-exhausted');
      finish.run('held', 'attempt-budget-exhausted', null, lease);
    } else wait.run(now() + retryDelayMs, lease);
    row = get();
    flush(row);
    return summary(row);
  }

  return {
    recordAdmission,
    matchesActivation(record, receipt) {
      const row = get();
      if (!row) return false;
      const d = proof(row);
      return (
        d.pid === record.pid &&
        d.invocation === record.invocation &&
        d.boot === record.boot &&
        exact(d.receipt, receipt)
      );
    },
    tick,
    ...(orderedControl && { stop: () => stop() }),
    committedReceipt() {
      const row = get();
      if (row?.state !== 'committed') return null;
      const receipt = validateTerminalReconciliationReceipt(JSON.parse(row.outcome), intentFor(row));
      if (!receipt || receipt.status !== row.expected) throw Error('Квитанция итога изменилась');
      return receipt;
    },
    status: () => summary(get()),
    close: () => db.close(),
  };
}
