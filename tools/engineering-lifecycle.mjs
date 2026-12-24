#!/usr/bin/env node
// Root-only scoped lifecycle driver. This never launches the runner directly,
// changes queue status, invokes a model, pushes arbitrary branches, or writes
// controller SQLite. Existing native role units and independent TaskService
// receipts remain the exclusive authorities for each irreversible transition.
import fs from 'node:fs';
import { join } from 'node:path';
import { createHash, createPublicKey, randomUUID, X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { fileURLToPath } from 'node:url';
import { run } from '../process.mjs';
import {
  loadDispatchEnrollment,
  dispatchScopeHash,
  readSupervisedReleaseObservation,
  writeOnce,
} from '../supervised-broker.mjs';
import { acceptedRecoveryScope, acceptedRecoveryPair } from '../supervised-pair.mjs';
import { readRegistrationFile } from '../supervised-registration.mjs';
import { prepareDispatchPermit } from '../supervised-dispatch-permit.mjs';
import { prepareReleasePermit } from '../supervised-release-permit.mjs';
import { validateProvisionerConfig } from '../src/app/engineering-provisioner.mjs';
import {
  readRootMigrationFile,
  rootMigrationDirectory,
  verifyPoolMembership,
  dynamicPoolValue,
  canonicalEngineeringJson,
  poolSha256,
  ENGINEERING_PROFILE,
  validDispatchedEngineeringFailure,
  readEngineeringRecoveryManifest,
} from '../src/common/index.mjs';

const base = '/var/lib/ocw-supervised',
  cfgPath = '/etc/ocw/engineering-provisioner.json',
  policyPath = '/etc/ocw/engineering-lifecycle.json';
const deny = () => {
  throw Error('Protected engineering lifecycle held');
};
const id = (v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const exact = (v, ks) => v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), [...ks].sort());
const exists = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));
const hash = (v) => poolSha256(canonicalEngineeringJson(v));
const rootRead = (p, max = 1048576) => JSON.parse(readRootMigrationFile(p, max));
const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

export function lifecyclePolicyAllows(policy, candidate, criterion) {
  if (
    !exact(policy, ['schema', 'enabled', 'projects']) ||
    policy.schema !== 1 ||
    policy.enabled !== true ||
    !Array.isArray(policy.projects) ||
    policy.projects.length > 128 ||
    new Set(policy.projects.map((p) => p?.project)).size !== policy.projects.length ||
    typeof criterion !== 'string'
  )
    return false;
  const i = candidate?.input;
  if (!i) return false;
  const p = policy.projects.find((p) => p.project === i.project);
  return Boolean(
    exact(p, ['project', 'repository', 'policySha256', 'checksSha256', 'criterionSha256']) &&
    p.repository === i.repository &&
    p.policySha256 === i.policySha256 &&
    p.checksSha256 === hash(i.checks) &&
    p.criterionSha256 === poolSha256(criterion) &&
    [p.policySha256, p.checksSha256, p.criterionSha256].every(hex),
  );
}
function rootDirectory(path, mode = 0o700) {
  if (!exists(path)) {
    fs.mkdirSync(path, { mode });
    fs.chmodSync(path, mode);
  }
  rootMigrationDirectory(path);
  if ((fs.lstatSync(path).mode & 0o7777) !== mode) deny();
}
function immutable(dir, name, value) {
  try {
    writeOnce(dir, name, value);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (!same(readRegistrationFile(join(dir, name), 0, 2 * 1024 * 1024).data, value)) deny();
  return value;
}
function readLocal(cfg) {
  const filename = join(cfg.stateDir, 'queue.db'),
    st = fs.lstatSync(filename);
  if (!st.isFile() || st.uid !== cfg.controllerUid || st.nlink !== 1 || (st.mode & 0o077) !== 0) deny();
  // Never create root-owned SQLite sidecars in the controller's data directory.
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = fs.lstatSync(filename + suffix);
    if (!sidecar.isFile() || sidecar.uid !== cfg.controllerUid || sidecar.nlink !== 1 || (sidecar.mode & 0o077) !== 0)
      deny();
  }
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('BEGIN');
    const setting = (k) => db.prepare('select value from settings where key=?').get(k)?.value;
    const table = db.prepare("select 1 from sqlite_master where type='table' and name='supervised_intent'").get();
    const result = {
      marker: setting('supervised-pool'),
      paused: setting('paused') === 'true',
      pausedExecutors: ['main', 'freellmapi'].filter((id) => setting('executor-paused:' + id) === 'true'),
      controlVersion: db.prepare('select version from control_state where id=1').get()?.version,
      tasks: db
        .prepare("select data from tasks where status='running'")
        .all()
        .map((row) => JSON.parse(row.data)),
      intents: table ? db.prepare('select * from supervised_intent').all() : [],
    };
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}
function currentPool(local) {
  const file = join(base, 'pool.json'),
    key = join('/etc/ocw-supervised', 'pool-signing.pub');
  let publicKey;
  function verified(value) {
    if (!publicKey) {
      if ((fs.lstatSync(key).mode & 0o7777) !== 0o444) deny();
      publicKey = createPublicKey(readRootMigrationFile(key, 8192));
    }
    const p = verifyPoolMembership(value, publicKey),
      encoded = dynamicPoolValue(p),
      archive = join(base, 'pool-membership-history', String(p.record.version) + '.json');
    if (dynamicPoolValue(rootRead(archive, 32768)) !== encoded) deny();
    return { p, encoded };
  }
  try {
    if ((fs.lstatSync(file).mode & 0o7777) !== 0o444) deny();
    const data = rootRead(file, 32768);
    if (Array.isArray(data)) {
      if (JSON.stringify(data) !== local.marker) deny();
      return { slots: [], dispatchAllowed: false };
    }
    const { p, encoded } = verified(data);
    if (
      local.marker !== encoded ||
      exists(join(base, 'pool-membership-history', String(p.record.version + 1) + '.json'))
    )
      deny();
    return { slots: p.record.slots, dispatchAllowed: true };
  } catch {
    if (!local.marker || Array.isArray(JSON.parse(local.marker))) deny();
    const { p, encoded } = verified(JSON.parse(local.marker));
    if (encoded !== local.marker) deny();
    return { slots: p.record.slots, dispatchAllowed: false };
  }
}
function brokerRow(e) {
  const filename = join(base, 'supervisor.db'),
    s = fs.lstatSync(filename);
  if (!s.isFile() || s.uid !== 0 || s.nlink !== 1 || (s.mode & 0o7777) !== 0o600) deny();
  // Broker sidecars, unlike controller state, are root-owned; read a live WAL only.
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = fs.lstatSync(filename + suffix);
    if (!sidecar.isFile() || sidecar.uid !== 0 || sidecar.nlink !== 1 || (sidecar.mode & 0o077) !== 0) deny();
  }
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('BEGIN');
    const id = e.admission.id,
      saved = db.prepare('select * from broker_dispatch where id=?').get(id),
      grant = db.prepare('select * from broker_grant where owner=?').get(id),
      lane = db.prepare('select * from broker_lane where runner=?').get(e.runnerUid),
      profile = db.prepare('select scopeHash from broker_profile where id=?').get(id);
    if (profile?.scopeHash !== dispatchScopeHash(e)) deny();
    if (
      saved &&
      (saved.scope !== JSON.stringify(e) ||
        grant?.claim !== e.request.claimIdentity ||
        grant.invocation !== e.request.invocation)
    )
      deny();
    if (saved && !['released', 'withdrawn'].includes(saved.state) && lane?.id !== id) deny();
    const result = {
      state: saved?.state ?? 'not-dispatched',
      mode: db.prepare('select value from broker_mode where id=?').get(id)?.value,
      manager: saved?.manager ?? null,
      pid: saved?.pid ?? null,
    };
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}
function exactTask(local, e) {
  const r = e.request,
    row = local.intents.find((x) => x.id === e.admission.id);
  const task = local.tasks.find(
    (t) =>
      t.id === r.queueId &&
      t.project === r.project &&
      t.devId === e.devId &&
      t.queueGeneration === r.generation &&
      t.attempts.at(-1)?.supervisedId === e.admission.id,
  );
  if (
    !row ||
    !task ||
    row.scope_hash !== dispatchScopeHash(e) ||
    row.claim !== r.claimIdentity ||
    row.invocation !== r.invocation ||
    row.queue !== r.queueId ||
    row.generation !== r.generation
  )
    return null;
  return { row, task };
}
function credentials(scopeId) {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!id(scopeId) || dir !== '/run/credentials/ocw-engineering-lifecycle@' + scopeId + '.service') deny();
  const token = readRootMigrationFile(join(dir, 'controller-token'), 128).toString('utf8').trim();
  if (!/^ocw_[A-Za-z0-9_-]{43}$/.test(token)) deny();
  return token;
}
export function privateLifecycleTransport({ cfg, token, ca }) {
  const origin = cfg.registrationOrigin,
    pin = cfg.registrationServerSpkiSha256;
  if (
    new URL(origin).origin !== origin ||
    new URL(origin).protocol !== 'https:' ||
    origin === cfg.source.url ||
    !hex(pin) ||
    !/^ocw_[A-Za-z0-9_-]{43}$/.test(token)
  )
    deny();
  return async function post(ref, action, body) {
    if (
      !/^tfc:[\w.-]+\/[\w.-]+:[1-9]\d*$/.test(ref) ||
      !['reconciliation-report', 'reconciliation-check-signed', 'reconciliation-accepted-recovery'].includes(action)
    )
      deny();
    const bytes = Buffer.from(JSON.stringify(body));
    if (bytes.length > 32768) deny();
    const url = new URL('/tasks/' + encodeURIComponent(ref) + '/' + action, origin);
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          method: 'POST',
          agent: false,
          signal: AbortSignal.timeout(action === 'reconciliation-accepted-recovery' ? 25000 : 10000),
          rejectUnauthorized: true,
          ...(ca && { ca }),
          headers: {
            Authorization: 'Bearer ' + token,
            'Task-Service-Version': 'v1',
            'Content-Type': 'application/json',
            'Content-Length': bytes.length,
          },
          checkServerIdentity(host, cert) {
            const normal = checkServerIdentity(host, cert);
            if (normal) return normal;
            try {
              const actual = createHash('sha256')
                .update(new X509Certificate(cert.raw).publicKey.export({ type: 'spki', format: 'der' }))
                .digest('hex');
              if (actual !== pin) return Error('Pinned private lifecycle TLS identity mismatch');
            } catch {
              return Error('Pinned private lifecycle TLS identity mismatch');
            }
          },
        },
        (res) => {
          if (res.statusCode !== 200 && res.statusCode !== 201) {
            res.destroy();
            return reject(Error('Scoped lifecycle report/check held'));
          }
          const chunks = [];
          let n = 0;
          res.on('data', (b) => {
            n += b.length;
            if (n > 32768) res.destroy(Error());
            else chunks.push(b);
          });
          res.on('error', reject);
          res.on('end', () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              reject(Error());
            }
          });
        },
      );
      req.on('error', reject);
      req.end(bytes);
    });
  };
}
async function publicRead(e, token, action, query) {
  // Existing already-authorized direct controller read paths, never report or approval writes.
  if (!['reconciliation-fence', 'reconcile-receipt', 'reconciliation-control'].includes(action)) deny();
  const url = new URL('/tasks/' + encodeURIComponent(e.ref) + '/' + action, e.taskServiceOrigin);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    headers: { Authorization: 'Bearer ' + token, 'Task-Service-Version': 'v1' },
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const chunks = [];
  let n = 0;
  for await (const b of res.body ?? []) {
    n += b.length;
    if (n > 32768) deny();
    chunks.push(b);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function actualScope(slot, cfg) {
  const { root, enrollment: e } = loadDispatchEnrollment(slot.id),
    r = e.request;
  if (
    r.profileId !== ENGINEERING_PROFILE ||
    e.taskServiceOrigin !== cfg.source.url ||
    e.controllerUid !== cfg.controllerUid ||
    slot.scopeHash !== dispatchScopeHash(e)
  )
    deny();
  const candidate = rootRead(join(root, 'candidate.json'));
  const ready = rootRead(join(root, 'provisioner-ready.json'), 32768);
  const pins = rootRead(join(root, 'execution-pins.json'), 65536);
  const plan = rootRead(join(base, 'native-plans', slot.id + '.json'), 2 * 1024 * 1024);
  if (
    !same(candidate.admission, e.admission) ||
    !same(candidate.request, r) ||
    !same(plan.candidate, candidate) ||
    !same(plan.sealed.dispatchEnrollment, e) ||
    ready.state !== 'ready' ||
    ready.admissionId !== slot.id ||
    ready.candidateSha256 !== hash(candidate) ||
    !same(pins.request, r)
  )
    deny();
  const life = join(root, 'lifecycle');
  rootDirectory(life);
  return { root, e, r, candidate, pins, plan, life, slot, cfg };
}
function rootOutput(path, max = 2 * 1024 * 1024) {
  const bytes = readRootMigrationFile(path, max);
  return JSON.parse(bytes.toString('utf8'));
}
async function command(program, args, timeout = 15000) {
  const r = await run(program, args, { env, timeout, allowFailure: true });
  if (r.code !== 0 || r.timedOut) deny();
  return r.stdout.trim();
}
async function systemctl(args, timeout = 15000) {
  return command('/usr/bin/systemctl', args, timeout);
}
async function fixedUnit(ctx, role, output, timeout) {
  const name = 'ocw-' + role + '-' + ctx.slot.id + '.service',
    text = ctx.plan.sealed.units?.[name];
  if (typeof text !== 'string' || !text.includes(' ' + ctx.slot.id + '\n')) deny();
  const fragment = await systemctl(['show', '--value', '-p', 'FragmentPath', name]);
  if (
    !['/run/systemd/system/' + name, '/etc/systemd/system/' + name].includes(fragment) ||
    readRootMigrationFile(fragment, 65536).toString('utf8') !== text ||
    (await systemctl(['show', '--value', '-p', 'DropInPaths', name])) !== '' ||
    (await systemctl(['show', '--value', '-p', 'NeedDaemonReload', name])) !== 'no'
  )
    deny();
  const marker = role + '-intent.json',
    path = join(ctx.life, marker),
    out = join('/run/ocw-supervised', ctx.slot.id, output);
  if (!exists(path)) {
    // No ambiguous replay of an already started effect-bearing role.
    if (exists(out)) deny();
    immutable(ctx.life, marker, { schema: 1, id: ctx.slot.id, scopeHash: ctx.slot.scopeHash, role });
    await systemctl(['start', name], timeout);
  } else if (
    !same(readRegistrationFile(path, 0, 4096).data, { schema: 1, id: ctx.slot.id, scopeHash: ctx.slot.scopeHash, role })
  )
    deny();
  if (
    (await systemctl(['show', '--value', '-p', 'ActiveState', name])) !== 'inactive' ||
    (await systemctl(['show', '--value', '-p', 'Result', name])) !== 'success' ||
    (await systemctl(['show', '--value', '-p', 'ExecMainStatus', name])) !== '0' ||
    !exists(out)
  )
    deny();
  return rootOutput(out);
}
async function controllerEvidence(ctx, acceptedHistory = false) {
  const { e, cfg, slot } = ctx;
  const text = await command('/usr/bin/setpriv', [
    '--reuid=' + e.controllerUid,
    '--regid=' + cfg.controllerGid,
    '--groups=' + e.witnessReadGid,
    '--inh-caps=-all',
    '--ambient-caps=-all',
    '--no-new-privs',
    '--',
    '/usr/bin/node',
    '/opt/opencode-worker/supervised-evidence.mjs',
    acceptedHistory ? 'terminal-accepted-history' : 'terminal',
    slot.id,
    'code-effect',
  ]);
  const data = JSON.parse(text);
  if (data.historical !== true) deny();
  return data.evidence;
}
function reportReceipt(response, ctx, intent) {
  const { e, r } = ctx;
  if (
    !exact(response, [
      'schema',
      'taskId',
      'claimIdentity',
      'invocation',
      'completionId',
      'artifact',
      'reportId',
      'recordedAt',
      'replayed',
    ]) ||
    response.schema !== 1 ||
    response.taskId !== e.devId ||
    response.claimIdentity !== r.claimIdentity ||
    response.invocation !== r.invocation ||
    response.completionId !== intent.completionId ||
    response.artifact !== intent.artifact ||
    !pos(response.reportId) ||
    !pos(response.recordedAt) ||
    typeof response.replayed !== 'boolean'
  )
    deny();
  const { replayed: _replayed, ...fixed } = response;
  return fixed;
}
function hold(ctx, reason) {
  const dir = join(ctx.root, 'operator'),
    path = join(dir, 'lifecycle-hold.json');
  if (!exists(path))
    immutable(dir, 'lifecycle-hold.json', {
      schema: 1,
      id: ctx.slot.id,
      scopeHash: ctx.slot.scopeHash,
      claimIdentity: ctx.r.claimIdentity,
      invocation: ctx.r.invocation,
      reason,
      recordedAt: Date.now(),
    });
  return { state: 'held', reason };
}
async function controllerBroker(ctx, op, mode) {
  if (!['stop', 'mode'].includes(op) || (op === 'mode' ? mode !== 'hold' : mode !== undefined)) deny();
  const { e, cfg, slot } = ctx;
  const text = await command(
    '/usr/bin/setpriv',
    [
      '--reuid=' + e.controllerUid,
      '--regid=' + cfg.controllerGid,
      '--groups=' + e.supervisorControlGid,
      '--inh-caps=-all',
      '--ambient-caps=-all',
      '--no-new-privs',
      '--',
      '/usr/bin/node',
      '/opt/opencode-worker/supervised-broker-cli.mjs',
      op,
      slot.id,
      ...(mode ? [mode] : []),
    ],
    20000,
  );
  return JSON.parse(text);
}
// Root-only request to relinquish a drained model attempt whose native
// pre-effect acceptance failed. Bind the original collected artifact and report;
// require no native writer intent, approval, effect or check. The independent
// effect authority still has to verify actual destination absence before signing.
function dispatchedStopRequest(ctx) {
  const { root, r, slot, life } = ctx;
  const operator = join(root, 'operator');
  const original = rootRead(join(operator, 'artifact.json'));
  const decision = rootRead(join(operator, 'decision.json'));
  const held = rootRead(join(operator, 'lifecycle-hold.json'));
  const report = rootRead(join(life, 'report-receipt.json'));
  const intent = rootRead(join(life, 'report-intent.json'));
  const digest = poolSha256(JSON.stringify(original.artifact));
  const observed = readSupervisedReleaseObservation(slot.id);
  if (
    observed.purpose !== 'terminal-or-revocation' ||
    observed.saved.state !== 'drained-held' ||
    original.action !== 'collect' ||
    original.scopeHash !== slot.scopeHash ||
    original.boot !== observed.boot ||
    original.invocation !== observed.managerInvocation ||
    original.pid !== observed.saved.pid ||
    held.reason !== 'objective-semantic-check-failed-or-unverified' ||
    held.scopeHash !== slot.scopeHash ||
    held.claimIdentity !== r.claimIdentity ||
    held.invocation !== r.invocation ||
    decision.scopeHash !== slot.scopeHash ||
    decision.approvedDigest !== digest ||
    decision.reportId !== report.reportId ||
    decision.completionId !== report.completionId ||
    report.artifact !== digest ||
    report.claimIdentity !== r.claimIdentity ||
    report.invocation !== r.invocation ||
    !same(intent, {
      claimIdentity: r.claimIdentity,
      invocation: r.invocation,
      completionId: report.completionId,
      artifact: digest,
    }) ||
    !uuid(report.completionId) ||
    !pos(report.reportId) ||
    ['engineering-prepared.json', 'engineering-receipt.json', 'effect.json', 'approval.json', 'check.json'].some(
      (name) => exists(join(operator, name)),
    ) ||
    fs.readdirSync(join(root, 'engineering-writer', 'intents')).length !== 0 ||
    !same(observed, readSupervisedReleaseObservation(slot.id))
  )
    deny();
  return {
    schema: 1,
    id: slot.id,
    scopeHash: slot.scopeHash,
    claimIdentity: r.claimIdentity,
    invocation: r.invocation,
    managerInvocation: original.invocation,
    pid: original.pid,
    boot: original.boot,
    artifactSha256: digest,
    reportId: report.reportId,
    completionId: report.completionId,
  };
}

function dispatchedFailureStopRequest(ctx, terminal) {
  const { root, e, r, slot, life } = ctx,
    operator = join(root, 'operator');
  const held = rootRead(join(operator, 'lifecycle-hold.json')),
    observed = readSupervisedReleaseObservation(slot.id);
  const artifact = { sourceCommit: r.engineeringScope.sourceCommit, changes: [] };
  const candidate = {
    dispatchedNoEffect: true,
    dispatchedFailureNoResult: true,
    invocation: observed.managerInvocation,
    boot: observed.boot,
    pid: observed.saved.pid,
    artifact,
    failureEvidence: terminal,
  };
  if (
    observed.purpose !== 'terminal-or-revocation' ||
    observed.saved.state !== 'drained-held' ||
    observed.scopeHash !== slot.scopeHash ||
    !validDispatchedEngineeringFailure(candidate, e) ||
    held.reason !== 'native-process-failure-needs-no-effect-recovery' ||
    held.scopeHash !== slot.scopeHash ||
    held.claimIdentity !== r.claimIdentity ||
    held.invocation !== r.invocation ||
    [
      'artifact.json',
      'decision.json',
      'engineering-prepared.json',
      'engineering-receipt.json',
      'effect.json',
      'approval.json',
      'check.json',
      'dispatched-stop-request.json',
    ].some((name) => exists(join(operator, name))) ||
    ['report-intent.json', 'report-receipt.json'].some((name) => exists(join(life, name))) ||
    exists(join(root, 'runner', 'ordinary-review.json')) ||
    fs.readdirSync(join(root, 'engineering-writer', 'intents')).length !== 0 ||
    !same(observed, readSupervisedReleaseObservation(slot.id))
  )
    deny();
  return {
    schema: 1,
    id: slot.id,
    scopeHash: slot.scopeHash,
    claimIdentity: r.claimIdentity,
    invocation: r.invocation,
    managerInvocation: observed.managerInvocation,
    pid: observed.saved.pid,
    boot: observed.boot,
    artifactSha256: poolSha256(JSON.stringify(artifact)),
    failureEvidence: terminal,
  };
}

async function recoverUnlaunched(ctx, { post, token, policy, dispatched = false, failure = false }) {
  const { e, r, slot, root, life } = ctx,
    operator = join(root, 'operator');
  const opRead = (name) => readRegistrationFile(join(operator, name), 0, 2 * 1024 * 1024).data;
  const opPut = (name, data) => immutable(operator, name, data);
  if (!lifecyclePolicyAllows(policy, ctx.candidate, ctx.pins.pairScope[13]))
    return hold(ctx, 'objective-auto-approval-policy-not-enrolled');
  // Never stop a running process through this route. Exact native ledger
  // and cancellation prove either unused reservation or explicit drained stop.
  const requestFile = failure ? 'dispatched-failure-stop-request.json' : 'dispatched-stop-request.json';
  if (failure && !dispatched) deny();
  const request = dispatched
    ? failure
      ? dispatchedFailureStopRequest(ctx, opRead(requestFile).failureEvidence)
      : dispatchedStopRequest(ctx)
    : null;
  if (dispatched && !same(opRead(requestFile), request)) deny();
  const before = brokerRow(e);
  const physicalMatches = (value) =>
    dispatched
      ? value.state === 'drained-held' && value.manager === request.managerInvocation && value.pid === request.pid
      : value.state === 'reserved' && value.manager === null && value.pid === null;
  if (!physicalMatches(before)) deny();
  if (!exists(join(root, 'cancelled'))) {
    await controllerBroker(ctx, 'mode', 'hold');
    const held = brokerRow(e);
    if (held.mode !== 'hold' || !physicalMatches(held)) return { state: 'waiting-physical' };
    const stopped = await controllerBroker(ctx, 'stop');
    if (
      dispatched
        ? stopped.state !== 'drained-held' || stopped.drained !== true
        : stopped.state !== 'cancelled-reserved-held' || stopped.neverDispatched !== true
    )
      deny();
  }
  const observation = readSupervisedReleaseObservation(slot.id);
  if (
    dispatched
      ? observation.purpose !== 'terminal-or-revocation' || observation.managerInvocation !== request.managerInvocation
      : observation.purpose !== 'unused-revocation' || observation.managerInvocation !== null
  )
    deny();
  if (!exists(join(operator, 'stop-artifact.json')))
    await command('/usr/bin/node', ['/opt/opencode-worker/supervised-review.mjs', 'collect-stop', slot.id]);
  const candidate = opRead('stop-artifact.json');
  if (
    candidate.action !== 'collect-stop' ||
    candidate.scopeHash !== slot.scopeHash ||
    (dispatched
      ? candidate.dispatchedNoEffect !== true ||
        candidate.invocation !== request.managerInvocation ||
        candidate.pid !== request.pid ||
        poolSha256(JSON.stringify(candidate.artifact)) !== request.artifactSha256 ||
        (failure
          ? !validDispatchedEngineeringFailure(candidate, e) ||
            !same(candidate.failureEvidence, request.failureEvidence)
          : candidate.dispatchedFailureNoResult === true)
      : candidate.invocation !== null ||
        candidate.pid !== null ||
        !same(candidate.artifact, { sourceCommit: r.engineeringScope.sourceCommit, changes: [] })) ||
    candidate.boot !== observation.boot
  )
    deny();
  // Root stop artifact prompts the actual Controller to durably revoke; no
  // direct backend status PATCH and no fabricated consumed receipt.
  const control = await publicRead(e, token, 'reconciliation-control', { claimIdentity: r.claimIdentity });
  if (control?.control?.state !== 'stop-pending') return { state: 'waiting-canonical-stop' };
  const armed = control.control;
  if (
    armed.terminal !== 'revoked' ||
    armed.launch?.state !== 'consumed' ||
    armed.launch.claimIdentity !== r.claimIdentity ||
    armed.launch.invocation !== r.invocation
  )
    deny();
  const digest = poolSha256(JSON.stringify(candidate.artifact)),
    intentPath = join(life, dispatched && !failure ? 'report-intent.json' : 'stop-report-intent.json');
  const intent = exists(intentPath)
    ? rootRead(intentPath)
    : immutable(life, 'stop-report-intent.json', {
        claimIdentity: r.claimIdentity,
        invocation: r.invocation,
        completionId: randomUUID(),
        artifact: digest,
      });
  if (
    !uuid(intent.completionId) ||
    !same(intent, {
      claimIdentity: r.claimIdentity,
      invocation: r.invocation,
      completionId: intent.completionId,
      artifact: digest,
    })
  )
    deny();
  const reportPath = join(life, dispatched && !failure ? 'report-receipt.json' : 'stop-report-receipt.json');
  const report = exists(reportPath)
    ? rootRead(reportPath)
    : immutable(
        life,
        'stop-report-receipt.json',
        reportReceipt(await post(e.ref, 'reconciliation-report', intent), ctx, intent),
      );
  if (
    !same(report, {
      schema: 1,
      taskId: e.devId,
      ...intent,
      reportId: report.reportId,
      recordedAt: report.recordedAt,
    }) ||
    !pos(report.reportId) ||
    !pos(report.recordedAt)
  )
    deny();
  opPut('stop-decision.json', {
    scopeHash: slot.scopeHash,
    approvedDigest: digest,
    reportId: report.reportId,
    deliveryVerified: true,
    noIrreversibleEffect: true,
    safeRemainder: true,
  });
  if (!exists(join(operator, 'stop-fence.json'))) {
    const response = await publicRead(e, token, 'reconciliation-fence', { claimIdentity: r.claimIdentity });
    if (!hex(response?.fence)) deny();
    opPut('stop-fence.json', {
      scopeHash: slot.scopeHash,
      reportId: report.reportId,
      fence: response.fence,
      completionId: intent.completionId,
    });
  }
  const completionPath = join(root, 'activation/stop-completion.json');
  if (!exists(completionPath)) return { state: 'waiting-stop-controller-seal' };
  const binding = readRegistrationFile(completionPath, e.controllerUid, 16384).data;
  if (
    binding.completionId !== intent.completionId ||
    binding.reportId !== report.reportId ||
    binding.start?.claimIdentity !== r.claimIdentity
  )
    deny();
  if (!exists(join(operator, 'stop-approval.json'))) {
    const approval = await fixedUnit(ctx, 'review-approve', 'approve.json', 15000);
    if (!approval?.operatorSignature || approval.scope?.artifact !== digest || !same(approval.scope?.binding, binding))
      deny();
    opPut('stop-approval.json', approval);
  }
  if (!exists(join(operator, 'stop.json'))) {
    const witness = await fixedUnit(ctx, 'engineering-no-effect', 'engineering-no-effect.json', 50000);
    if (!witness?.signature || !witness.payload) deny();
    opPut('stop.json', witness);
  }
  return { state: 'waiting-canonical-stopped' };
}

const protectedReviewProgram = '/opt/opencode-worker/supervised-review.mjs';

// A start POST may be interrupted before its receipt is durably stored.
// This branch only requests an independently verified canonical no-start
// closure for an actual canceled physical reservation; it never retries start.
export function neverAdmittedPermitCandidate(row, broker, cancelled) {
  return (
    row?.phase === 'start-intent' &&
    row.stop === 1 &&
    row.receipt === null &&
    broker.state === 'reserved' &&
    broker.manager === null &&
    broker.pid === null &&
    cancelled === true
  );
}

async function acceptedRecoveryObservation(ctx) {
  const { root, e, r, slot, pins, plan } = ctx,
    local = readLocal(ctx.cfg),
    current = exactTask(local, e),
    op = join(root, 'operator'),
    observed = readSupervisedReleaseObservation(slot.id),
    terminal = await controllerEvidence(ctx, true);
  const read = (name) => rootRead(join(op, name + '.json'), 2 * 1024 * 1024);
  const candidate = read('artifact'),
    witness = read('witness'),
    record = JSON.parse(witness.payload).record,
    effect = read('effect'),
    decision = read('decision'),
    approval = read('approval'),
    check = read('check'),
    completion = readRegistrationFile(join(root, 'activation/completion.json'), e.controllerUid, 16384).data;
  if (
    !local.paused ||
    current?.row.phase !== 'registered' ||
    current.row.stop !== 1 ||
    !exists(join(root, 'cancelled')) ||
    observed.purpose !== 'terminal-or-revocation' ||
    observed.saved.state !== 'drained-held' ||
    terminal?.phase !== 'process-exited-success' ||
    terminal.exit !== 0 ||
    terminal.invocation !== observed.managerInvocation ||
    terminal.boot !== observed.boot ||
    candidate.invocation !== observed.managerInvocation ||
    candidate.pid !== observed.saved.pid ||
    candidate.boot !== observed.boot ||
    candidate.scopeHash !== slot.scopeHash ||
    !same(record.binding, completion) ||
    record.invocation !== r.invocation ||
    effect.kind !== 'accepted' ||
    effect.delivery !== 'verified' ||
    effect.checks !== 'passed' ||
    effect.completionId !== completion.completionId ||
    effect.reportId !== completion.reportId ||
    effect.fence !== completion.fence ||
    decision.reportId !== completion.reportId ||
    decision.completionId !== completion.completionId ||
    !same(record.artifact, candidate.artifact) ||
    record.effect?.artifactSha256 !== poolSha256(JSON.stringify(candidate.artifact)) ||
    !same(check.scope, approval.scope) ||
    check.operatorSignature !== approval.operatorSignature ||
    !same(observed, readSupervisedReleaseObservation(slot.id))
  )
    deny();
  const docs = plan.sealed.documents,
    roles = { ...plan.sealed.launchRoles, gateUid: docs.gateUid, runnerGid: docs.documents.runnerGid };
  const { recovery } = readEngineeringRecoveryManifest({ root, scopeHash: slot.scopeHash, e, roles, pins });
  return {
    record,
    witness,
    observed,
    recovery,
    request: {
      schema: 1,
      id: slot.id,
      scopeHash: slot.scopeHash,
      claimIdentity: r.claimIdentity,
      invocation: r.invocation,
      managerInvocation: observed.managerInvocation,
      pid: observed.saved.pid,
      boot: observed.boot,
      artifactSha256: record.effect.artifactSha256,
      reportId: completion.reportId,
      completionId: completion.completionId,
      recovery,
    },
  };
}
async function acceptedRecoveryRole(ctx, role) {
  const { slot, root, plan } = ctx,
    id = slot.id,
    operator = role === 'operator',
    roles = plan.sealed.launchRoles,
    uid = operator ? roles.operatorUid : roles.effectUid,
    kind = operator ? 'operator' : 'reader',
    unit = 'ocw-engineering-accepted-recovery-' + kind + '-' + id + '.service',
    credential = '/etc/ocw-supervised/' + id + '/' + (operator ? 'operator' : 'engineering-attest') + '/pair-key';
  const st = fs.lstatSync(credential);
  if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== 0o400 || !pos(uid)) deny();
  const args = [
    '--wait',
    '--pipe',
    '--collect',
    '--quiet',
    '--unit=' + unit,
    '--uid=' + uid,
    '--property=NoNewPrivileges=yes',
    '--property=PrivateDevices=yes',
    '--property=PrivateTmp=yes',
    '--property=ProtectSystem=strict',
    '--property=ProtectHome=yes',
    '--property=ProtectKernelModules=yes',
    '--property=ProtectKernelTunables=yes',
    '--property=ProtectControlGroups=yes',
    '--property=RestrictNamespaces=yes',
    '--property=CapabilityBoundingSet=',
    '--property=RestrictSUIDSGID=yes',
    '--property=KillMode=control-group',
    '--property=RuntimeMaxSec=35',
    '--property=UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH SSH_AUTH_SOCK TFC_PACK_URL TFC_PACK_TOKEN OCW_TOKEN',
    '--property=LoadCredential=pair-key:' + credential,
    ...(operator
      ? ['--property=PrivateNetwork=yes']
      : ['--property=ReadWritePaths=' + join(root, 'engineering-reader')]),
    '/usr/bin/node',
    '/opt/opencode-worker/src/app/engineering-delivery.mjs',
    'accepted-recovery-' + kind,
    id,
  ];
  return JSON.parse(await command('/usr/bin/systemd-run', args, 40000));
}
async function recoverAcceptedEffect(ctx, { post, token }) {
  const { root, e, r } = ctx,
    op = join(root, 'operator'),
    read = (name) => rootRead(join(op, name + '.json'), 2 * 1024 * 1024);
  const before = await acceptedRecoveryObservation(ctx),
    request = read('accepted-recovery-request');
  if (!same(request, before.request)) deny();
  const control = await publicRead(e, token, 'reconciliation-control', { claimIdentity: r.claimIdentity });
  if (
    control?.control?.state !== 'stop-pending' ||
    control.control.terminal !== 'revoked' ||
    control.control.launch?.state !== 'consumed' ||
    control.control.launch.claimIdentity !== r.claimIdentity ||
    control.control.launch.invocation !== r.invocation
  )
    deny();
  if (exists(join(op, 'accepted-recovery-scope.json'))) return { state: 'accepted-recovery-held-no-replay' };
  const t = Date.now(),
    scope = {
      schema: 1,
      kind: 'engineering-accepted-recovery-v1',
      binding: before.record.binding,
      invocation: r.invocation,
      artifactSha256: request.artifactSha256,
      effect: before.record.effect,
      issuedAt: t,
      validUntil: t + 90000,
    };
  acceptedRecoveryScope({ scope, witness: before.witness, p: ctx.pins, e });
  immutable(op, 'accepted-recovery-scope.json', scope);
  const operator = await acceptedRecoveryRole(ctx, 'operator'),
    reader = await acceptedRecoveryRole(ctx, 'reader');
  const proof = { scope, operatorSignature: operator.signature, effectSignature: reader.signature };
  if (
    !same(operator.scope, scope) ||
    !same(reader.scope, scope) ||
    !same(before, await acceptedRecoveryObservation(ctx))
  )
    deny();
  acceptedRecoveryPair({
    proof,
    witness: before.witness,
    p: ctx.pins,
    e,
    binding: {
      principal: scope.binding.principal,
      start: scope.binding.start,
      completionId: scope.binding.completionId,
      fence: scope.binding.fence,
    },
  });
  immutable(op, 'accepted-recovery-proof.json', proof);
  const body = {
    claimIdentity: r.claimIdentity,
    queueId: r.queueId,
    generation: r.generation,
    attempt: r.attempt,
    baseRev: scope.binding.start.committedRev,
    completionId: scope.binding.completionId,
    fence: scope.binding.fence,
    ...proof,
  };
  const result = await post(e.ref, 'reconciliation-accepted-recovery', body);
  if (result?.receipt?.completionId !== scope.binding.completionId || result.receipt.status !== 'review') deny();
  immutable(op, 'accepted-recovery-response.json', result);
  return { state: 'accepted-recovery-committed' };
}

async function processScope(ctx, { post, token, policy, dispatchAllowed }) {
  const { root, e, r, slot, life } = ctx,
    operator = join(root, 'operator');
  const opRead = (name) => readRegistrationFile(join(operator, name), 0, 2 * 1024 * 1024).data;
  const opPut = (name, data) => immutable(operator, name, data);
  const local = readLocal(ctx.cfg),
    current = exactTask(local, e),
    broker = brokerRow(e);
  if (!current) return { state: 'idle' };
  const { row } = current;
  if (neverAdmittedPermitCandidate(row, broker, exists(join(root, 'cancelled')))) {
    const observation = readSupervisedReleaseObservation(slot.id);
    if (observation.purpose !== 'unused-revocation' || observation.managerInvocation !== null) deny();
    await prepareReleasePermit(slot.id, 'never-admitted', r.invocation);
    return { state: 'never-admitted-release-ready' };
  }
  if (broker.state === 'reserved' && row.phase === 'consumed' && !row.stop && !exists(join(root, 'cancelled'))) {
    if (e.admission.expiresAt <= Date.now()) return recoverUnlaunched(ctx, { post, token, policy });
    if (
      !dispatchAllowed ||
      local.paused ||
      local.pausedExecutors.includes(r.executorId) ||
      local.controlVersion !== e.taskServiceStateVersion ||
      broker.mode !== 'normal'
    )
      return { state: 'held-paused' };
    // Real authority receipt plus root physical reserved observation, not a local inference.
    const permit = join(root, 'supervisor/dispatch-permit.json');
    if (exists(permit)) {
      const existing = readRegistrationFile(permit, 0, 16384).data;
      if (existing.launchAuthorization && existing.launchAuthorization.validUntil <= Date.now())
        return recoverUnlaunched(ctx, { post, token, policy });
      return { state: 'dispatch-permit-ready' };
    }
    await prepareDispatchPermit(slot.id);
    return { state: 'dispatch-permit-ready' };
  }
  if (broker.state !== 'drained-held' && broker.state !== 'reserved') return { state: 'waiting-physical' };
  const completion = join(root, 'activation/completion.json'),
    stopCompletion = join(root, 'activation/stop-completion.json');
  if (exists(completion)) {
    const binding = readRegistrationFile(completion, e.controllerUid, 16384).data;
    if (!uuid(binding.completionId) || binding.start?.claimIdentity !== r.claimIdentity) deny();
    const committed = await publicRead(e, token, 'reconcile-receipt', { completionId: binding.completionId });
    if (committed?.receipt?.completionId === binding.completionId) {
      await prepareReleasePermit(slot.id, 'terminal', binding.completionId);
      return { state: 'terminal-release-ready' };
    }
  }
  if (exists(join(operator, 'accepted-recovery-request.json'))) return recoverAcceptedEffect(ctx, { post, token });
  if (exists(stopCompletion)) {
    const binding = readRegistrationFile(stopCompletion, e.controllerUid, 16384).data;
    const control = await publicRead(e, token, 'reconciliation-control', { claimIdentity: r.claimIdentity });
    if (control?.control?.state === 'stopped') {
      await prepareReleasePermit(slot.id, 'stopped', binding.completionId);
      return { state: 'stop-release-ready' };
    }
  }
  if (
    broker.state === 'drained-held' &&
    row.phase === 'registered' &&
    exists(join(operator, 'dispatched-failure-stop-request.json'))
  )
    return recoverUnlaunched(ctx, { post, token, policy, dispatched: true, failure: true });
  if (
    broker.state === 'drained-held' &&
    row.phase === 'registered' &&
    exists(join(operator, 'dispatched-stop-request.json'))
  )
    return recoverUnlaunched(ctx, { post, token, policy, dispatched: true });
  if (broker.state === 'reserved' && row.phase === 'consumed' && (row.stop || exists(join(root, 'cancelled'))))
    return recoverUnlaunched(ctx, { post, token, policy });
  if (broker.state !== 'drained-held' || row.phase !== 'registered' || row.stop || exists(join(root, 'cancelled')))
    return { state: 'waiting-terminal' };
  const observed = readSupervisedReleaseObservation(slot.id),
    terminal = await controllerEvidence(ctx);
  if (terminal?.phase === 'definitive-process-failure')
    return hold(ctx, 'native-process-failure-needs-no-effect-recovery');
  if (
    terminal?.phase !== 'process-exited-success' ||
    terminal.exit !== 0 ||
    terminal.invocation !== observed.managerInvocation ||
    terminal.boot !== observed.boot
  )
    return { state: 'waiting-witness' };
  return driveEngineeringSuccess(ctx, observed, {
    post,
    policy,
    io: {
      has: (area, name) => exists(join(area === 'operator' ? operator : life, name)),
      get: (area, name) => (area === 'operator' ? opRead(name) : rootRead(join(life, name))),
      put: (area, name, v) => (area === 'operator' ? opPut(name, v) : immutable(life, name, v)),
      hold: (reason) => hold(ctx, reason),
      collect: () => command('/usr/bin/node', [protectedReviewProgram, 'collect', slot.id]),
      unit: (role, output, timeout) => fixedUnit(ctx, role, output, timeout),
      readFence: () => publicRead(e, token, 'reconciliation-fence', { claimIdentity: r.claimIdentity }),
      effect: () => command('/usr/bin/node', [protectedReviewProgram, 'effect', slot.id]),
      completion: () => (exists(completion) ? readRegistrationFile(completion, e.controllerUid, 16384).data : null),
    },
  });
}
// Pure phase composition with explicit adapters. Production above supplies only
// pinned Root/native role and protected TaskService adapters. Tests can drive
// the same ordering with isolated artifact/role/transport fixtures.
export async function driveEngineeringSuccess(ctx, observed, { post, policy, io }) {
  const { e, r, slot } = ctx;
  if (io.has('operator', 'lifecycle-hold.json'))
    return { state: 'held', reason: io.get('operator', 'lifecycle-hold.json').reason };
  if (!lifecyclePolicyAllows(policy, ctx.candidate, ctx.pins.pairScope[13]))
    return io.hold('objective-auto-approval-policy-not-enrolled');
  // Collect actual native runner artifact; root helper never creates a fabricated review.
  if (!io.has('operator', 'artifact.json')) {
    try {
      await io.collect();
    } catch {
      return io.hold('native-artifact-invalid-or-unverified');
    }
  }
  const collected = io.get('operator', 'artifact.json');
  if (
    collected.action !== 'collect' ||
    collected.scopeHash !== slot.scopeHash ||
    collected.invocation !== observed.managerInvocation ||
    collected.boot !== observed.boot ||
    collected.pid !== observed.saved.pid
  )
    deny();
  const digest = poolSha256(JSON.stringify(collected.artifact));
  const intent = io.has('lifecycle', 'report-intent.json')
    ? io.get('lifecycle', 'report-intent.json')
    : io.put('lifecycle', 'report-intent.json', {
        claimIdentity: r.claimIdentity,
        invocation: r.invocation,
        completionId: randomUUID(),
        artifact: digest,
      });
  if (
    !same(intent, {
      claimIdentity: r.claimIdentity,
      invocation: r.invocation,
      completionId: intent.completionId,
      artifact: digest,
    }) ||
    !uuid(intent.completionId)
  )
    deny();
  const report = io.has('lifecycle', 'report-receipt.json')
    ? io.get('lifecycle', 'report-receipt.json')
    : io.put(
        'lifecycle',
        'report-receipt.json',
        reportReceipt(await post(e.ref, 'reconciliation-report', intent), ctx, intent),
      );
  if (
    !same(report, {
      schema: 1,
      taskId: e.devId,
      ...intent,
      reportId: report.reportId,
      recordedAt: report.recordedAt,
    }) ||
    !pos(report.reportId) ||
    !pos(report.recordedAt)
  )
    deny();
  io.put('operator', 'decision.json', {
    scopeHash: slot.scopeHash,
    approvedDigest: digest,
    reportId: report.reportId,
    completionId: intent.completionId,
  });
  if (!io.has('operator', 'engineering-prepared.json')) {
    try {
      const prepared = await io.unit('engineering-prepare', 'engineering-prepare.json', 185000);
      if (
        !prepared?.semanticReceipt ||
        prepared.effect?.artifactSha256 !== digest ||
        prepared.checkScope?.reportId !== report.reportId
      )
        deny();
      io.put('operator', 'engineering-prepared.json', prepared);
    } catch {
      return io.hold('objective-semantic-check-failed-or-unverified');
    }
  }
  const prepared = io.get('operator', 'engineering-prepared.json');
  if (!io.has('operator', 'approval.json')) {
    // Root policy is consent only for the exact independent check receipt and
    // canonical create-only branch. No general admin token or runner approval.
    const approval = await io.unit('review-approve', 'approve.json', 15000);
    if (
      !approval?.scope ||
      approval.scope.artifact !== digest ||
      approval.scope.reportId !== report.reportId ||
      !approval.operatorSignature
    )
      deny();
    io.put('operator', 'approval.json', approval);
  }
  if (!io.has('operator', 'engineering-receipt.json')) {
    try {
      const delivered = await io.unit('engineering-execute', 'engineering-execute.json', 185000);
      if (
        delivered.state !== 'verified' ||
        !delivered.receipt ||
        !same(delivered.receipt.record?.effect, prepared.effect)
      )
        return io.hold('git-effect-unknown-or-unverified');
      io.put('operator', 'engineering-receipt.json', delivered.receipt);
    } catch {
      return io.hold('git-effect-unknown-or-unverified');
    }
  }
  if (!io.has('operator', 'check.json')) {
    const check = await io.unit('review-check', 'check.json', 15000);
    if (
      !check.signature ||
      !check.operatorSignature ||
      check.scope?.artifact !== digest ||
      check.scope.reportId !== report.reportId
    )
      deny();
    io.put('operator', 'check.json', check);
  }
  const check = io.get('operator', 'check.json');
  if (!io.has('lifecycle', 'check-ack.json')) {
    const ack = await post(e.ref, 'reconciliation-check-signed', check);
    if (!same(ack, { applied: { done: [] } })) deny();
    io.put('lifecycle', 'check-ack.json', ack);
  }
  if (!io.has('operator', 'fence.json')) {
    const response = await io.readFence();
    if (!hex(response?.fence)) deny();
    io.put('operator', 'fence.json', {
      scopeHash: slot.scopeHash,
      reportId: report.reportId,
      fence: response.fence,
      completionId: intent.completionId,
    });
  }
  if (!io.has('operator', 'effect.json')) await io.effect();
  const binding = io.completion();
  if (!binding) return { state: 'waiting-controller-seal' };
  if (
    binding.completionId !== intent.completionId ||
    binding.reportId !== report.reportId ||
    binding.start?.claimIdentity !== r.claimIdentity
  )
    deny();
  if (!io.has('operator', 'witness.json')) {
    const witness = await io.unit('review-witness', 'witness.json', 15000);
    io.put('operator', 'witness.json', witness);
  }
  return { state: 'waiting-canonical-terminal' };
}
function lifecycleConfig() {
  if (process.platform !== 'linux' || process.getuid() !== 0) deny();
  if ((fs.lstatSync(cfgPath).mode & 0o7777) !== 0o444) deny();
  return validateProvisionerConfig(rootRead(cfgPath));
}
export async function engineeringLifecycleScan() {
  const cfg = lifecycleConfig(),
    { slots } = currentPool(readLocal(cfg));
  return Promise.all(
    slots.map(async (slot) => {
      const unit = 'ocw-engineering-lifecycle@' + slot.id + '.service';
      if (['active', 'activating'].includes(await systemctl(['show', '--value', '-p', 'ActiveState', unit])))
        return { id: slot.id, state: 'busy' };
      await systemctl(['start', '--no-block', unit]);
      return { id: slot.id, state: 'scheduled' };
    }),
  );
}
export function requestDispatchedEngineeringStop(scopeId) {
  if (!id(scopeId)) deny();
  const cfg = lifecycleConfig(),
    local = readLocal(cfg),
    membership = currentPool(local),
    slot = membership.slots.find((s) => s.id === scopeId);
  if (!local.paused || !membership.dispatchAllowed || !slot) deny();
  const ctx = actualScope(slot, cfg),
    task = exactTask(local, ctx.e);
  if (!task || task.row.phase !== 'registered' || task.row.stop || exists(join(ctx.root, 'cancelled'))) deny();
  return immutable(join(ctx.root, 'operator'), 'dispatched-stop-request.json', dispatchedStopRequest(ctx));
}
export async function requestDispatchedEngineeringFailureStop(scopeId) {
  if (!id(scopeId)) deny();
  const cfg = lifecycleConfig(),
    local = readLocal(cfg),
    membership = currentPool(local),
    slot = membership.slots.find((s) => s.id === scopeId);
  if (!local.paused || !membership.dispatchAllowed || !slot) deny();
  const ctx = actualScope(slot, cfg),
    task = exactTask(local, ctx.e);
  if (!task || task.row.phase !== 'registered' || task.row.stop || exists(join(ctx.root, 'cancelled'))) deny();
  // Historical authenticated controller/witness evidence, not a local exit guess.
  const terminal = await controllerEvidence(ctx),
    request = dispatchedFailureStopRequest(ctx, terminal);
  const unit = 'ocw-supervised-' + scopeId + '.service';
  if (
    (await systemctl(['show', '--value', '-p', 'InvocationID', unit])) !== request.managerInvocation ||
    (await systemctl(['show', '--value', '-p', 'ExecMainPID', unit])) !== String(request.pid) ||
    (await systemctl(['show', '--value', '-p', 'MainPID', unit])) !== '0' ||
    (await systemctl(['show', '--value', '-p', 'ActiveState', unit])) !== 'failed' ||
    (await systemctl(['show', '--value', '-p', 'ExecMainStatus', unit])) !== String(terminal.exit)
  )
    deny();
  return immutable(join(ctx.root, 'operator'), 'dispatched-failure-stop-request.json', request);
}
export async function requestAcceptedEngineeringRecovery(scopeId) {
  if (!id(scopeId)) deny();
  const cfg = lifecycleConfig(),
    local = readLocal(cfg),
    membership = currentPool(local),
    slot = membership.slots.find((s) => s.id === scopeId);
  if (!local.paused || !membership.dispatchAllowed || !slot) deny();
  const ctx = actualScope(slot, cfg),
    { request } = await acceptedRecoveryObservation(ctx);
  return immutable(join(ctx.root, 'operator'), 'accepted-recovery-request.json', request);
}
export async function engineeringLifecycleTick(scopeId) {
  if (!id(scopeId)) deny();
  const cfg = lifecycleConfig(),
    token = credentials(scopeId);
  if ((fs.lstatSync(policyPath).mode & 0o7777) !== 0o444) deny();
  const policy = rootRead(policyPath, 65536),
    membership = currentPool(readLocal(cfg)),
    slot = membership.slots.find((s) => s.id === scopeId);
  if (!slot) return { id: scopeId, state: 'not-member' };
  let ca;
  if (cfg.registrationCaSha256 !== null) {
    ca = readRootMigrationFile('/etc/ocw/provisioner/registration-ca.pem', 65536);
    if (poolSha256(ca) !== cfg.registrationCaSha256) deny();
  }
  const post = privateLifecycleTransport({ cfg, token, ca });
  try {
    return {
      id: scopeId,
      ...(await processScope(actualScope(slot, cfg), {
        post,
        token,
        policy,
        dispatchAllowed: membership.dispatchAllowed,
      })),
    };
  } catch {
    return { id: scopeId, state: 'held-unverified' };
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [op, scopeId, ...extra] = process.argv.slice(2);
    if (
      extra.length ||
      !(
        (op === 'scan' && scopeId === undefined) ||
        (['scope', 'request-dispatched-stop', 'request-dispatched-failure-stop', 'request-accepted-recovery'].includes(
          op,
        ) &&
          id(scopeId))
      )
    )
      deny();
    console.log(
      JSON.stringify(
        op === 'scan'
          ? await engineeringLifecycleScan()
          : op === 'request-dispatched-stop'
            ? requestDispatchedEngineeringStop(scopeId)
            : op === 'request-dispatched-failure-stop'
              ? await requestDispatchedEngineeringFailureStop(scopeId)
              : op === 'request-accepted-recovery'
                ? await requestAcceptedEngineeringRecovery(scopeId)
                : await engineeringLifecycleTick(scopeId),
      ),
    );
  } catch {
    console.error('Protected engineering lifecycle held');
    process.exitCode = 78;
  }
}
