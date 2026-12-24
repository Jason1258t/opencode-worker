import { sybilAccountLedger } from './src/common/index.mjs';
import { summarizeCalls } from './quota-report.mjs';
import { publishReady } from './supervised-gate-ready.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { createHash } from 'node:crypto';
import { readRegistrationFile, registrationArchive, registrationContext } from './supervised-registration.mjs';
import { enrollModelGate, publishModelGate } from './supervised-model-gate.mjs';
import { checkLaunchRoles } from './supervised-launcher.mjs';
const deny = () => {
  throw Error('Не подтверждён канал исполнения');
};

export function currentRunner(id, e, record, state, status, cgroup) {
  const expected = '/system.slice/ocw-supervised-' + id + '.service';
  const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
  return (
    e.admission.id === id &&
    uids?.slice(1).every((uid) => uid === String(e.runnerUid)) === true &&
    cgroup.trim() === '0::' + expected &&
    state.ControlGroup === expected &&
    state.ActiveState === 'active' &&
    state.SubState === 'running' &&
    state.InvocationID === record.invocation &&
    state.MainPID === record.pid &&
    state.User === String(e.runnerUid)
  );
}

function manager(id) {
  const raw = execFileSync(
    '/usr/bin/systemctl',
    [
      'show',
      '--no-pager',
      '-p',
      'ControlGroup,ActiveState,SubState,InvocationID,MainPID,User',
      'ocw-supervised-' + id + '.service',
    ],
    {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 16384,
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  return Object.fromEntries(
    raw
      .trim()
      .split('\n')
      .map((line) => line.split('=')),
  );
}
// Один согласованный снимок без ключей, тел, заголовков и произвольных полей metadata.
export function gateReport(db, scopeHash, request) {
  const { executorId, queueId, attempt, generation } = request;
  db.exec('BEGIN');
  try {
    const [scope, executor, provider, model, transport] = JSON.parse(
      db.prepare('select identity from model_gate where id=1').get().identity,
    );
    if (scope !== scopeHash || executor !== executorId) deny();
    const budget = db
      .prepare('select calls,output_reserved,local_refusals,expires_at from bounded_call_budget where id=1')
      .get();
    const summary = summarizeCalls([db], 0, Date.now() + 1);
    const observed =
      db.prepare("select type from sqlite_schema where name='physical_call_observations'").get()?.type === 'table';
    const events = db
      .prepare(
        observed
          ? 'select id physicalCallId,started,ended,status,logicalRequestId,retryIndex,dispatchMs,headersMs,firstByteMs,firstEventMs,firstVisibleTextMs,firstTokenMs,endMs,termination,errorClass,dispatchEvidence,protocolCompletion,usageState from quota_http_calls left join physical_call_observations on physicalCallId=id order by started,id'
          : 'select id physicalCallId,started,ended,status from quota_http_calls order by started,id',
      )
      .all();
    if (
      summary.calls.some((x) => x.provider !== provider || x.model !== model || x.transport !== transport) ||
      events.length > budget.calls
    )
      deny();
    const has = (name) => db.prepare('select type from sqlite_schema where name=?').get(name)?.type === 'table';
    const delivery = has('model_delivery_fence')
      ? db
          .prepare("select count(*) n from model_delivery_fence where scope_hash<>? or state<>'complete'")
          .get(scopeHash).n
      : null;
    const throttle = has('model_route_throttle')
      ? db.prepare('select scope_hash,blocked_until from model_route_throttle where id=1').get()
      : null;
    if (throttle && throttle.scope_hash !== scopeHash) deny();
    return {
      scopeHash,
      executorId,
      queueId,
      attempt,
      generation,
      budget,
      events,
      summary,
      upstreamAttempts: null,
      ...(delivery !== null && {
        transport: { deliveryHeld: delivery > 0, blockedUntil: throttle?.blocked_until ?? null },
      }),
    };
  } finally {
    db.exec('ROLLBACK');
  }
}

export async function runGate(id, op) {
  process.umask(0o077);
  if (
    !['enroll', 'serve', 'report'].includes(op) ||
    process.platform !== 'linux' ||
    (op !== 'report' && !process.env.CREDENTIALS_DIRECTORY)
  )
    deny();
  const { root, e, spec, scopeHash } = op === 'report' ? registrationArchive(id) : registrationContext(id);
  const uid = process.getuid();
  if (!uid || uid !== spec.gateUid) deny();
  const read = (name) => readRegistrationFile(join(root, name + '.json'), 0, 4096).data;
  checkLaunchRoles(read('launch-roles'), { scopeHash, e, spec });
  const policy = read('gate-policy');
  const dir = join(root, 'model-private');
  const file = join(dir, 'calls.db');
  const check = () => {
    const d = lstatSync(dir),
      f = lstatSync(file);
    if (
      !d.isDirectory() ||
      d.uid !== uid ||
      (d.mode & 0o7777) !== 0o700 ||
      !f.isFile() ||
      f.nlink !== 1 ||
      f.uid !== uid ||
      (f.mode & 0o7777) !== 0o600 ||
      !same(read('ledger-identity'), { scopeHash, directory: [d.dev, d.ino], file: [f.dev, f.ino] })
    )
      deny();
  };
  check();
  if (op === 'report') {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      check();
      const report = gateReport(db, scopeHash, e.request);
      check();
      console.log(JSON.stringify(report));
    } finally {
      db.close();
    }
    return;
  }
  const secret = (name) => readFileSync(join(process.env.CREDENTIALS_DIRECTORY, name), 'utf8').trim();
  const sessionHash = createHash('sha256').update(secret('inference')).digest('hex');
  const options = { scopeHash, descriptor: spec.descriptor, sessionHash, credential: secret('upstream'), policy };
  if (
    op === 'enroll' &&
    (lstatSync(file).size !== 0 ||
      ['-shm', '-wal', '-journal'].some((s) => lstatSync(file + s, { throwIfNoEntry: false })))
  )
    deny();
  let accountDb;
  if (policy.budgetBasis === 'owner-sybil-free') {
    const proof = read('sybil-account'),
      accountDir = '/var/lib/ocw-supervised/sybil-account',
      file = join(accountDir, 'account.db');
    const identity = createHash('sha256').update(options.credential).digest('hex');
    const validateAccount = () => {
      const d = lstatSync(accountDir),
        f = lstatSync(file),
        parent = lstatSync('/var/lib/ocw-supervised');
      if (
        !parent.isDirectory() ||
        parent.uid !== 0 ||
        parent.mode & 0o022 ||
        !d.isDirectory() ||
        d.uid !== uid ||
        (d.mode & 0o7777) !== 0o700 ||
        !f.isFile() ||
        f.nlink !== 1 ||
        f.uid !== uid ||
        (f.mode & 0o7777) !== 0o600 ||
        Object.keys(proof).sort().join(',') !== 'accountIdentity,directory,file,initialize,scopeHash' ||
        !same(read('sybil-account'), proof) ||
        !same(proof.directory, [d.dev, d.ino]) ||
        !same(proof.file, [f.dev, f.ino]) ||
        proof.scopeHash !== scopeHash ||
        proof.accountIdentity !== identity ||
        typeof proof.initialize !== 'boolean' ||
        !same(policy.providerRoute, e.request.engineeringScope?.providerRoute)
      )
        deny();
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const side = lstatSync(file + suffix, { throwIfNoEntry: false });
        if (side && (!side.isFile() || side.uid !== uid || side.nlink !== 1 || side.mode & 0o077)) deny();
      }
    };
    validateAccount();
    accountDb = new DatabaseSync(file);
    try {
      const ledger = sybilAccountLedger(accountDb, { identity, initialize: op === 'enroll' && proof.initialize });
      options.accountGate = {
        ready(...args) {
          validateAccount();
          return ledger.ready(...args);
        },
        reserve(...args) {
          validateAccount();
          return ledger.reserve(...args);
        },
        throttle(...args) {
          validateAccount();
          return ledger.throttle(...args);
        },
      };
    } catch (error) {
      accountDb.close();
      throw error;
    }
  }
  const verifyRoute = () => {
    const proof = read('free-route');
    if (
      proof.scopeHash !== scopeHash ||
      proof.executorId !== e.request.executorId ||
      proof.expiresAt > policy.expiresAt
    )
      deny();
    return proof;
  };
  if (op === 'enroll') {
    if (
      lstatSync(file).size !== 0 ||
      ['-shm', '-wal', '-journal'].some((s) => lstatSync(file + s, { throwIfNoEntry: false }))
    )
      deny();
    const db = new DatabaseSync(file);
    try {
      check();
      enrollModelGate(db, options, policy.budgetBasis === 'owner-task-budget' ? verifyRoute() : null);
    } finally {
      db.close();
      accountDb?.close();
    }
    return;
  }
  let close;
  try {
    close = await publishModelGate(id, {
      ...options,
      runnerGid: spec.documents.runnerGid,
      verifyRoute,
      env: Object.fromEntries(
        ['HTTPS_PROXY', 'NO_PROXY'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
      ),
      verifyLive: (hash, record) => {
        check();
        if (hash !== scopeHash || !same(read('gate-policy'), policy)) return false;
        const before = manager(id);
        const proc = (name) => readFileSync(join('/proc', record.pid, name), 'utf8');
        return (
          currentRunner(id, e, record, before, proc('status'), proc('cgroup')) &&
          same(before, manager(id)) &&
          registrationContext(id).scopeHash === scopeHash
        );
      },
    });
  } catch (error) {
    accountDb?.close();
    throw error;
  }
  try {
    const status = await publishReady(id, () => {
      check();
      close.assertReady();
      const st = lstatSync(join(root, 'model/model.sock'));
      if (
        !st.isSocket() ||
        st.nlink !== 1 ||
        st.uid !== uid ||
        st.gid !== spec.documents.runnerGid ||
        (st.mode & 0o7777) !== 0o660
      )
        deny();
      if (policy.budgetBasis === 'owner-task-budget' && verifyRoute().expiresAt <= Date.now()) deny();
    });
    return async () => {
      status.close();
      await close();
      accountDb?.close();
    };
  } catch (error) {
    await close();
    accountDb?.close();
    throw error;
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4) deny();
    const close = await runGate(process.argv[3], process.argv[2]);
    if (close) process.once('SIGTERM', () => void close());
  } catch {
    console.error('Не подтверждён канал исполнения');
    process.exitCode = 78;
  }
}
