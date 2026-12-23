// Независимый наблюдатель процесса. Полномочий на запуск и подтверждение результата нет.
import * as fs from 'node:fs';
import {
  ENGINEERING_PROFILE,
  validateEngineeringScope,
  validEngineeringLaunchAuthorization,
} from './src/common/index.mjs';
import { taskAuthorityKeys, requestNoteKeys } from './supervised-task-authority-config.mjs';

import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const fields = [
  'Id',
  'User',
  'DynamicUser',
  'LoadState',
  'ActiveState',
  'SubState',
  'InvocationID',
  'ControlGroup',
  'Result',
  'MainPID',
  'ExecMainPID',
  'ExecMainCode',
  'ExecMainStatus',
];
const hex32 = /^[a-f0-9]{32}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const admissionKeys = ['id', 'project', 'devId', 'generation', 'attempt', 'version', 'expiresAt'];
function deepFreeze(value) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') deepFreeze(child);
  return Object.freeze(value);
}

function exact(obj, keys) {
  return (
    obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    Object.keys(obj).sort().join(',') === [...keys].sort().join(',')
  );
}
function checkedAdmission(a) {
  if (
    !exact(a, admissionKeys) ||
    !hex32.test(a.id) ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(a.project) ||
    ![a.devId, a.generation, a.attempt].every((v) => Number.isSafeInteger(v) && v > 0) ||
    a.version !== 1 ||
    !Number.isSafeInteger(a.expiresAt)
  )
    throw new Error('Rejected witness admission');
  return a;
}
function equalAdmission(a, b) {
  return admissionKeys.every((key) => a[key] === b[key]);
}
export function validSupervisedTaskRef(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    value === value.trim() &&
    !/[\p{C}]/u.test(value) &&
    !['.', '..', 'capabilities'].includes(value)
  );
}
function read(file, uid, mode, gid = undefined) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (
      !st.isFile() ||
      st.uid !== uid ||
      (st.mode & 0o7777) !== mode ||
      (gid !== undefined && st.gid !== gid) ||
      st.nlink !== 1 ||
      st.size > 16384
    )
      throw new Error('Rejected witness frame custody');
    const buf = Buffer.alloc(16385);
    const n = fs.readSync(fd, buf);
    if (n !== st.size) throw new Error('Unstable witness frame');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n)));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function persist(dir, name, data, gid) {
  const temp = join(dir, '.stage-' + randomUUID());
  let error;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data));
    fs.fchownSync(fd, process.getuid(), gid);
    fs.fchmodSync(fd, 0o640);
    fs.fsyncSync(fd);
    fs.linkSync(temp, join(dir, name));
  } catch (e) {
    error = e;
  } finally {
    fs.closeSync(fd);
  }
  fs.unlinkSync(temp);
  if (error && error.code !== 'EEXIST') throw error;
  const d = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(d);
  } finally {
    fs.closeSync(d);
  }
}

export function loadSupervisedEnrollment(admissionId, expectedRole) {
  if (!['controller', 'witness'].includes(expectedRole)) throw Error('Rejected reader role');
  if (process.platform !== 'linux' || !hex32.test(admissionId)) throw Error('Rejected enrollment');
  const root = '/var/lib/ocw-supervised/' + admissionId;
  for (const dir of ['/', '/var', '/var/lib', '/var/lib/ocw-supervised', root]) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== 0 || st.mode & 0o022) throw Error('Rejected ancestor custody');
  }
  const enrollment = read(join(root, 'enrollment.json'), 0, 0o444);
  if (
    !exact(enrollment, [
      'admission',
      'ref',
      'devId',
      'request',
      'managerInvocation',
      'controllerUid',
      'runnerUid',
      'witnessUid',
      'witnessReadGid',
      ...(enrollment?.request?.profileId === ENGINEERING_PROFILE && Object.hasOwn(enrollment, 'launchAuthorization')
        ? ['launchAuthorization']
        : []),
      ...taskAuthorityKeys(enrollment),
    ])
  )
    throw Error('Rejected enrollment schema');
  const a = checkedAdmission(enrollment.admission);
  const r = enrollment.request;
  if (
    a.id !== admissionId ||
    enrollment.devId !== a.devId ||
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
    !hex32.test(enrollment.managerInvocation) ||
    !uuid.test(r.queueId) ||
    !uuid.test(r.invocation) ||
    !uuid.test(r.claimIdentity) ||
    ![r.expectedRev, r.generation, r.attempt].every((v) => Number.isSafeInteger(v) && v > 0) ||
    !Number.isSafeInteger(r.expectedRev + 1) ||
    r.generation !== a.generation ||
    r.attempt !== a.attempt ||
    r.project !== a.project ||
    !['main', 'freellmapi'].includes(r.executorId) ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(r.profileId) ||
    !(typeof r.branch === 'string' && /^[a-zA-Z0-9/_.-]{1,120}$/.test(r.branch)) ||
    !validSupervisedTaskRef(enrollment.ref)
  )
    throw Error('Rejected enrollment scope');
  if (r.profileId === ENGINEERING_PROFILE) validateEngineeringScope(r, enrollment.devId);
  const uids = [enrollment.controllerUid, enrollment.runnerUid, enrollment.witnessUid];
  if (
    !uids.every((u) => Number.isSafeInteger(u) && u > 0) ||
    new Set(uids).size !== 3 ||
    process.getuid() !== enrollment[expectedRole + 'Uid'] ||
    !Number.isSafeInteger(enrollment.witnessReadGid) ||
    enrollment.witnessReadGid < 1
  )
    throw Error('Rejected role custody');
  return { root, enrollment };
}

export function readWitnessFrame(admissionId, name) {
  if (!['launch.json', 'terminal.json'].includes(name)) throw Error('Rejected frame');
  const { root, enrollment } = loadSupervisedEnrollment(admissionId, 'controller');
  const dir = join(root, 'witness');
  const st = fs.lstatSync(dir);
  if (
    !st.isDirectory() ||
    st.uid !== enrollment.witnessUid ||
    st.gid !== enrollment.witnessReadGid ||
    (st.mode & 0o7777) !== 0o750
  )
    throw Error('Rejected witness directory');
  return read(join(dir, name), enrollment.witnessUid, 0o640, enrollment.witnessReadGid);
}

// Pure comparison only; it cannot provide kernel observations or bypass the CLI custody loader.
export function sameProcessObservation(bind, state, boot, runnerUid, allowRemoved = false) {
  return (
    boot === bind.boot &&
    state.InvocationID === bind.invocation &&
    (state.ControlGroup === bind.cgroup || (allowRemoved && state.ControlGroup === '')) &&
    state.ExecMainPID === bind.pid &&
    state.User === String(runnerUid) &&
    state.DynamicUser === 'no'
  );
}
export function populatedCgroup(events, wanted) {
  return new RegExp('^populated ' + (wanted ? '1' : '0') + '$', 'm').test(events);
}

export class SupervisedProcessWitness {
  constructor(admissionId) {
    const { root, enrollment } = loadSupervisedEnrollment(admissionId, 'witness');
    const dir = join(root, 'witness');
    const st = fs.lstatSync(dir);
    if (
      !st.isDirectory() ||
      st.uid !== enrollment.witnessUid ||
      st.gid !== enrollment.witnessReadGid ||
      (st.mode & 0o7777) !== 0o750
    )
      throw Error('Rejected witness directory');
    this.root = root;
    this.dir = dir;
    this.uid = process.getuid();
    this.gid = enrollment.witnessReadGid;
    this.enrollment = deepFreeze(structuredClone(enrollment));
    this.unit = 'ocw-supervised-' + admissionId + '.service';
    Object.freeze(this);
  }

  revalidate() {
    const { enrollment } = loadSupervisedEnrollment(this.enrollment.admission.id, 'witness');
    if (!isDeepStrictEqual(enrollment, this.enrollment)) throw Error('Changed enrollment');
  }

  status() {
    // Аргументы заданы кодом либо точной защищённой конфигурацией владельца.
    const stdout = execFileSync(
      '/usr/bin/systemctl',
      ['show', '--no-pager', '--property=' + fields.join(','), this.unit],
      {
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 8192,
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      },
    );
    const data = Object.fromEntries(
      stdout
        .trimEnd()
        .split('\n')
        .map((line) => {
          const i = line.indexOf('=');
          return [line.slice(0, i), line.slice(i + 1)];
        }),
    );
    if (
      !exact(data, fields) ||
      data.Id !== this.unit ||
      data.LoadState !== 'loaded' ||
      data.User !== String(this.enrollment.runnerUid) ||
      data.DynamicUser !== 'no'
    )
      throw new Error('Unknown fixed runner unit');
    return data;
  }

  start() {
    this.revalidate();
    const a = this.enrollment.admission;
    const boot = this.boot();
    const s = this.status();
    const expected = '/system.slice/' + this.unit;
    if (
      a.expiresAt <= Date.now() ||
      (this.enrollment.launchAuthorization
        ? !validEngineeringLaunchAuthorization(this.enrollment.launchAuthorization, a.expiresAt)
        : a.expiresAt > Date.now() + 120_000) ||
      !hex32.test(s.InvocationID) ||
      s.InvocationID !== this.enrollment.managerInvocation ||
      s.ControlGroup !== expected ||
      !['activating', 'active'].includes(s.ActiveState) ||
      !['start', 'running'].includes(s.SubState) ||
      !/^[1-9][0-9]*$/.test(s.MainPID) ||
      s.ExecMainPID !== s.MainPID
    )
      throw new Error('No definitive bound launch');
    const events = fs.readFileSync(join('/sys/fs/cgroup', expected, 'cgroup.events'), 'utf8');
    const again = this.status();
    if (!populatedCgroup(events, true) || boot !== this.boot() || fields.some((k) => again[k] !== s[k]))
      throw new Error('Unstable launch witness');
    this.revalidate();
    const bind = { admission: a, boot, invocation: s.InvocationID, cgroup: expected, pid: s.MainPID };
    persist(
      this.dir,
      'launch.json',
      { ref: this.enrollment.ref, devId: a.devId, launch: bind, request: this.enrollment.request },
      this.gid,
    );
    const saved = this.launch(a);
    if (Object.keys(bind).some((k) => k !== 'admission' && bind[k] !== saved[k]))
      throw new Error('Witness launch already bound to another invocation');
    this.revalidate();
    return { ref: this.enrollment.ref, devId: a.devId, launch: saved, request: this.enrollment.request };
  }

  boot() {
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (!uuid.test(boot)) throw new Error('Unknown Linux boot');
    return boot;
  }

  launch(a) {
    const frame = read(join(this.dir, 'launch.json'), this.uid, 0o640, this.gid);
    if (
      !exact(frame, ['ref', 'devId', 'launch', 'request']) ||
      frame.ref !== this.enrollment.ref ||
      frame.devId !== a.devId ||
      !isDeepStrictEqual(frame.request, this.enrollment.request)
    )
      throw Error('Changed enrollment');
    const bind = frame.launch;
    if (
      !exact(bind, ['admission', 'boot', 'invocation', 'cgroup', 'pid']) ||
      !equalAdmission(checkedAdmission(bind.admission), a) ||
      bind.cgroup !== '/system.slice/' + this.unit ||
      !hex32.test(bind.invocation) ||
      bind.invocation !== this.enrollment.managerInvocation ||
      !uuid.test(bind.boot) ||
      !/^[1-9][0-9]*$/.test(bind.pid)
    )
      throw new Error('No matching durable launch witness');
    return bind;
  }

  sameInvocation(bind, s, allowRemoved = false) {
    return sameProcessObservation(bind, s, this.boot(), this.enrollment.runnerUid, allowRemoved);
  }

  terminal() {
    this.revalidate();
    const a = this.enrollment.admission;
    const bind = this.launch(a);
    const s = this.status();
    if (!this.sameInvocation(bind, s, true)) return { phase: 'held-invocation' };
    const reaped =
      (s.ActiveState === 'active' && s.SubState === 'exited') ||
      (s.ActiveState === 'failed' && s.SubState === 'failed');
    if (!reaped || s.MainPID !== '0' || s.ExecMainCode !== '1' || !/^\d+$/.test(s.ExecMainStatus))
      return { phase: 'held-no-definitive-exit' };
    if (fs.lstatSync(join(this.root, 'cancelled'), { throwIfNoEntry: false }))
      return { phase: 'held-cancelled-unconfirmed' };
    const cgroup = join('/sys/fs/cgroup', bind.cgroup);
    let events;
    try {
      events = fs.readFileSync(join(cgroup, 'cgroup.events'), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Linux удаляет прежде наблюдавшуюся cgroup только после её опустошения.
      // Неизвестный родитель, mount или сохранившийся каталог не доказывают отсутствие процесса.
      if (
        fs.statfsSync('/sys/fs/cgroup').type !== 0x63677270 ||
        !fs.lstatSync('/sys/fs/cgroup/system.slice').isDirectory() ||
        fs.lstatSync(cgroup, { throwIfNoEntry: false })
      )
        return { phase: 'held-cgroup-unobserved' };
      events = 'populated 0';
    }
    if (!populatedCgroup(events, false)) return { phase: 'held-not-empty' };
    const after = this.status();
    if (!this.sameInvocation(bind, after, true) || fields.some((k) => after[k] !== s[k]))
      return { phase: 'held-invocation' };
    if (fs.lstatSync(join(this.root, 'cancelled'), { throwIfNoEntry: false }))
      return { phase: 'held-cancelled-unconfirmed' };
    this.revalidate();
    const passed = s.Result === 'success' && s.ExecMainStatus === '0';
    if (!passed && !(s.Result === 'exit-code' && Number(s.ExecMainStatus) > 0))
      return { phase: 'held-no-definitive-exit' };
    const out = {
      admission: a,
      invocation: bind.invocation,
      boot: bind.boot,
      cgroup: bind.cgroup,
      phase: passed ? 'process-exited-success' : 'definitive-process-failure',
      exit: Number(s.ExecMainStatus),
    };
    persist(this.dir, 'terminal.json', out, this.gid);
    if (JSON.stringify(this.readback()) !== JSON.stringify(out))
      throw new Error('Witness already finalized with different evidence');
    return out;
  }

  readback() {
    this.revalidate();
    const out = read(join(this.dir, 'terminal.json'), this.uid, 0o640, this.gid);
    if (!out) {
      this.revalidate();
      return null;
    }
    const bind = this.launch(this.enrollment.admission);
    if (
      !exact(out, ['admission', 'invocation', 'boot', 'cgroup', 'phase', 'exit']) ||
      !equalAdmission(checkedAdmission(out.admission), this.enrollment.admission) ||
      ['invocation', 'boot', 'cgroup'].some((k) => out[k] !== bind[k]) ||
      !['process-exited-success', 'definitive-process-failure'].includes(out.phase) ||
      !Number.isSafeInteger(out.exit) ||
      out.exit < 0 ||
      out.exit > 255 ||
      (out.phase === 'process-exited-success') !== (out.exit === 0)
    )
      throw Error('Rejected terminal scope');
    this.revalidate();
    return out;
  }
}
