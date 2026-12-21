// Проверяющий признаёт только отдельную службу с фиксированным отказом до прикладных эффектов.
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export const fixedFailure = 73;
const unitDir = '/run/systemd/system';
const cgroupDir = '/sys/fs/cgroup';
const bootPath = '/proc/sys/kernel/random/boot_id';
export const unitFor = (admissionId) => `ocw-one-card-fail-${admissionId}.service`;
export const cgroupFor = (admissionId) => '/system.slice/' + unitFor(admissionId);
const systemFields = [
  'Id',
  'Names',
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
  'FragmentPath',
  'DropInPaths',
  'NeedDaemonReload',
];

export function fixedFailureUnit(runnerUid, runnerGid) {
  if (![runnerUid, runnerGid].every((v) => Number.isSafeInteger(v) && v > 0))
    throw new Error('Invalid fixed failure identity');
  return `[Unit]
Description=OCW isolated one-card failure before effects

[Service]
Type=exec
User=${runnerUid}
Group=${runnerGid}
ExecStart=/bin/sh -c '/usr/bin/sleep 15; exit ${fixedFailure}'
Restart=no
StandardInput=null
StandardOutput=null
StandardError=null
NoNewPrivileges=yes
CapabilityBoundingSet=
PrivateDevices=yes
PrivateNetwork=yes
ProtectSystem=strict
ProtectHome=yes
InaccessiblePaths=/run /tmp /var
SystemCallFilter=~@network-io
ProtectKernelTunables=yes
ProtectControlGroups=yes
UnsetEnvironment=LD_PRELOAD LD_LIBRARY_PATH ENV BASH_ENV
`;
}

function properties(name) {
  const values = execFileSync(
    '/usr/bin/systemctl',
    ['--system', 'show', '--no-pager', ...systemFields.flatMap((f) => ['--property', f]), name],
    {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      timeout: 3000,
      maxBuffer: 8192,
    },
  )
    .trimEnd()
    .split('\n')
    .map((field) => {
      const at = field.indexOf('=');
      return [field.slice(0, at), field.slice(at + 1)];
    });
  const result = Object.fromEntries(values);
  if (values.length !== systemFields.length || !systemFields.every((f) => Object.hasOwn(result, f)))
    throw new Error('Systemd did not return every witness property');
  return result;
}

function readBoundedRootUnit(path) {
  const dir = fs.lstatSync(unitDir);
  if (!dir.isDirectory() || dir.uid !== 0 || dir.mode & 0o022) throw new Error('Unprotected systemd directory');
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.uid !== 0 || (s.mode & 0o7777) !== 0o644 || s.nlink !== 1 || s.size > 4096)
      throw new Error('Unprotected systemd unit');
    const buf = Buffer.alloc(4097);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n !== s.size) throw new Error('Unstable systemd unit');
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectFixedFailure(admission, runnerUid, runnerGid, previous) {
  const name = unitFor(admission.id);
  const cgroup = cgroupFor(admission.id);
  const fragment = join(unitDir, name);
  try {
    if (readBoundedRootUnit(fragment) !== fixedFailureUnit(runnerUid, runnerGid)) return null;
    const state = properties(name);
    if (
      state.Id !== name ||
      state.Names !== name ||
      state.LoadState !== 'loaded' ||
      state.FragmentPath !== fragment ||
      state.DropInPaths !== '' ||
      state.NeedDaemonReload !== 'no' ||
      !/^[0-9a-f]{32}$/.test(state.InvocationID)
    )
      return null;
    const boot = fs.readFileSync(bootPath, 'utf8').trim();
    if (!previous) {
      const pid = state.MainPID;
      if (
        state.ActiveState !== 'active' ||
        state.SubState !== 'running' ||
        state.ExecMainPID !== pid ||
        !/^[1-9]\d{0,14}$/.test(pid) ||
        state.ControlGroup !== cgroup ||
        fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim() !== '0::' + cgroup
      )
        return null;
      const after = properties(name);
      if (after.InvocationID !== state.InvocationID || after.MainPID !== pid || after.NeedDaemonReload !== 'no')
        return null;
      return { admission, boot, cgroup, invocation: state.InvocationID, pid };
    }
    if (
      previous.boot !== boot ||
      previous.cgroup !== cgroup ||
      previous.invocation !== state.InvocationID ||
      previous.pid !== state.ExecMainPID ||
      state.MainPID !== '0' ||
      state.ActiveState !== 'failed' ||
      state.SubState !== 'failed' ||
      state.Result !== 'exit-code' ||
      state.ExecMainCode !== '1' ||
      state.ExecMainStatus !== String(fixedFailure) ||
      !['', cgroup].includes(state.ControlGroup)
    )
      return null;
    try {
      if (
        !fs
          .readFileSync(cgroupDir + cgroup + '/cgroup.events', 'utf8')
          .split('\n')
          .includes('populated 0')
      )
        return null;
    } catch (e) {
      if (e.code !== 'ENOENT') return null;
    }
    const after = properties(name);
    if (
      after.InvocationID !== state.InvocationID ||
      after.ActiveState !== 'failed' ||
      after.MainPID !== '0' ||
      after.NeedDaemonReload !== 'no'
    )
      return null;
    return {
      admission,
      phase: 'definitive-process-failure',
      boot,
      cgroup,
      invocation: state.InvocationID,
      exit: fixedFailure,
    };
  } catch {
    return null;
  }
}
