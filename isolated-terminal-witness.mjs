// One protected fixture witness; install/dispatcher do not import this module.
import * as fs from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const fields = [
  'Id',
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
    !/^4{32}$/.test(a.id) ||
    a.project !== 'fixture-site' ||
    a.devId !== 71002 ||
    a.generation !== 2 ||
    a.attempt !== 1 ||
    a.version !== 1 ||
    !Number.isSafeInteger(a.expiresAt)
  )
    throw new Error('Rejected witness admission');
  return a;
}
function equalAdmission(a, b) {
  return admissionKeys.every((key) => a[key] === b[key]);
}
function read(file, uid, mode) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o777) !== mode || st.nlink !== 1 || st.size > 2048)
      throw new Error('Rejected witness frame custody');
    const buf = Buffer.alloc(2049);
    const n = fs.readSync(fd, buf);
    if (n !== st.size) throw new Error('Unstable witness frame');
    return JSON.parse(buf.subarray(0, n));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function persist(dir, name, data) {
  const temp = join(dir, '.stage-' + randomUUID());
  let error;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data));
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

export class IsolatedTerminalWitness {
  constructor({ root, controllerUid, runnerUid } = {}) {
    const m = /^\/var\/lib\/ocw-isolated-native\.([A-Za-z0-9]+)$/.exec(root);
    const uid = process.getuid();
    if (
      process.platform !== 'linux' ||
      !m ||
      ![uid, controllerUid, runnerUid].every((v) => Number.isSafeInteger(v) && v > 0) ||
      new Set([uid, controllerUid, runnerUid]).size !== 3
    )
      throw new Error('Rejected witness enrollment');
    const dirs = [
      [root, 0, 0o755],
      [join(root, 'witness'), uid, 0o700],
      [join(root, 'operator'), 0, 0o755],
      [join(root, 'input'), controllerUid, 0o2750],
    ];
    for (const [dir, owner, mode] of dirs) {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.uid !== owner || (st.mode & 0o7777) !== mode)
        throw new Error('Rejected witness directory custody');
    }
    this.root = root;
    this.unit = 'ocw-isolated-proof-' + m[1].toLowerCase() + '-lifecycle.service';
    this.dir = join(root, 'witness');
    this.uid = uid;
    this.controllerUid = controllerUid;
    Object.freeze(this);
  }

  status() {
    // All argv are checked-in constants or derived from the exact root-owned enrollment.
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
    if (!exact(data, fields) || data.Id !== this.unit || data.LoadState !== 'loaded')
      throw new Error('Unknown fixed runner unit');
    return data;
  }

  start() {
    const a = checkedAdmission(read(join(this.root, 'input/lifecycle.json'), this.controllerUid, 0o640));
    const boot = this.boot();
    const s = this.status();
    const expected = '/system.slice/' + this.unit;
    if (
      a.expiresAt <= Date.now() ||
      a.expiresAt > Date.now() + 120_000 ||
      !hex32.test(s.InvocationID) ||
      s.ControlGroup !== expected ||
      !['activating', 'active'].includes(s.ActiveState) ||
      !['start', 'running'].includes(s.SubState) ||
      !/^[1-9][0-9]*$/.test(s.MainPID) ||
      s.ExecMainPID !== s.MainPID
    )
      throw new Error('No definitive bound launch');
    const events = fs.readFileSync(join('/sys/fs/cgroup', expected, 'cgroup.events'), 'utf8');
    const again = this.status();
    if (!/^populated 1$/m.test(events) || boot !== this.boot() || fields.some((k) => again[k] !== s[k]))
      throw new Error('Unstable launch witness');
    const bind = { admission: a, boot, invocation: s.InvocationID, cgroup: expected, pid: s.MainPID };
    persist(this.dir, 'launch.json', bind);
    const saved = this.launch(a);
    if (Object.keys(bind).some((k) => k !== 'admission' && bind[k] !== saved[k]))
      throw new Error('Witness launch already bound to another invocation');
    return saved;
  }

  boot() {
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (!uuid.test(boot)) throw new Error('Unknown Linux boot');
    return boot;
  }

  launch(a) {
    const bind = read(join(this.dir, 'launch.json'), this.uid, 0o600);
    if (
      !exact(bind, ['admission', 'boot', 'invocation', 'cgroup', 'pid']) ||
      !equalAdmission(checkedAdmission(bind.admission), a) ||
      bind.cgroup !== '/system.slice/' + this.unit ||
      !hex32.test(bind.invocation) ||
      !/^[1-9][0-9]*$/.test(bind.pid)
    )
      throw new Error('No matching durable launch witness');
    return bind;
  }

  sameInvocation(bind, s, allowRemoved = false) {
    return (
      this.boot() === bind.boot &&
      s.InvocationID === bind.invocation &&
      (s.ControlGroup === bind.cgroup || (allowRemoved && s.ControlGroup === '')) &&
      s.ExecMainPID === bind.pid
    );
  }

  terminal() {
    const a = checkedAdmission(read(join(this.root, 'input/lifecycle.json'), this.controllerUid, 0o640));
    const bind = this.launch(a);
    const s = this.status();
    if (!this.sameInvocation(bind, s, true)) return { phase: 'held-invocation' };
    const reaped =
      (s.ActiveState === 'active' && s.SubState === 'exited') ||
      (s.ActiveState === 'failed' && s.SubState === 'failed');
    if (!reaped || s.MainPID !== '0' || s.ExecMainCode !== '1' || !/^\d+$/.test(s.ExecMainStatus))
      return { phase: 'held-no-definitive-exit' };
    if (read(join(this.root, 'input/lifecycle.cancel'), this.controllerUid, 0o640))
      return { phase: 'held-cancelled-unconfirmed' };
    const cgroup = join('/sys/fs/cgroup', bind.cgroup);
    let events;
    try {
      events = fs.readFileSync(join(cgroup, 'cgroup.events'), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Linux removes the exact, previously observed cgroup only when empty.
      // An unknown parent/mount or a surviving directory is not absence proof.
      if (
        fs.statfsSync('/sys/fs/cgroup').type !== 0x63677270 ||
        !fs.lstatSync('/sys/fs/cgroup/system.slice').isDirectory() ||
        fs.lstatSync(cgroup, { throwIfNoEntry: false })
      )
        return { phase: 'held-cgroup-unobserved' };
      events = 'populated 0';
    }
    if (!/^populated 0$/m.test(events)) return { phase: 'held-not-empty' };
    const after = this.status();
    if (!this.sameInvocation(bind, after, true) || fields.some((k) => after[k] !== s[k]))
      return { phase: 'held-invocation' };
    if (read(join(this.root, 'input/lifecycle.cancel'), this.controllerUid, 0o640))
      return { phase: 'held-cancelled-unconfirmed' };
    const effect = read(join(this.root, 'operator/effect.json'), 0, 0o644);
    const passed = s.Result === 'success' && s.ExecMainStatus === '0';
    if (!passed && !(s.Result === 'exit-code' && Number(s.ExecMainStatus) > 0))
      return { phase: 'held-no-definitive-exit' };
    if (
      passed &&
      (!exact(effect, ['admission', 'invocation', 'verdict']) ||
        !equalAdmission(checkedAdmission(effect.admission), a) ||
        effect.invocation !== bind.invocation ||
        effect.verdict !== 'verified-synthetic-effect')
    )
      return { phase: 'held-no-trusted-effect' };
    const out = {
      admission: a,
      invocation: bind.invocation,
      boot: bind.boot,
      cgroup: bind.cgroup,
      phase: passed ? 'verified-synthetic-effect' : 'definitive-process-failure',
      exit: Number(s.ExecMainStatus),
    };
    persist(this.dir, 'terminal.json', out);
    if (JSON.stringify(this.readback()) !== JSON.stringify(out))
      throw new Error('Witness already finalized with different evidence');
    return out;
  }

  readback() {
    return read(join(this.dir, 'terminal.json'), this.uid, 0o600);
  }
}
