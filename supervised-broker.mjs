#!/usr/bin/env node
import * as fs from 'node:fs';
import {
  ENGINEERING_PROFILE,
  validateEngineeringScope,
  validEngineeringLaunchAuthorization,
  readRootMigrationFile,
  canonicalEngineeringJson,
  verifyPoolMembership,
  validateDynamicLaneReceipts,
} from './src/common/index.mjs';
import { taskAuthorityKeys, requestNoteKeys } from './supervised-task-authority-config.mjs';

import { join, dirname } from 'node:path';
import { createHash, randomBytes, createPublicKey, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { validSupervisedTaskRef } from './supervised-process-witness.mjs';
const base = '/var/lib/ocw-supervised';
const hex = /^[a-f0-9]{32}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join();
const fail = () => {
  throw Error('Операция supervisor удержана');
};
function ancestors(path) {
  for (let dir = path; ; dir = dirname(dir)) {
    const s = fs.lstatSync(dir);
    if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022) fail();
    if (dir === '/') break;
  }
}
function readFile(path, mode) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const s = fs.fstatSync(fd);
    if (
      !s.isFile() ||
      s.uid !== 0 ||
      s.nlink !== 1 ||
      (mode === undefined && s.mode & 0o7022) ||
      (mode !== undefined && (s.mode & 0o7777) !== mode) ||
      s.size > 16384
    )
      fail();
    const b = Buffer.alloc(16385);
    const n = fs.readSync(fd, b);
    if (n !== s.size) fail();
    return b.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}
const parse = (b) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
export function validateDispatchEnrollment(e, id) {
  if (
    !hex.test(id) ||
    !exact(e, [
      'admission',
      'ref',
      'devId',
      'request',
      'controllerUid',
      'runnerUid',
      'witnessUid',
      'witnessReadGid',
      'supervisorControlGid',
      'unitSha256',
      'unitCommandSha256',
      'supervisorControlPublicKey',
      ...taskAuthorityKeys(e),
    ])
  )
    fail();
  const a = e.admission,
    r = e.request;
  if (
    !exact(a, ['id', 'project', 'devId', 'generation', 'attempt', 'version', 'expiresAt']) ||
    a.id !== id ||
    a.version !== 1 ||
    ![a.devId, a.generation, a.attempt, a.expiresAt].every((v) => Number.isSafeInteger(v) && v > 0) ||
    e.devId !== a.devId ||
    !exact(r, [
      'queueId',
      'generation',
      'attempt',
      'project',
      'expectedRev',
      'claimIdentity',
      'executorId',
      'profileId',
      'branch',
      'invocation',
      ...requestNoteKeys(r),
      ...(r.profileId === ENGINEERING_PROFILE ? ['engineeringScope'] : []),
    ]) ||
    ![r.queueId, r.claimIdentity, r.invocation].every((v) => typeof v === 'string' && uuid.test(v)) ||
    !Number.isSafeInteger(r.expectedRev) ||
    r.expectedRev < 1 ||
    !Number.isSafeInteger(r.expectedRev + 1) ||
    r.project !== a.project ||
    r.generation !== a.generation ||
    r.attempt !== a.attempt ||
    ![r.project, r.profileId].every((v) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(v)) ||
    !['main', 'freellmapi'].includes(r.executorId) ||
    typeof r.branch !== 'string' ||
    !/^[a-zA-Z0-9/_.-]{1,120}$/.test(r.branch) ||
    !validSupervisedTaskRef(e.ref) ||
    typeof e.unitCommandSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(e.unitCommandSha256) ||
    typeof e.unitSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(e.unitSha256) ||
    typeof e.supervisorControlPublicKey !== 'string'
  )
    fail();
  if (r.profileId === ENGINEERING_PROFILE) validateEngineeringScope(r, e.devId);
  const u = [e.controllerUid, e.runnerUid, e.witnessUid];
  if (
    !u.every((v) => Number.isSafeInteger(v) && v > 0) ||
    new Set(u).size !== 3 ||
    ![e.witnessReadGid, e.supervisorControlGid].every((v) => Number.isSafeInteger(v) && v > 0) ||
    e.witnessReadGid === e.supervisorControlGid
  )
    fail();
  const key = createPublicKey(e.supervisorControlPublicKey);
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    key.export({ format: 'pem', type: 'spki' }) !== e.supervisorControlPublicKey
  )
    fail();
  return structuredClone(e);
}
export function dispatchScopeHash(e) {
  return createHash('sha256')
    .update(JSON.stringify(validateDispatchEnrollment(e, e.admission.id)))
    .digest('hex');
}
export function brokerSigningBytes(id, value) {
  return Buffer.from(
    JSON.stringify([
      'ocw-supervisor/v1',
      id,
      value.scopeHash,
      value.boot,
      value.nonce,
      value.op,
      value.mode,
      value.expiresAt,
    ]),
  );
}
export function verifyBrokerEnvelope(e, id, value, now = Date.now(), expectedBoot = boot()) {
  if (
    !exact(value, ['protocol', 'id', 'scopeHash', 'boot', 'nonce', 'op', 'mode', 'expiresAt', 'signature']) ||
    value.protocol !== 'ocw-supervisor/v1' ||
    value.id !== id ||
    typeof value.scopeHash !== 'string' ||
    value.scopeHash !== dispatchScopeHash(e) ||
    typeof value.boot !== 'string' ||
    !uuid.test(value.boot) ||
    value.boot !== expectedBoot ||
    typeof value.nonce !== 'string' ||
    !uuid.test(value.nonce) ||
    !['stage', 'withdraw', 'reserve', 'release', 'start', 'inspect', 'stop', 'journal', 'mode'].includes(value.op) ||
    !(value.op === 'mode' ? ['normal', 'hold', 'initial-normal'].includes(value.mode) : value.mode === null) ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= now ||
    value.expiresAt - now > 15000 ||
    typeof value.signature !== 'string'
  )
    fail();
  const signature = Buffer.from(value.signature, 'base64');
  if (
    signature.length !== 64 ||
    signature.toString('base64') !== value.signature ||
    !verify(null, brokerSigningBytes(id, value), e.supervisorControlPublicKey, signature)
  )
    fail();
  return value;
}
export function loadDispatchEnrollment(id) {
  if (process.platform !== 'linux' || !hex.test(id)) fail();
  const root = join(base, id);
  ancestors(root);
  return {
    root,
    enrollment: validateDispatchEnrollment(parse(readFile(join(root, 'dispatch-enrollment.json'), 0o444)), id),
  };
}
export function writeOnce(dir, name, value, mode = 0o444) {
  const temp = join(dir, '.stage-' + randomBytes(8).toString('hex'));
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(temp, join(dir, name));
  } finally {
    fs.unlinkSync(temp);
  }
  const d = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(d);
  } finally {
    fs.closeSync(d);
  }
}
export const supervisedBrokerProperties = Object.freeze([
  'Id',
  'LoadState',
  'ActiveState',
  'SubState',
  'User',
  'DynamicUser',
  'Restart',
  'Type',
  'RemainAfterExit',
  'DropInPaths',
  'FragmentPath',
  'NeedDaemonReload',
  'Transient',
  'NoNewPrivileges',
  'ExecStart',
  'ExecStartPre',
  'ExecStartPost',
  'ExecCondition',
  'ExecStop',
  'ExecStopPost',
  'KillMode',
  'Delegate',
  'InvocationID',
  'ControlGroup',
  'MainPID',
  'ExecMainPID',
]);
export const supervisedServiceHooks = Object.freeze([
  'ExecStartPre',
  'ExecStartPost',
  'ExecCondition',
  'ExecStop',
  'ExecStopPost',
]);
export function supervisedUnitBusPath(unit) {
  if (typeof unit !== 'string' || !/^ocw-supervised-[a-f0-9]{32}\.service$/.test(unit)) fail();
  return (
    '/org/freedesktop/systemd1/unit/' +
    [...Buffer.from(unit)]
      .map((byte) =>
        /[A-Za-z0-9]/.test(String.fromCharCode(byte))
          ? String.fromCharCode(byte)
          : '_' + byte.toString(16).padStart(2, '0'),
      )
      .join('')
  );
}
export function parseEmptyServiceHooks(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 4096) fail();
  const lines = text.trimEnd().split('\n');
  if (lines.length !== supervisedServiceHooks.length || lines.some((line) => line !== 'a(sasbttttuii) 0')) fail();
  return Object.fromEntries(supervisedServiceHooks.map((name) => [name, '']));
}
function readEmptyServiceHooks(unit, deadline = Infinity) {
  const budget = Math.min(5000, deadline - Date.now());
  if (budget <= 0) fail();
  const text = execFileSync(
    '/usr/bin/busctl',
    [
      '--system',
      '--no-pager',
      '--timeout=5s',
      'get-property',
      'org.freedesktop.systemd1',
      supervisedUnitBusPath(unit),
      'org.freedesktop.systemd1.Service',
      ...supervisedServiceHooks,
    ],
    { encoding: 'utf8', timeout: budget, maxBuffer: 4096, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } },
  );
  return parseEmptyServiceHooks(text);
}
const properties = supervisedBrokerProperties;
function manager(unit, deadline = Infinity) {
  const budget = Math.min(5000, deadline - Date.now());
  if (budget <= 0) fail();
  const text = execFileSync(
    '/usr/bin/systemctl',
    ['show', '--all', '--no-pager', '--property=' + properties.join(','), unit],
    {
      encoding: 'utf8',
      timeout: budget,
      maxBuffer: 16384,
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    },
  );
  const state = Object.fromEntries(
    text
      .trimEnd()
      .split('\n')
      .map((l) => {
        const i = l.indexOf('=');
        return [l.slice(0, i), l.slice(i + 1)];
      }),
  );
  // Отсутствие печатного Exec* не доказывает пустой массив: требуем typed D-Bus свидетельство.
  for (const name of supervisedServiceHooks) {
    if (name in state && state[name] !== '') fail();
    delete state[name];
  }
  if (
    !exact(
      state,
      properties.filter((name) => !supervisedServiceHooks.includes(name)),
    ) ||
    state.Id !== unit ||
    state.LoadState !== 'loaded'
  )
    fail();
  return { ...state, ...readEmptyServiceHooks(unit, deadline) };
}
function pinned(state, e, unit) {
  if (
    state.User !== String(e.runnerUid) ||
    state.DynamicUser !== 'no' ||
    state.Restart !== 'no' ||
    state.Type !== 'exec' ||
    state.RemainAfterExit !== 'yes' ||
    state.NeedDaemonReload !== 'no' ||
    state.Transient !== 'no' ||
    state.NoNewPrivileges !== 'yes' ||
    state.ExecStartPre !== '' ||
    state.ExecStartPost !== '' ||
    state.ExecCondition !== '' ||
    state.ExecStop !== '' ||
    state.ExecStopPost !== '' ||
    state.KillMode !== 'control-group' ||
    state.Delegate !== 'no' ||
    state.DropInPaths !== '' ||
    !['/etc/systemd/system/' + unit, '/run/systemd/system/' + unit].includes(state.FragmentPath)
  )
    fail();
  const command = state.ExecStart;
  if (
    typeof command !== 'string' ||
    (command.match(/\{ path=/g) || []).length !== 1 ||
    !command.endsWith(' }') ||
    !command.includes(' ; start_time=')
  )
    fail();
  const fingerprint = command.slice(0, command.indexOf(' ; start_time='));
  if (
    !fingerprint.endsWith(' ; ignore_errors=no') ||
    createHash('sha256').update(fingerprint).digest('hex') !== e.unitCommandSha256
  )
    fail();
  ancestors(dirname(state.FragmentPath));
  if (createHash('sha256').update(readFile(state.FragmentPath)).digest('hex') !== e.unitSha256) fail();
}
const boot = () => {
  const v = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!uuid.test(v)) fail();
  return v;
};
function populated(cgroup) {
  if (fs.statfsSync('/sys/fs/cgroup').type !== 0x63677270) fail();
  const dir = join('/sys/fs/cgroup', cgroup);
  try {
    const events = fs.readFileSync(join(dir, 'cgroup.events'), 'utf8');
    if (/^populated 1$/m.test(events)) return true;
    if (/^populated 0$/m.test(events)) return false;
    fail();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    if (!fs.lstatSync('/sys/fs/cgroup/system.slice').isDirectory() || fs.lstatSync(dir, { throwIfNoEntry: false }))
      fail();
    return false;
  }
}
// Это fail-closed наблюдение, а не блокировка fork/UID: альтернативные launch inputs запрещает host preflight.
export function assertRunnerAbsent(uid, scanAttempts = 4) {
  if (
    process.platform !== 'linux' ||
    process.getuid() !== 0 ||
    !Number.isSafeInteger(uid) ||
    uid < 1 ||
    fs.statfsSync('/proc').type !== 0x9fa0
  )
    fail();
  const pids = () =>
    fs
      .readdirSync('/proc')
      .filter((v) => /^[1-9][0-9]*$/.test(v))
      .sort();
  return assertStableProcessScan(
    pids,
    (pid) => {
      const dir = join('/proc', pid);
      const status = () => {
        const text = fs.readFileSync(join(dir, 'status'), 'utf8');
        const match = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/m.exec(text);
        if (!match) fail();
        return match.slice(1).map(Number);
      };
      const stamp = () => {
        const text = fs.readFileSync(join(dir, 'stat'), 'utf8');
        const end = text.lastIndexOf(')');
        const fields = text
          .slice(end + 2)
          .trim()
          .split(/\s+/);
        if (end < 1 || !/^\d+$/.test(fields[19] ?? '')) fail();
        return fields[19];
      };
      const start = stamp(),
        owners = status();
      if (owners.includes(uid)) fail();
      if (stamp() !== start || !isDeepStrictEqual(owners, status())) fail();
    },
    scanAttempts,
  );
}

export function assertStableProcessScan(pids, inspect, passes = 4) {
  if (!Number.isSafeInteger(passes) || passes < 1 || passes > 12) fail();
  // При смене списка процессов повторяем только чтение. Обнаруженный UID и ошибки доступа окончательны.
  for (let pass = 0; pass < passes; pass++) {
    const before = pids();
    let vanished = false;
    for (const pid of before) {
      try {
        inspect(pid);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        vanished = true;
      }
    }
    if (!vanished && isDeepStrictEqual(before, pids())) return;
  }
  fail();
}

// Launcher сначала сохраняет намерение, затем повторно проверяет отмену перед POST.
// Root проверяет намерение по обе стороны долговечной отмены. Любая гонка удерживает резерв.
export function fenceUnsentStart(hasIntent, cancel) {
  if (hasIntent()) return false;
  cancel();
  return !hasIntent();
}

export function assertFencedDispatches(db) {
  for (const row of db
    .prepare('SELECT d.id,d.scope,g.claim,g.invocation FROM broker_dispatch d LEFT JOIN broker_grant g ON g.owner=d.id')
    .all()) {
    const saved = JSON.parse(row.scope);
    if (!row.claim || row.claim !== saved?.request?.claimIdentity || row.invocation !== saved?.request?.invocation)
      fail();
  }
}

export function stableBrokerLaunch(first, second, cgroup) {
  return (
    isDeepStrictEqual(first, second) &&
    hex.test(first.InvocationID) &&
    ['active', 'activating'].includes(first.ActiveState) &&
    /^[1-9][0-9]*$/.test(first.MainPID) &&
    first.ExecMainPID === first.MainPID &&
    first.ControlGroup === cgroup
  );
}
export function emptyUnitJob(text) {
  return typeof text === 'string' && text.trim() === '(uo) 0 "/"';
}
export function resetAfterAcknowledgedStop(saved, state, noJob) {
  return (
    saved?.stop_ack === 1 &&
    ['stop-acked', 'drained-held'].includes(saved.state) &&
    noJob === true &&
    state.ActiveState === 'inactive' &&
    state.SubState === 'dead' &&
    state.InvocationID === '' &&
    state.MainPID === '0' &&
    state.ExecMainPID === '0' &&
    state.ControlGroup === ''
  );
}
function noUnitJob(unit) {
  const text = execFileSync(
    '/usr/bin/busctl',
    [
      '--system',
      '--no-pager',
      '--timeout=5s',
      'get-property',
      'org.freedesktop.systemd1',
      supervisedUnitBusPath(unit),
      'org.freedesktop.systemd1.Unit',
      'Job',
    ],
    { encoding: 'utf8', timeout: 5000, maxBuffer: 1024, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } },
  );
  return emptyUnitJob(text);
}
// Чистое чтение постоянных fences: expiry и mode не отменяют уже закрытую историю.
export function releaseSnapshot(db, e, id, currentBoot) {
  const saved = db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(id);
  const grant = db.prepare('SELECT * FROM broker_grant WHERE owner=?').get(id);
  if (
    e.admission.id !== id ||
    typeof currentBoot !== 'string' ||
    !uuid.test(currentBoot) ||
    db.prepare('SELECT scopeHash FROM broker_profile WHERE id=?').get(id)?.scopeHash !== dispatchScopeHash(e) ||
    saved?.id !== id ||
    saved.scope !== JSON.stringify(e) ||
    saved.boot !== currentBoot ||
    db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id ||
    grant?.owner !== id ||
    grant.claim !== e.request.claimIdentity ||
    grant.invocation !== e.request.invocation
  )
    fail();
  const unused =
    saved.state === 'reserved' &&
    saved.manager === null &&
    saved.pid === null &&
    saved.stop_ack === 0 &&
    db.prepare("SELECT count(*) n FROM broker_journal WHERE id=? AND state='dispatch-unknown'").get(id).n === 0;
  const drained =
    saved.state === 'drained-held' &&
    typeof saved.manager === 'string' &&
    hex.test(saved.manager) &&
    typeof saved.pid === 'string' &&
    /^[1-9][0-9]*$/.test(saved.pid) &&
    [0, 1].includes(saved.stop_ack);
  if (!unused && !drained) fail();
  return {
    scopeHash: dispatchScopeHash(e),
    boot: currentBoot,
    managerInvocation: saved.manager,
    purpose: unused ? 'unused-revocation' : 'terminal-or-revocation',
    saved: { ...saved },
  };
}
// Не открывает broker handle и не выполняет бизнес-записей или переходов состояния.
export function readSupervisedReleaseObservation(id) {
  if (process.platform !== 'linux' || process.getuid() !== 0) fail();
  const initial = loadDispatchEnrollment(id),
    { root, enrollment: e } = initial;
  const path = join(base, 'supervisor.db'),
    unit = 'ocw-supervised-' + id + '.service';
  const custody = () => {
    const st = fs.lstatSync(path);
    if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600) fail();
    return st;
  };
  const before = custody(),
    currentBoot = boot();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    const frame = releaseSnapshot(db, e, id, currentBoot),
      saved = frame.saved;
    const cancellation = () => {
      if (
        !isDeepStrictEqual(parse(readFile(join(root, 'cancelled'), 0o444)), {
          schema: 1,
          scopeHash: frame.scopeHash,
          boot: currentBoot,
          managerInvocation: saved.manager,
        })
      )
        fail();
    };
    const check = () => {
      const state = manager(unit);
      pinned(state, e, unit);
      if (frame.purpose === 'unused-revocation') {
        cancellation();
        if (
          state.ActiveState !== 'inactive' ||
          state.SubState !== 'dead' ||
          state.InvocationID !== '' ||
          state.MainPID !== '0' ||
          state.ExecMainPID !== '0' ||
          state.ControlGroup !== ''
        )
          fail();
      } else {
        const preserved =
          state.InvocationID === saved.manager &&
          state.ExecMainPID === saved.pid &&
          ['', '/system.slice/' + unit].includes(state.ControlGroup);
        if (!preserved) {
          if (!resetAfterAcknowledgedStop(saved, state, noUnitJob(unit))) fail();
          cancellation();
        }
        if (
          state.MainPID !== '0' ||
          !(
            (state.ActiveState === 'inactive' && state.SubState === 'dead') ||
            (state.ActiveState === 'failed' && state.SubState === 'failed') ||
            (preserved && state.ActiveState === 'active' && state.SubState === 'exited')
          )
        )
          fail();
      }
      if (!noUnitJob(unit) || populated('/system.slice/' + unit)) fail();
      assertRunnerAbsent(e.runnerUid);
      return state;
    };
    const first = check(),
      second = check();
    const after = custody();
    if (
      !isDeepStrictEqual(first, second) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      currentBoot !== boot() ||
      !isDeepStrictEqual(initial, loadDispatchEnrollment(id)) ||
      !isDeepStrictEqual(frame, releaseSnapshot(db, e, id, currentBoot))
    )
      fail();
    db.exec('COMMIT');
    // Новый snapshot видит чужой COMMIT, выполненный во время kernel-чтений в WAL.
    db.exec('BEGIN');
    if (!isDeepStrictEqual(frame, releaseSnapshot(db, e, id, currentBoot))) fail();
    db.exec('COMMIT');
    return frame;
  } finally {
    db.close();
  }
}
// Enrolled without a physical reservation is not a released reservation.
// The only durable local fence is the authenticated broker withdrawal
// tombstone; a history containing stage/reserve/dispatch cannot use this path.
export function neverReservedSnapshot(db, e, id, currentBoot, { withdrawn = false, requireHold = true } = {}) {
  const saved = db.prepare('select * from broker_dispatch where id=?').get(id);
  const grant = db
    .prepare('select * from broker_grant where owner=? or claim=? or invocation=?')
    .all(id, e.request.claimIdentity, e.request.invocation);
  const mode = db.prepare('select value from broker_mode where id=?').get(id)?.value;
  const journal = db.prepare('select seq,state from broker_journal where id=? order by seq').all(id);
  const withdrawals = journal.filter((r) => r.state === 'withdrawn');
  if (
    e.admission.id !== id ||
    e.request.profileId !== ENGINEERING_PROFILE ||
    taskAuthorityKeys(e).length !== 2 ||
    !uuid.test(currentBoot) ||
    db.prepare('select scopeHash from broker_profile where id=?').get(id)?.scopeHash !== dispatchScopeHash(e) ||
    journal.filter((r) => r.state === 'mode-initial-normal').length > 1 ||
    !['hold', 'normal'].includes(mode) ||
    (requireHold && mode !== 'hold') ||
    db.prepare('select 1 from broker_lane where id=? or runner=?').get(id, e.runnerUid) ||
    journal.some(
      (r) =>
        !['mode-hold', 'mode-normal', 'mode-initial-normal', 'withdrawn'].includes(r.state) ||
        !Number.isSafeInteger(r.seq) ||
        r.seq < 1,
    )
  )
    fail();
  if (!withdrawn) {
    if (saved || grant.length || withdrawals.length) fail();
    return { schema: 1, id, scopeHash: dispatchScopeHash(e), neverReserved: true, boot: currentBoot };
  }
  if (
    saved?.id !== id ||
    saved.state !== 'withdrawn' ||
    saved.scope !== JSON.stringify(e) ||
    !uuid.test(saved.boot ?? '') ||
    saved.manager !== null ||
    saved.pid !== null ||
    saved.stop_ack !== 0 ||
    grant.length !== 1 ||
    grant[0].owner !== id ||
    grant[0].claim !== e.request.claimIdentity ||
    grant[0].invocation !== e.request.invocation ||
    withdrawals.length !== 1
  )
    fail();
  return {
    schema: 1,
    id,
    scopeHash: dispatchScopeHash(e),
    released: true,
    withdrawn: true,
    boot: saved.boot,
    managerInvocation: null,
    pid: null,
    journalSequence: withdrawals[0].seq,
    currentBoot,
  };
}
function noStartIntent(root, e) {
  const roles = parse(readFile(join(root, 'launch-roles.json'), 0o444));
  const admission = join(root, 'admission');
  const st = fs.lstatSync(admission);
  if (
    !roles ||
    roles.scopeHash !== dispatchScopeHash(e) ||
    !st.isDirectory() ||
    !st.uid ||
    st.uid !== roles.admissionUid ||
    st.gid !== roles.controlGid ||
    (st.mode & 0o7777) !== 0o750 ||
    fs.lstatSync(join(admission, 'start-intent.json'), { throwIfNoEntry: false })
  )
    fail();
}
function verifyNeverStartedNative(root, e, id, unit) {
  const state = manager(unit);
  pinned(state, e, unit);
  if (
    state.ActiveState !== 'inactive' ||
    state.SubState !== 'dead' ||
    state.InvocationID !== '' ||
    state.MainPID !== '0' ||
    state.ExecMainPID !== '0' ||
    state.ControlGroup !== '' ||
    !noUnitJob(unit) ||
    populated('/system.slice/' + unit)
  )
    fail();
  noStartIntent(root, e);
  assertRunnerAbsent(e.runnerUid);
  noStartIntent(root, e);
  return state;
}
function readNeverReservedNative(id, withdrawn) {
  if (process.platform !== 'linux' || process.getuid() !== 0) fail();
  const initial = loadDispatchEnrollment(id),
    { root, enrollment: e } = initial;
  const path = join(base, 'supervisor.db'),
    unit = 'ocw-supervised-' + id + '.service';
  const custody = () => {
    const s = fs.lstatSync(path);
    if (!s.isFile() || s.uid !== 0 || s.nlink !== 1 || (s.mode & 0o7777) !== 0o600) fail();
    return s;
  };
  const before = custody(),
    db = new DatabaseSync(path, { readOnly: true }),
    currentBoot = boot();
  const inspect = () => neverReservedSnapshot(db, e, id, currentBoot, { withdrawn });
  const native = (frame) => {
    if (withdrawn) {
      if (
        !isDeepStrictEqual(parse(readFile(join(root, 'cancelled'), 0o444)), {
          schema: 1,
          scopeHash: frame.scopeHash,
          boot: frame.boot,
          managerInvocation: null,
        })
      )
        fail();
    } else if (fs.lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false })) fail();
    return verifyNeverStartedNative(root, e, id, unit);
  };
  try {
    db.exec('BEGIN');
    const first = inspect(),
      physical = native(first);
    if (
      !isDeepStrictEqual(physical, native(first)) ||
      !isDeepStrictEqual(first, inspect()) ||
      !isDeepStrictEqual(initial, loadDispatchEnrollment(id)) ||
      boot() !== currentBoot
    )
      fail();
    db.exec('COMMIT');
    db.exec('BEGIN');
    const after = custody();
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      !isDeepStrictEqual(first, inspect()) ||
      !isDeepStrictEqual(physical, native(first))
    )
      fail();
    db.exec('COMMIT');
    return first;
  } finally {
    db.close();
  }
}
export function readNeverReservedObservation(id) {
  return readNeverReservedNative(id, false);
}
export function readWithdrawnReservation(id) {
  return readNeverReservedNative(id, true);
}

// Retirement is a read-only observation after canonical release. A
// released ledger row alone is insufficient: preserve the exact scope/grant,
// inspect the old pinned unit and ensure no runner, lane or pending job.
export function readReleasedReservation(id) {
  if (process.platform !== 'linux' || process.getuid() !== 0) fail();
  const initial = loadDispatchEnrollment(id),
    e = initial.enrollment;
  const path = join(base, 'supervisor.db'),
    unit = 'ocw-supervised-' + id + '.service';
  const custody = () => {
    const s = fs.lstatSync(path);
    if (!s.isFile() || s.uid !== 0 || s.nlink !== 1 || (s.mode & 0o7777) !== 0o600) fail();
    return s;
  };
  const before = custody(),
    db = new DatabaseSync(path, { readOnly: true }),
    currentBoot = boot();
  const inspect = () => {
    const saved = db.prepare('select * from broker_dispatch where id=?').get(id);
    const grant = db.prepare('select * from broker_grant where owner=?').get(id);
    const journal = db
      .prepare(
        "select seq,state from broker_journal where id=? and state in ('released','released-unused') order by seq",
      )
      .all(id);
    if (
      saved?.state !== 'released' ||
      saved.scope !== JSON.stringify(e) ||
      !uuid.test(saved.boot ?? '') ||
      db.prepare('select scopeHash from broker_profile where id=?').get(id)?.scopeHash !== dispatchScopeHash(e) ||
      grant?.claim !== e.request.claimIdentity ||
      grant.invocation !== e.request.invocation ||
      db.prepare('select 1 from broker_lane where id=? or runner=?').get(id, e.runnerUid) ||
      journal.length !== 1 ||
      (saved.manager === null
        ? saved.pid !== null || journal[0].state !== 'released-unused'
        : !hex.test(saved.manager) || !/^[1-9][0-9]*$/.test(saved.pid ?? '') || journal[0].state !== 'released')
    )
      fail();
    return { saved, grant, journal };
  };
  const native = () => {
    const state = manager(unit);
    pinned(state, e, unit);
    if (
      state.MainPID !== '0' ||
      !['', '/system.slice/' + unit].includes(state.ControlGroup) ||
      !(
        (state.ActiveState === 'inactive' && state.SubState === 'dead') ||
        (state.ActiveState === 'failed' && state.SubState === 'failed') ||
        (state.ActiveState === 'active' && state.SubState === 'exited')
      ) ||
      !noUnitJob(unit) ||
      populated('/system.slice/' + unit)
    )
      fail();
    assertRunnerAbsent(e.runnerUid);
    return state;
  };
  try {
    db.exec('BEGIN');
    const first = inspect(),
      physical = native();
    if (
      !isDeepStrictEqual(physical, native()) ||
      !isDeepStrictEqual(first, inspect()) ||
      !isDeepStrictEqual(initial, loadDispatchEnrollment(id)) ||
      boot() !== currentBoot
    )
      fail();
    db.exec('COMMIT');
    db.exec('BEGIN');
    const after = custody();
    if (before.dev !== after.dev || before.ino !== after.ino || !isDeepStrictEqual(first, inspect())) fail();
    db.exec('COMMIT');
    return {
      schema: 1,
      id,
      scopeHash: dispatchScopeHash(e),
      released: true,
      boot: first.saved.boot,
      managerInvocation: first.saved.manager,
      pid: first.saved.pid,
      journalSequence: first.journal[0].seq,
      currentBoot,
    };
  } finally {
    db.close();
  }
}

/** A new dynamic profile starts held. Only its never-used initial default
 * may transition to normal, atomically with the own one-shot journal entry.
 * An explicit operator hold, withdrawal, prior dispatch, or unknown history
 * is not a request to resume by selection. */
export function initializeDynamicBrokerMode(db, id, e, verifyReady) {
  if (
    typeof verifyReady !== 'function' ||
    verifyReady() !== true ||
    e.admission.id !== id ||
    e.request.profileId !== ENGINEERING_PROFILE ||
    e.admission.expiresAt <= Date.now()
  )
    fail();
  db.exec('BEGIN IMMEDIATE');
  try {
    const mode = db.prepare('select value from broker_mode where id=?').get(id)?.value,
      journal = db
        .prepare('select state from broker_journal where id=? order by seq')
        .all(id)
        .map((x) => x.state);
    if (
      db.prepare('select 1 from broker_dispatch where id=?').get(id) ||
      db.prepare('select 1 from broker_lane where id=? or runner=?').get(id, e.runnerUid) ||
      db
        .prepare('select 1 from broker_grant where owner=? or claim=? or invocation=?')
        .get(id, e.request.claimIdentity, e.request.invocation)
    )
      fail();
    if (mode === 'normal' && isDeepStrictEqual(journal, ['mode-initial-normal'])) {
      if (verifyReady() !== true || e.admission.expiresAt <= Date.now()) fail();
      db.exec('COMMIT');
      return { mode: 'normal', initial: true, replayed: true };
    }
    if (
      mode !== 'hold' ||
      journal.length ||
      verifyReady() !== true ||
      e.admission.expiresAt <= Date.now() ||
      db.prepare("update broker_mode set value='normal' where id=? and value='hold'").run(id).changes !== 1
    )
      fail();
    db.prepare('insert into broker_journal(id,state) values(?,?)').run(id, 'mode-initial-normal');
    db.exec('COMMIT');
    return { mode: 'normal', initial: true, replayed: false };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function dynamicBrokerReady(root, e) {
  const sha = (x) => createHash('sha256').update(x).digest('hex');
  const read = (path, limit = 1048576) => JSON.parse(readRootMigrationFile(path, limit));
  const membership = verifyPoolMembership(
    read(join(base, 'pool.json'), 65536),
    createPublicKey(readRootMigrationFile('/etc/ocw-supervised/pool-signing.pub', 8192)),
  );
  const slot = membership.record.slots.find((s) => s.id === e.admission.id);
  if (!slot || slot.scopeHash !== dispatchScopeHash(e) || slot.executorId !== e.request.executorId) return false;
  const candidate = read(join(root, 'candidate.json'));
  const ready = validateDynamicLaneReceipts({
    registration: read(join(root, 'provisioner-registration.json'), 16384),
    ready: read(join(root, 'provisioner-ready.json'), 16384),
    e,
    slot,
  });
  return (
    isDeepStrictEqual(candidate.admission, e.admission) &&
    isDeepStrictEqual(candidate.request, e.request) &&
    sha(canonicalEngineeringJson(candidate)) === ready.candidateSha256 &&
    sha(readRootMigrationFile(join(root, 'ordinaryEngineering.json'), 65536)) === slot.profileSha256
  );
}

export function openSupervisedBroker(id) {
  if (process.platform !== 'linux' || process.getuid() !== 0) fail();
  const initial = loadDispatchEnrollment(id);
  const { root, enrollment: e } = initial;
  const unit = 'ocw-supervised-' + id + '.service';
  const dir = join(root, 'supervisor');
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== 0 || st.gid !== e.supervisorControlGid || (st.mode & 0o7777) !== 0o750) fail();
  // Глобальная authority: SQLite находится вне каталогов runner/controller, не является очередью задач.
  const database = join(base, 'supervisor.db');
  if (!fs.existsSync(database)) {
    try {
      const fd = fs.openSync(database, 'wx', 0o600);
      fs.closeSync(fd);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const dbStat = fs.lstatSync(database);
  if (!dbStat.isFile() || dbStat.uid !== 0 || dbStat.nlink !== 1 || (dbStat.mode & 0o7777) !== 0o600) fail();
  const db = new DatabaseSync(database);
  db.exec(`PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS broker_profile(id TEXT PRIMARY KEY,scopeHash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS broker_grant(claim TEXT PRIMARY KEY,invocation TEXT NOT NULL UNIQUE,owner TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS broker_dispatch(id TEXT PRIMARY KEY,scope TEXT NOT NULL,boot TEXT NOT NULL,state TEXT NOT NULL,manager TEXT,pid TEXT,stop_ack INTEGER NOT NULL DEFAULT 0 CHECK(stop_ack IN (0,1)));
    CREATE TABLE IF NOT EXISTS broker_lane(runner INTEGER PRIMARY KEY,id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS broker_mode(id TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS broker_nonce(nonce TEXT PRIMARY KEY,id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS broker_journal(seq INTEGER PRIMARY KEY,id TEXT NOT NULL,state TEXT NOT NULL);
    `);
  if (
    !db
      .prepare('PRAGMA table_info(broker_dispatch)')
      .all()
      .some((column) => column.name === 'stop_ack')
  )
    db.exec('ALTER TABLE broker_dispatch ADD COLUMN stop_ack INTEGER NOT NULL DEFAULT 0 CHECK(stop_ack IN (0,1))');
  db.exec('BEGIN IMMEDIATE');
  try {
    // Старые tombstone без постоянного ограничения допуска не мигрируются догадкой.
    assertFencedDispatches(db);
    db.prepare('INSERT OR IGNORE INTO broker_profile VALUES (?,?)').run(id, dispatchScopeHash(e));
    if (db.prepare('SELECT scopeHash FROM broker_profile WHERE id=?').get(id).scopeHash !== dispatchScopeHash(e))
      fail();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  db.prepare("INSERT OR IGNORE INTO broker_mode VALUES (?,'hold')").run(id);
  const scope = JSON.stringify(e);
  const row = () => db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(id);
  const log = (state) => db.prepare('INSERT INTO broker_journal(id,state) VALUES (?,?)').run(id, state);
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const saved = db.prepare('SELECT scope,boot FROM broker_dispatch WHERE id=?').get(id);
      if (saved && (saved.scope !== scope || saved.boot !== boot())) fail();
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const revalidate = () => {
    if (!isDeepStrictEqual(initial, loadDispatchEnrollment(id))) fail();
  };
  const markCancelled = (saved) => {
    const cancellation = {
      schema: 1,
      scopeHash: dispatchScopeHash(e),
      boot: saved.boot,
      managerInvocation: saved.manager,
    };
    try {
      writeOnce(root, 'cancelled', cancellation);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!isDeepStrictEqual(parse(readFile(join(root, 'cancelled'), 0o444)), cancellation)) fail();
    }
    // Восстановление после writer crash до fsync каталога не создаёт новое право.
    const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  function permit(name, managerInvocation, boundBoot, purpose) {
    const value = parse(readFile(join(dir, name), 0o444));
    const engineering = purpose === 'consume' && e.request.profileId === ENGINEERING_PROFILE;
    const launchAuthorization = engineering ? value?.launchAuthorization : undefined;
    if (
      !exact(value, [
        'schema',
        'scopeHash',
        'boot',
        'managerInvocation',
        'receiptSha256',
        'source',
        'purpose',
        ...(launchAuthorization ? ['launchAuthorization'] : []),
      ]) ||
      (engineering &&
        (launchAuthorization
          ? !validEngineeringLaunchAuthorization(launchAuthorization, e.admission.expiresAt) ||
            launchAuthorization.receiptSha256 !== value.receiptSha256
          : e.admission.expiresAt - Date.now() > 120000)) ||
      value.schema !== 1 ||
      value.scopeHash !== createHash('sha256').update(scope).digest('hex') ||
      value.boot !== boundBoot ||
      value.managerInvocation !== managerInvocation ||
      !/^[a-f0-9]{64}$/.test(value.receiptSha256) ||
      value.source !== 'taskservice-authority' ||
      value.purpose !== purpose
    )
      fail();
    return launchAuthorization;
  }
  const inspect = () => {
    revalidate();
    const saved = row();
    const s = manager(unit);
    pinned(s, e, unit);
    if (!saved)
      return {
        state: 'not-dispatched',
        mode: db.prepare('SELECT value FROM broker_mode WHERE id=?').get(id).value,
        laneOwner: db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id ?? null,
      };
    if (saved.scope !== scope || saved.boot !== boot()) return { state: 'held-identity' };
    if (saved.state === 'released') return { state: 'released', boot: saved.boot, managerInvocation: saved.manager };
    if (!saved.manager)
      return {
        state: ['staged', 'withdrawn', 'reserved', 'released'].includes(saved.state) ? saved.state : 'dispatch-unknown',
        boot: saved.boot,
        laneOwner: db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id ?? null,
      };
    const preserved =
      saved.manager === s.InvocationID &&
      saved.pid === s.ExecMainPID &&
      ['', '/system.slice/' + unit].includes(s.ControlGroup);
    const reset = !preserved && resetAfterAcknowledgedStop(saved, s, noUnitJob(unit));
    if (!preserved && !reset) return { state: 'held-identity' };
    const validateCancellation = () => {
      const expected = {
        schema: 1,
        scopeHash: dispatchScopeHash(e),
        boot: saved.boot,
        managerInvocation: saved.manager,
      };
      if (!isDeepStrictEqual(parse(readFile(join(root, 'cancelled'), 0o444)), expected)) fail();
    };
    if (reset) {
      validateCancellation();
      if (db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id)
        return { state: 'held-identity' };
      assertRunnerAbsent(e.runnerUid);
    }
    const present = populated('/system.slice/' + unit);
    const natural =
      preserved &&
      ['dispatched', 'drained-held'].includes(saved.state) &&
      s.MainPID === '0' &&
      !present &&
      ((s.ActiveState === 'active' && s.SubState === 'exited') ||
        (s.ActiveState === 'failed' && s.SubState === 'failed'));
    if (natural) {
      if (!noUnitJob(unit)) return { state: 'held-identity' };
      assertRunnerAbsent(e.runnerUid);
    }
    const again = manager(unit);
    pinned(again, e, unit);
    revalidate();
    if (!isDeepStrictEqual(s, again) || saved.boot !== boot()) return { state: 'held-identity' };
    if (
      reset &&
      (!resetAfterAcknowledgedStop(saved, again, noUnitJob(unit)) ||
        db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id)
    )
      return { state: 'held-identity' };
    if (reset) {
      validateCancellation();
      assertRunnerAbsent(e.runnerUid);
    }
    if (natural) {
      if (!noUnitJob(unit)) return { state: 'held-identity' };
      assertRunnerAbsent(e.runnerUid);
    }
    const drained =
      natural ||
      (s.MainPID === '0' &&
        !present &&
        ['inactive', 'failed'].includes(s.ActiveState) &&
        ['dead', 'failed'].includes(s.SubState));
    const transition =
      drained && ((natural && saved.state === 'dispatched') || ['stop-intent', 'stop-acked'].includes(saved.state));
    if (transition)
      tx(() => {
        if (db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id) fail();
        if (
          db
            .prepare(
              "UPDATE broker_dispatch SET state='drained-held' WHERE id=? AND state=? AND scope=? AND boot=? AND manager=?",
            )
            .run(id, saved.state, scope, saved.boot, saved.manager).changes !== 1
        )
          fail();
        log('drained-held');
      });
    return {
      state: transition ? 'drained-held' : saved.state,
      drained,
      // Current process evidence, unlike the historical dispatch PID. This
      // uses the same pinned systemd/cgroup observation already read above.
      runnerActive:
        !drained &&
        !transition &&
        preserved &&
        saved.state === 'dispatched' &&
        s.ActiveState === 'active' &&
        s.SubState === 'running' &&
        s.MainPID === saved.pid &&
        present,
      managerInvocation: saved.manager,
      boot: saved.boot,
      pid: saved.pid,
      unit,
    };
  };
  return {
    close() {
      db.close();
    },
    handle(envelope) {
      revalidate();
      verifyBrokerEnvelope(e, id, envelope);
      const existing = row();
      if (existing && (existing.scope !== scope || existing.boot !== boot())) fail();
      tx(() => {
        db.prepare('INSERT INTO broker_nonce VALUES (?,?)').run(envelope.nonce, id);
      });
      const request = {
        op: envelope.op,
        request: e.request,
        ...(envelope.op === 'mode' ? { mode: envelope.mode } : {}),
      };
      if (!exact(request, ['op', 'request']) && !exact(request, ['op', 'request', 'mode'])) fail();
      if (
        !isDeepStrictEqual(request.request, e.request) ||
        !['stage', 'withdraw', 'reserve', 'release', 'start', 'inspect', 'stop', 'journal', 'mode'].includes(request.op)
      )
        fail();
      if (request.op === 'mode') {
        if (!exact(request, ['op', 'request', 'mode']) || !['normal', 'hold', 'initial-normal'].includes(request.mode))
          fail();
        if (request.mode === 'initial-normal')
          return initializeDynamicBrokerMode(db, id, e, () => dynamicBrokerReady(root, e));
        db.prepare('UPDATE broker_mode SET value=? WHERE id=?').run(request.mode, id);
        log('mode-' + request.mode);
        return { mode: request.mode };
      }
      if (!exact(request, ['op', 'request'])) fail();
      if (request.op === 'journal')
        return {
          journal: db.prepare('SELECT seq,state FROM broker_journal WHERE id=? ORDER BY seq DESC LIMIT 100').all(id),
        };
      if (request.op === 'inspect') return inspect();
      if (request.op === 'stop') {
        const saved = row();
        if (['drained-held', 'stop-acked'].includes(saved?.state)) {
          const physical = inspect();
          if (physical.state === 'drained-held' && physical.drained === true)
            tx(() => {
              const current = row();
              if (
                current.state !== 'drained-held' ||
                current.manager !== saved.manager ||
                current.pid !== saved.pid ||
                current.scope !== scope ||
                current.boot !== saved.boot ||
                db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id
              )
                fail();
              revalidate();
              assertRunnerAbsent(e.runnerUid);
              markCancelled(current);
            });
          return physical;
        }
        if (saved?.state === 'released')
          return { state: 'released', boot: saved.boot, managerInvocation: saved.manager };
        if (saved?.state === 'reserved' && saved.manager === null && saved.pid === null) {
          return tx(() => {
            const current = row();
            if (
              !current ||
              current.state !== 'reserved' ||
              current.manager !== null ||
              current.pid !== null ||
              current.scope !== scope ||
              current.boot !== boot() ||
              db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id ||
              db.prepare("SELECT count(*) n FROM broker_journal WHERE id=? AND state='dispatch-unknown'").get(id).n !==
                0
            )
              fail();
            assertRunnerAbsent(e.runnerUid);
            const first = manager(unit);
            pinned(first, e, unit);
            if (
              first.ActiveState !== 'inactive' ||
              first.SubState !== 'dead' ||
              first.MainPID !== '0' ||
              first.ExecMainPID !== '0' ||
              first.InvocationID !== '' ||
              first.ControlGroup !== '' ||
              populated('/system.slice/' + unit) ||
              !noUnitJob(unit)
            )
              fail();
            const again = manager(unit);
            pinned(again, e, unit);
            assertRunnerAbsent(e.runnerUid);
            revalidate();
            if (!isDeepStrictEqual(first, again) || current.boot !== boot()) fail();
            markCancelled(current);
            log('cancelled-reserved');
            return {
              state: 'cancelled-reserved-held',
              boot: current.boot,
              managerInvocation: null,
              neverDispatched: true,
            };
          });
        }
        if (!saved || !saved.manager || saved.scope !== scope || saved.boot !== boot()) fail();
        const s = manager(unit);
        pinned(s, e, unit);
        if (s.InvocationID !== saved.manager || s.ExecMainPID !== saved.pid) fail();
        tx(() => {
          if (db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id) fail();
          const liveRow = row();
          if (
            !liveRow ||
            !['dispatched', 'stop-intent'].includes(liveRow.state) ||
            liveRow.scope !== scope ||
            liveRow.boot !== saved.boot ||
            liveRow.manager !== saved.manager
          )
            fail();
          markCancelled(saved);
          if (
            db
              .prepare(
                "UPDATE broker_dispatch SET state='stop-intent' WHERE id=? AND state IN ('dispatched','stop-intent') AND scope=? AND boot=? AND manager=?",
              )
              .run(id, scope, saved.boot, saved.manager).changes !== 1
          )
            fail();
          log('stop-intent');
        });
        execFileSync('/usr/bin/systemctl', ['stop', unit], {
          timeout: 5000,
          maxBuffer: 1024,
          env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        });
        revalidate();
        tx(() => {
          const current = row();
          if (
            !current ||
            current.state !== 'stop-intent' ||
            current.scope !== scope ||
            current.boot !== saved.boot ||
            current.manager !== saved.manager ||
            current.pid !== saved.pid ||
            current.boot !== boot() ||
            db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id
          )
            fail();
          const expected = {
            schema: 1,
            scopeHash: dispatchScopeHash(e),
            boot: saved.boot,
            managerInvocation: saved.manager,
          };
          if (!isDeepStrictEqual(parse(readFile(join(root, 'cancelled'), 0o444)), expected)) fail();
          if (
            db
              .prepare(
                "UPDATE broker_dispatch SET state='stop-acked',stop_ack=1 WHERE id=? AND state='stop-intent' AND scope=? AND boot=? AND manager=? AND pid=?",
              )
              .run(id, scope, saved.boot, saved.manager, saved.pid).changes !== 1
          )
            fail();
          log('stop-acked');
        });
        return inspect();
      }
      const known = row();
      if (request.op === 'release') {
        const saved = row();
        if (!saved) fail();
        if (saved.state === 'released')
          return { state: 'released', boot: saved.boot, managerInvocation: saved.manager };
        if (saved.state === 'reserved' && saved.manager === null) {
          assertRunnerAbsent(e.runnerUid);
          permit('release-permit.json', null, saved.boot, 'unused-revocation');
          const first = manager(unit);
          pinned(first, e, unit);
          if (
            first.ActiveState !== 'inactive' ||
            first.SubState !== 'dead' ||
            first.MainPID !== '0' ||
            populated('/system.slice/' + unit)
          )
            fail();
          const again = manager(unit);
          pinned(again, e, unit);
          revalidate();
          if (!isDeepStrictEqual(first, again) || saved.boot !== boot()) fail();
          tx(() => {
            if (db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id) fail();
            if (
              db
                .prepare(
                  "UPDATE broker_dispatch SET state='released' WHERE id=? AND state='reserved' AND manager IS NULL AND scope=? AND boot=?",
                )
                .run(id, scope, saved.boot).changes !== 1
            )
              fail();
            db.prepare('DELETE FROM broker_lane WHERE runner=? AND id=?').run(e.runnerUid, id);
            log('released-unused');
          });
          return { state: 'released' };
        }
        const observation = inspect();
        const current = row();
        if (!observation.drained || current.state !== 'drained-held') fail();
        assertRunnerAbsent(e.runnerUid);
        permit('release-permit.json', current.manager, current.boot, 'terminal-or-revocation');
        tx(() => {
          if (db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id) fail();
          if (
            db
              .prepare(
                "UPDATE broker_dispatch SET state='released' WHERE id=? AND state='drained-held' AND scope=? AND boot=? AND manager=?",
              )
              .run(id, scope, current.boot, current.manager).changes !== 1
          )
            fail();
          db.prepare('DELETE FROM broker_lane WHERE runner=? AND id=?').run(e.runnerUid, id);
          log('released');
        });
        return { state: 'released' };
      }
      if (request.op === 'withdraw') {
        return tx(() => {
          const current = row();
          if (current?.state === 'withdrawn') return { state: 'withdrawn' };
          if (current) {
            if (
              !['staged', 'reserved'].includes(current.state) ||
              current.manager !== null ||
              current.pid !== null ||
              current.stop_ack !== 0 ||
              db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id
            )
              fail();
            assertRunnerAbsent(e.runnerUid);
            if (current.state === 'reserved') {
              const roles = parse(readFile(join(root, 'launch-roles.json'), 0o444));
              if (!e.taskServiceOrigin || roles.scopeHash !== dispatchScopeHash(e) || current.boot !== boot()) fail();
              const admission = join(root, 'admission');
              const hasIntent = () => {
                const st = fs.lstatSync(admission);
                if (
                  !st.isDirectory() ||
                  !st.uid ||
                  st.uid !== roles.admissionUid ||
                  st.gid !== roles.controlGid ||
                  (st.mode & 0o7777) !== 0o750
                )
                  fail();
                return !!fs.lstatSync(join(admission, 'start-intent.json'), { throwIfNoEntry: false });
              };
              if (!fenceUnsentStart(hasIntent, () => markCancelled(current))) return { state: 'held' };
            }
            if (
              db
                .prepare("update broker_dispatch set state='withdrawn' where id=? and state=? and scope=? and boot=?")
                .run(id, current.state, scope, current.boot).changes !== 1
            )
              fail();
            if (db.prepare('delete from broker_lane where runner=? and id=?').run(e.runnerUid, id).changes !== 1)
              fail();
          } else {
            if (e.request.profileId === ENGINEERING_PROFILE) {
              // No physical reservation was made. Check the actual absence
              // under the same root transaction before writing the permanent
              // authenticated withdrawal, without fabricating a reserved row.
              const currentBoot = boot();
              const first = neverReservedSnapshot(db, e, id, currentBoot, { requireHold: false });
              const physical = verifyNeverStartedNative(root, e, id, unit);
              if (
                !isDeepStrictEqual(first, neverReservedSnapshot(db, e, id, currentBoot, { requireHold: false })) ||
                !isDeepStrictEqual(physical, verifyNeverStartedNative(root, e, id, unit)) ||
                boot() !== currentBoot
              )
                fail();
              revalidate();
            }
            db.prepare('INSERT INTO broker_grant VALUES (?,?,?)').run(
              e.request.claimIdentity,
              e.request.invocation,
              id,
            );
            db.prepare("insert into broker_dispatch(id,scope,boot,state) values(?,?,?,'withdrawn')").run(
              id,
              scope,
              boot(),
            );
          }
          markCancelled(row());
          log('withdrawn');
          return { state: 'withdrawn' };
        });
      }
      if (request.op === 'reserve' || request.op === 'stage') {
        if (known) {
          if (known.state === 'staged' && request.op === 'reserve') {
            return tx(() => {
              if (
                e.admission.expiresAt <= Date.now() ||
                fs.lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false }) ||
                db.prepare('select value from broker_mode where id=?').get(id)?.value !== 'normal' ||
                db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id
              )
                fail();
              if (
                db
                  .prepare(
                    "update broker_dispatch set state='reserved' where id=? and state='staged' and scope=? and boot=?",
                  )
                  .run(id, scope, known.boot).changes !== 1
              )
                fail();
              log('reserved');
              return { state: 'reserved' };
            });
          }
          if (
            known.scope !== scope ||
            (known.state === 'reserved' &&
              db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id)
          )
            fail();
          return {
            state: known.state,
            boot: known.boot,
            laneOwner: db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id ?? null,
          };
        }
        let phase = 'runner-absence';
        let candidate;
        try {
          assertRunnerAbsent(e.runnerUid, e.request.profileId === ENGINEERING_PROFILE ? 12 : 4);
          phase = 'native-unit-observation';
          candidate = manager(unit);
          pinned(candidate, e, unit);
        } catch (error) {
          if (e.request.profileId === ENGINEERING_PROFILE) console.error('Engineering broker pre-stage held: ' + phase);
          throw error;
        }
        if (
          candidate.ActiveState !== 'inactive' ||
          candidate.SubState !== 'dead' ||
          candidate.MainPID !== '0' ||
          populated('/system.slice/' + unit)
        )
          fail();
        if (e.admission.expiresAt <= Date.now() || fs.lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false }))
          fail();
        const status = request.op === 'stage' ? 'staged' : 'reserved';
        tx(() => {
          if (
            db.prepare('SELECT value FROM broker_mode WHERE id=?').get(id).value !== 'normal' ||
            db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)
          )
            fail();
          // Один допуск не переносится в другой профиль или UID даже после освобождения ресурса.
          db.prepare('INSERT INTO broker_grant VALUES (?,?,?)').run(e.request.claimIdentity, e.request.invocation, id);
          db.prepare('INSERT INTO broker_dispatch(id,scope,boot,state,manager,pid) VALUES (?,?,?,?,NULL,NULL)').run(
            id,
            scope,
            boot(),
            status,
          );
          db.prepare('INSERT INTO broker_lane VALUES (?,?)').run(e.runnerUid, id);
          log(status);
        });
        return { state: status };
      }
      if (!known) fail();
      if (known.state !== 'reserved') return inspect();
      if (
        known.scope !== scope ||
        known.boot !== boot() ||
        e.admission.expiresAt <= Date.now() ||
        fs.lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false })
      )
        fail();
      assertRunnerAbsent(e.runnerUid);
      const launchAuthorization = permit('dispatch-permit.json', null, known.boot, 'consume');
      const s = manager(unit);
      pinned(s, e, unit);
      if (
        s.ActiveState !== 'inactive' ||
        s.SubState !== 'dead' ||
        s.MainPID !== '0' ||
        populated('/system.slice/' + unit)
      )
        fail();
      tx(() => {
        if (!isDeepStrictEqual(launchAuthorization, permit('dispatch-permit.json', null, known.boot, 'consume')))
          fail();
        if (
          db.prepare('SELECT value FROM broker_mode WHERE id=?').get(id).value !== 'normal' ||
          fs.lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false }) ||
          db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid)?.id !== id
        )
          fail();
        if (
          db
            .prepare(
              "UPDATE broker_dispatch SET state='dispatch-unknown' WHERE id=? AND state='reserved' AND scope=? AND boot=?",
            )
            .run(id, scope, known.boot).changes !== 1
        )
          fail();
        log('dispatch-unknown');
      });
      // Неопределённый ответ навсегда оставляет tombstone. Повторный start только читает inspect.
      if (launchAuthorization && !validEngineeringLaunchAuthorization(launchAuthorization, e.admission.expiresAt))
        return { state: 'dispatch-unknown' };
      execFileSync('/usr/bin/systemctl', ['start', '--no-block', unit], {
        timeout: 5000,
        maxBuffer: 1024,
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      });
      const cgroup = '/system.slice/' + unit;
      const deadline = Date.now() + 5000;
      let live = null,
        observedInvocation = null,
        observedPid = null;
      // Повторяются только чтения в исходном стеке единственного start; после unknown усвоения нет.
      for (let index = 0; index < 12 && Date.now() < deadline; index++) {
        revalidate();
        if (row().boot !== boot() || fs.lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false }))
          return { state: 'dispatch-unknown' };
        const first = manager(unit, deadline);
        pinned(first, e, unit);
        if (hex.test(first.InvocationID)) {
          if (observedInvocation && observedInvocation !== first.InvocationID) return { state: 'dispatch-unknown' };
          observedInvocation = first.InvocationID;
        }
        if (/^[1-9][0-9]*$/.test(first.MainPID) && first.ExecMainPID === first.MainPID) {
          if (observedPid && observedPid !== first.MainPID) return { state: 'dispatch-unknown' };
          observedPid = first.MainPID;
        }
        if (stableBrokerLaunch(first, first, cgroup) && populated(cgroup)) {
          const second = manager(unit, deadline);
          pinned(second, e, unit);
          if (
            second.InvocationID !== observedInvocation ||
            (observedPid && second.MainPID !== '0' && second.MainPID !== observedPid)
          )
            return { state: 'dispatch-unknown' };
          revalidate();
          if (stableBrokerLaunch(first, second, cgroup) && populated(cgroup) && row().boot === boot()) {
            live = second;
            break;
          }
        }
        if (['inactive', 'failed'].includes(first.ActiveState) && first.MainPID === '0' && hex.test(first.InvocationID))
          return { state: 'dispatch-unknown' };
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Math.min(50, deadline - Date.now())));
      }
      if (!live) return { state: 'dispatch-unknown' };
      const {
        supervisorControlGid: _group,
        unitSha256: _hash,
        unitCommandSha256: _cmd,
        supervisorControlPublicKey: _key,
        ...witnessEnrollment
      } = e;
      try {
        if (launchAuthorization && !validEngineeringLaunchAuthorization(launchAuthorization, e.admission.expiresAt))
          return { state: 'dispatch-unknown' };
        writeOnce(root, 'enrollment.json', {
          ...witnessEnrollment,
          managerInvocation: live.InvocationID,
          ...(launchAuthorization && { launchAuthorization }),
        });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return { state: 'dispatch-unknown' };
      }
      tx(() => {
        db.prepare("UPDATE broker_dispatch SET state='dispatched',manager=?,pid=? WHERE id=? AND manager IS NULL").run(
          live.InvocationID,
          live.MainPID,
          id,
        );
        log('dispatched');
      });
      return inspect();
    },
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [action, id, ...extra] = process.argv.slice(2);
    if (action !== 'handle' || extra.length) fail();
    const input = fs.readFileSync(0);
    if (input.length > 2048) fail();
    const broker = openSupervisedBroker(id);
    try {
      console.log(JSON.stringify(broker.handle(parse(input))));
    } finally {
      broker.close();
    }
  } catch {
    console.error('Операция supervisor удержана');
    process.exitCode = 1;
  }
}
