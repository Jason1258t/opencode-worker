#!/usr/bin/env node
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openReconciliationController } from './reconciliation-controller.mjs';
import { createTerminalReconciliation, openTerminalReconciliationOutbox } from './terminal-reconciliation.mjs';
import { fixedFailureUnit, inspectFixedFailure } from './one-card-failure-authority.mjs';

const root = '/run/ocw-one-card';
const key = 'x-tfc-reconciliation-authorization';
const checkerId = 'fixed-no-effect-systemd';
const hex32 = /^[a-f0-9]{32}$/;
const hex64 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const slug = /^[a-z][a-z0-9-]{0,47}$/;
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const exact = (v, keys) =>
  v && typeof v === 'object' && Object.keys(v).sort().join(',') === keys.split(',').sort().join(',');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function directory(path, uid, mode) {
  const d = fs.lstatSync(path);
  if (!d.isDirectory() || d.uid !== uid || (d.mode & 0o7777) !== mode) throw new Error('Rejected custody directory');
}

function read(path, uid, mode, parse = true) {
  let fd;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o7777) !== mode || st.nlink !== 1 || st.size > 4096)
      throw new Error('Rejected custody file');
    const buf = Buffer.alloc(4097);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n !== st.size) throw new Error('Unstable custody file');
    const text = buf.toString('utf8', 0, n);
    return parse ? JSON.parse(text) : text.trim();
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function persist(path, value, mode) {
  const dir = dirname(path);
  const stage = join(dir, '.stage-' + randomUUID());
  let staged = true;
  try {
    const fd = fs.openSync(stage, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(stage, path);
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
    fs.unlinkSync(stage);
    staged = false;
    const d = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(d);
    } finally {
      fs.closeSync(d);
    }
    return true;
  } finally {
    try {
      if (staged) fs.unlinkSync(stage);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
}

function enroll(name, mode) {
  if (process.platform !== 'linux' || !hex32.test(name)) throw new Error('The one-card scope is unavailable');
  directory('/run', 0, 0o755);
  directory(root, 0, 0o755);
  const path = join(root, name);
  directory(path, 0, 0o755);
  const c = read(join(path, 'scope.json'), 0, 0o444);
  const a = c?.admission;
  const now = Date.now();
  if (
    !exact(
      c,
      'admission,baseRev,claimIdentity,controllerUid,executorId,expiresAt,pack,profileId,queueId,runnerGid,runnerUid,verifierUid',
    ) ||
    !exact(a, 'attempt,devId,expiresAt,generation,id,project,version') ||
    a.id !== name ||
    a.version !== 1 ||
    ![
      a.attempt,
      a.devId,
      a.expiresAt,
      a.generation,
      c.baseRev,
      c.expiresAt,
      c.controllerUid,
      c.verifierUid,
      c.runnerUid,
      c.runnerGid,
    ].every(positive) ||
    new Set([c.controllerUid, c.verifierUid, c.runnerUid]).size !== 3 ||
    c.expiresAt <= now ||
    c.expiresAt > now + 30 * 60_000 ||
    a.expiresAt > c.expiresAt ||
    !['main', 'freellmapi'].includes(c.executorId) ||
    !slug.test(c.profileId) ||
    !slug.test(a.project) ||
    !uuid.test(c.queueId) ||
    !uuid.test(c.claimIdentity) ||
    process.getuid() !== c[mode === 'verifier' ? 'verifierUid' : 'controllerUid']
  )
    throw new Error('Rejected one-card enrollment');
  const url = new URL(c.pack);
  if (
    url.origin !== c.pack ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port))
  )
    throw new Error('Rejected Pack origin');
  const store = join(path, mode);
  directory(store, process.getuid(), 0o700);
  directory(join(path, 'handoff'), c.controllerUid, 0o755);
  directory(join(path, 'witness'), c.verifierUid, 0o755);
  const token = read(join(store, 'token'), process.getuid(), 0o400, false);
  if (!/^tfcr_[A-Za-z0-9_-]{43}$/.test(token ?? '')) throw new Error('Scoped Pack credential unavailable');
  return { c, a, path, store, send: packSender(url, token) };
}

function packSender(origin, token) {
  return async (method, endpoint, payload) => {
    const u = new URL('/dev/' + endpoint, origin);
    if (u.origin !== origin.origin || !u.pathname.startsWith('/dev/')) throw new Error('Invalid scoped request');
    const r = await fetch(u, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      headers: { [key]: 'Bearer ' + token, ...(payload && { 'content-type': 'application/json' }) },
      ...(payload && { body: JSON.stringify(payload) }),
    });
    let text = '';
    if (r.body) {
      const decode = new TextDecoder('utf-8', { fatal: true });
      let size = 0;
      for await (const chunk of r.body) {
        size += chunk.length;
        if (size > 16 * 1024) throw new Error('Oversized Pack response');
        text += decode.decode(chunk, { stream: true });
      }
      text += decode.decode();
    }
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
}

function intentMatches(x, c) {
  const a = c.admission;
  return (
    exact(x, 'attempt,baseRev,claimIdentity,completionId,devId,fence,generation,queueId') &&
    x.attempt === a.attempt &&
    x.baseRev === c.baseRev + 1 &&
    x.claimIdentity === c.claimIdentity &&
    uuid.test(x.completionId) &&
    x.devId === a.devId &&
    hex64.test(x.fence) &&
    x.generation === a.generation &&
    x.queueId === c.queueId
  );
}

async function verify({ c, a, path, send }) {
  const mail = join(path, 'witness');
  const launch = read(join(mail, 'launch.json'), c.verifierUid, 0o444);
  const current = inspectFixedFailure(a, c.runnerUid, c.runnerGid, launch);
  if (!current) return { state: 'held-unverified-fixed-unit' };
  if (!launch) {
    if (a.expiresAt <= Date.now()) return { state: 'held-expired-launch' };
    persist(join(mail, 'launch.json'), current, 0o444);
    return { state: 'witnessed-launch' };
  }
  const record = { witness: current, recordedAt: Date.now() };
  const failed = join(mail, 'no-effect.json');
  if (!read(failed, c.verifierUid, 0o444)) persist(failed, record, 0o444);
  const expected = read(join(path, 'handoff', 'terminal-intent.json'), c.controllerUid, 0o444);
  if (!intentMatches(expected, c)) return { state: 'held-no-exact-intent' };
  const ack = join(mail, 'proof-ack.json');
  if (equal(read(ack, c.verifierUid, 0o444), expected)) return { state: 'proof-acknowledged' };
  const r = await send('POST', `tasks/${a.devId}/reconciliation-release-proof`, {
    ...expected,
    kind: 'definitive-failure-confirmed-no-effect',
  });
  if (![200, 201].includes(r.status) || r.body?.recorded !== true) return { state: 'held-proof-not-accepted' };
  persist(ack, expected, 0o444);
  return { state: 'proof-acknowledged' };
}

async function control({ c, a, path, store, send }) {
  const mail = join(path, 'witness');
  const handoff = join(path, 'handoff', 'terminal-intent.json');
  const tracker = createTerminalReconciliation({ enabled: true, orderedControl: true, send });
  const evidence = () => read(join(mail, 'no-effect.json'), c.verifierUid, 0o444);
  const outbox = openTerminalReconciliationOutbox(join(store, 'outbox.db'));
  const scope = {
    admissionId: a.id,
    project: a.project,
    devId: a.devId,
    generation: a.generation,
    attempt: a.attempt,
    executorId: c.executorId,
    profileId: c.profileId,
    queueId: c.queueId,
    checkerId,
  };
  const controller = openReconciliationController({
    enabled: true,
    orderedControl: true,
    scope,
    tracker,
    outbox,
    filename: join(store, 'controller.db'),
    readWitness: () => evidence()?.witness,
    readEffectReceipt: async (binding) => {
      const record = evidence();
      if (!record) return null;
      const { boot, invocation, cgroup, admission, phase, exit } = record.witness;
      if (
        !equal(admission, a) ||
        boot !== binding.boot ||
        invocation !== binding.invocation ||
        cgroup !== binding.cgroup ||
        phase !== 'definitive-process-failure' ||
        exit !== 73
      )
        return null;
      const fence = await tracker.readFence({
        schema: 1,
        state: 'current',
        holder: 'ocworker',
        project: a.project,
        devId: a.devId,
        queueId: c.queueId,
        generation: a.generation,
        attempt: a.attempt,
        claimIdentity: c.claimIdentity,
        committedRev: c.baseRev + 1,
      });
      if (!fence) return null;
      return {
        binding,
        schema: 1,
        checkerId,
        recordedAt: record.recordedAt,
        fence,
        kind: 'releasable',
        checks: 'not-run',
        delivery: 'confirmed-no-effect',
        reportId: null,
      };
    },
    prepareDelivery: (intent) => {
      if (!intentMatches(intent, c)) return false;
      persist(handoff, intent, 0o444);
      return (
        equal(read(handoff, c.controllerUid, 0o444), intent) &&
        equal(read(join(mail, 'proof-ack.json'), c.verifierUid, 0o444), intent)
      );
    },
  });
  try {
    if (controller.status().state === 'unbound') {
      const launch = read(join(mail, 'launch.json'), c.verifierUid, 0o444);
      if (!launch || a.expiresAt <= Date.now() || !equal(launch.admission, a))
        return { state: 'held-no-current-launch' };
      const branch = 'ocw-one-card-' + a.id;
      const expected = {
        ...a,
        queueId: c.queueId,
        claimIdentity: c.claimIdentity,
        baseRev: c.baseRev,
        executorId: c.executorId,
        profileId: c.profileId,
        holder: 'ocworker',
        branch,
      };
      let receipt = await tracker.readStart(expected);
      if (
        !receipt &&
        !evidence() &&
        equal(inspectFixedFailure(a, c.runnerUid, c.runnerGid, null), launch) &&
        persist(join(store, 'start-reserved.json'), expected, 0o600)
      )
        receipt = (await tracker.startExact(expected, branch)).receipt;
      if (!receipt) return { state: 'held-start-unconfirmed' };
      controller.recordAdmission({
        launch,
        startReceipt: receipt,
        queuedRev: c.baseRev,
        executorId: c.executorId,
        profileId: c.profileId,
      });
    }
    return await controller.tick();
  } finally {
    controller.close();
    outbox.close();
  }
}

export async function oneCard(args) {
  const [mode, name] = args;
  if (args.length !== 2 || !['controller', 'verifier'].includes(mode))
    throw new Error('Expected exactly one installed scope and actor role');
  process.umask(0o077);
  const argsForActor = enroll(name, mode);
  return mode === 'controller' ? control(argsForActor) : verify(argsForActor);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 3 && args[0] === 'describe-fixed-unit' && args.slice(1).every((v) => /^\d{1,10}$/.test(v)))
      process.stdout.write(fixedFailureUnit(Number(args[1]), Number(args[2])));
    else console.log(JSON.stringify(await oneCard(args)));
  } catch {
    // Никогда не выводим токены, ответ Pack или пути из внешних данных.
    console.error('Однокарточная сверка удержана: нет подтверждённой привязки.');
    process.exitCode = 1;
  }
}
