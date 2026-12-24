// Только изолированная GitHub-hosted машина; никаких моделей, Pack HTTP или рабочих задач.
import { copyRuntimeDomains } from './native-runtime-copy.mjs';
import * as fs from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'node:crypto';
import {
  brokerSigningBytes,
  dispatchScopeHash,
  supervisedBrokerProperties,
  supervisedServiceHooks,
  supervisedUnitBusPath,
  parseEmptyServiceHooks,
} from '../supervised-broker.mjs';
if (
  process.platform !== 'linux' ||
  process.getuid() !== 0 ||
  process.env.GITHUB_ACTIONS !== 'true' ||
  process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
  fs.readFileSync('/proc/1/comm', 'utf8').trim() !== 'systemd'
)
  throw Error('Только disposable GH systemd root');
const base = '/var/lib/ocw-supervised';
if (fs.existsSync(base)) throw Error('Чужой supervisor namespace');
const tag = 'ocb' + randomBytes(4).toString('hex');
const users = ['c', 'r', 'w', 'x', 'n'].map((s) => tag + s);
const group = tag + 'g';
const witnessGroup = tag + 'wg';
const createdUsers = [],
  createdGroups = [];
let namespaceCreated = false,
  sourceCreated = false;
const ids = Array.from({ length: 9 }, () => randomBytes(16).toString('hex'));
const source = '/opt/ocw-broker-source-' + tag;
const evidence = resolve('native-broker-evidence');
fs.mkdirSync(evidence, { recursive: true });
const run = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }).trim();
const records = [];
const services = [];
const capture = (name, value) => {
  fs.writeFileSync(join(evidence, name + '.json'), JSON.stringify(value, null, 2));
  return value;
};
const as = (user, args, timeout = 20000) =>
  spawnSync('/usr/sbin/runuser', ['-u', user, '--', process.execPath, ...args], { encoding: 'utf8', timeout });
const call = (id, op, mode, timeout = 20000) =>
  as(users[0], [source + '/supervised-broker-cli.mjs', op, id, ...(mode ? [mode] : [])], timeout);
const ok = (name, result) => {
  capture(name, result);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
async function stopService(service) {
  if (service.exitCode !== null || service.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Broker shutdown deadline')), 20000);
    service.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    service.kill('SIGTERM');
  });
}
try {
  run('/usr/sbin/groupadd', [group]);
  createdGroups.push(group);
  run('/usr/sbin/groupadd', [witnessGroup]);
  createdGroups.push(witnessGroup);
  for (const user of users) {
    run('/usr/sbin/useradd', ['--no-create-home', '--shell', '/usr/sbin/nologin', user]);
    createdUsers.push(user);
  }
  run('/usr/sbin/usermod', ['-a', '-G', group, users[0]]);
  for (const user of [users[0], users[2]]) run('/usr/sbin/usermod', ['-a', '-G', witnessGroup, user]);
  const uids = users.map((u) => Number(run('/usr/bin/id', ['-u', u])));
  const controllerGid = Number(run('/usr/bin/id', ['-g', users[0]]));
  const gid = Number(run('/usr/bin/getent', ['group', group]).split(':')[2]);
  const witnessGid = Number(run('/usr/bin/getent', ['group', witnessGroup]).split(':')[2]);
  const rogue = async () => {
    const child = spawn('/usr/sbin/runuser', ['-u', users[1], '--', '/usr/bin/sleep', '30'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    services.push(child);
    await new Promise((r) => setTimeout(r, 150));
    const found = fs
      .readdirSync('/proc')
      .filter((p) => /^[1-9][0-9]*$/.test(p))
      .some((p) => {
        try {
          return new RegExp('^Uid:\\s+' + uids[1] + '\\s', 'm').test(fs.readFileSync('/proc/' + p + '/status', 'utf8'));
        } catch {
          return false;
        }
      });
    assert.equal(found, true);
    return child;
  };

  fs.mkdirSync(base, { mode: 0o755 });
  namespaceCreated = true;
  fs.mkdirSync(source, { mode: 0o755 });
  sourceCreated = true;
  for (const file of [
    'supervised-broker.mjs',
    'supervised-broker-cli.mjs',
    'supervised-reservation-observer.mjs',
    'supervised-dispatch-permit.mjs',
    'supervised-authority-transport.mjs',
    'supervised-process-witness.mjs',
    'supervised-task-authority-config.mjs',
    'supervised-witness-cli.mjs',
    'supervised-evidence.mjs',
    'supervised-live-witness.mjs',
    'protected-socket-publication.mjs',
  ])
    fs.copyFileSync(resolve(file), join(source, file));
  copyRuntimeDomains(source);
  // Только disposable fixture: отдельные root-controlled barriers исключают гонку test timing.
  fs.writeFileSync(
    source + '/natural-main.mjs',
    `import fs from 'node:fs';import {spawn} from 'node:child_process';
const child=process.argv.includes('--child');
if(!child)spawn(process.execPath,[process.argv[1],'--child'],{stdio:'ignore'});
const release=${JSON.stringify(source)}+(child?'/natural-child-release':'/natural-main-release');
const deadline=setTimeout(()=>process.exit(80),20000);
const poll=setInterval(()=>{if(fs.existsSync(release)){clearTimeout(deadline);clearInterval(poll);process.exit(0);}},20);
`,
    { mode: 0o644, flag: 'wx' },
  );
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  for (const id of ids) {
    const root = join(base, id);
    fs.mkdirSync(root, { mode: 0o755 });
    fs.mkdirSync(root + '/observer', { mode: 0o750 });
    fs.chownSync(root + '/observer', 0, witnessGid);
    fs.mkdirSync(root + '/supervisor', { mode: 0o750 });
    fs.chownSync(root + '/supervisor', 0, gid);
    fs.mkdirSync(root + '/witness', { mode: 0o750 });
    fs.chownSync(root + '/witness', uids[2], witnessGid);
    fs.mkdirSync(root + '/controller', { mode: 0o700 });
    fs.chownSync(root + '/controller', uids[0], controllerGid);
    fs.writeFileSync(root + '/controller/supervisor-key.pem', privateKey.export({ format: 'pem', type: 'pkcs8' }), {
      mode: 0o600,
    });
    fs.chownSync(root + '/controller/supervisor-key.pem', uids[0], controllerGid);
    const runnerUid = id === ids[6] ? uids[4] : [ids[2], ids[3], ids[7]].includes(id) ? uids[3] : uids[1];
    const unit = 'ocw-supervised-' + id + '.service';
    const path = '/run/systemd/system/' + unit;
    const text = `[Service]\nType=${id === ids[5] ? 'simple' : 'exec'}\nRemainAfterExit=${id === ids[4] ? 'no' : 'yes'}\nUser=${runnerUid}\nDynamicUser=no\nRestart=no\nExecStart=${id === ids[1] ? '/usr/bin/false' : id === ids[6] ? process.execPath + ' ' + source + '/natural-main.mjs' : '/usr/bin/sleep 30'}\nNoNewPrivileges=yes\nPrivateNetwork=yes\nKillMode=control-group\nRuntimeMaxSec=40\n`;
    fs.writeFileSync(path, text, { mode: 0o644 });
    run('/usr/bin/systemctl', ['daemon-reload']);
    const effective = run('/usr/bin/systemctl', ['show', '--value', '--property=ExecStart', unit]);
    const commandFingerprint = effective.slice(0, effective.indexOf(' ; start_time='));
    const e = {
      admission: {
        id,
        project: 'native-broker',
        devId: 1,
        generation: 1,
        attempt: 1,
        version: 1,
        expiresAt: Date.now() + 120000,
      },
      ref: 'tfc:native/native-broker:1',
      devId: 1,
      request: {
        queueId: randomUUID(),
        generation: 1,
        attempt: 1,
        project: 'native-broker',
        expectedRev: 1,
        claimIdentity: randomUUID(),
        executorId: 'main',
        profileId: 'native-broker',
        branch: 'fixture/native',
        invocation: randomUUID(),
      },
      controllerUid: uids[0],
      runnerUid,
      witnessUid: uids[2],
      witnessReadGid: witnessGid,
      supervisorControlGid: gid,
      unitSha256: createHash('sha256').update(text).digest('hex'),
      unitCommandSha256: createHash('sha256').update(commandFingerprint).digest('hex'),
      supervisorControlPublicKey: publicKey.export({ format: 'pem', type: 'spki' }),
    };
    if (id === ids[3]) e.request = structuredClone(records[0].e.request);
    fs.writeFileSync(root + '/dispatch-enrollment.json', JSON.stringify(e), { mode: 0o444 });
    records.push({ root, unit, path, e });
  }
  run('/usr/bin/systemctl', ['daemon-reload']);
  const startServer = async (id) => {
    const service = spawn(process.execPath, [source + '/supervised-broker-cli.mjs', 'serve', id], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '';
    service.stdout.on('data', (d) => (stdout += d));
    service.stderr.on('data', (d) => (stderr += d));
    services.push(service);
    for (let n = 0; n < 100 && !fs.existsSync(join(base, id, 'supervisor/broker.sock')); n++)
      await new Promise((r) => setTimeout(r, 25));
    assert.equal(fs.existsSync(join(base, id, 'supervisor/broker.sock')), true, stderr);
    return service;
  };
  const first = await startServer(ids[0]);
  let currentFirst = first;
  let currentSecond = await startServer(ids[1]);
  const r = records[0];
  const observer = spawn(process.execPath, [source + '/supervised-reservation-observer.mjs', 'serve', ids[0]], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  services.push(observer);
  for (let n = 0; n < 40 && !fs.existsSync(r.root + '/observer/reservation.sock'); n++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const observe = (user = users[2]) => as(user, [source + '/supervised-reservation-observer.mjs', 'read', ids[0]]);
  const observeRelease = (id = ids[0], user = users[2]) =>
    as(user, [source + '/supervised-reservation-observer.mjs', 'read-release', id]);
  assert.notEqual(capture('observer-before-reserve', observe()).status, 0);
  assert.notEqual(capture('release-observer-before-reserve', observeRelease()).status, 0);

  assert.notEqual(call(ids[0], 'reserve').status, 0); // Исходный режим hold.
  ok('mode-normal', call(ids[0], 'mode', 'normal'));
  const nonceCount = () => {
    const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
    try {
      return db.prepare('SELECT count(*) AS n FROM broker_nonce').get().n;
    } finally {
      db.close();
    }
  };
  fs.writeFileSync(
    source + '/raw.mjs',
    `import net from 'node:net';const value=JSON.parse(process.argv[2]);const socket=net.createConnection(${JSON.stringify(records[0].root + '/supervisor/broker.sock')});let data='';socket.setTimeout(3000,()=>process.exit(2));socket.on('error',()=>process.exit(3));socket.on('connect',()=>socket.write(JSON.stringify(value)+'\\n'));socket.on('data',d=>data+=d);socket.on('end',()=>console.log(data));`,
    { mode: 0o644 },
  );

  const rawEnvelope = {
    protocol: 'ocw-supervisor/v1',
    id: ids[0],
    scopeHash: dispatchScopeHash(r.e),
    boot: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    nonce: randomUUID(),
    op: 'inspect',
    mode: null,
    expiresAt: Date.now() + 15000,
  };
  rawEnvelope.signature = sign(null, brokerSigningBytes(ids[0], rawEnvelope), privateKey).toString('base64');
  const rawCall = (value) => as(users[0], [source + '/raw.mjs', JSON.stringify(value)]);
  const busEvidence = spawnSync(
    '/usr/bin/busctl',
    [
      '--system',
      '--no-pager',
      '--timeout=5s',
      'get-property',
      'org.freedesktop.systemd1',
      supervisedUnitBusPath(r.unit),
      'org.freedesktop.systemd1.Service',
      ...supervisedServiceHooks,
    ],
    { encoding: 'utf8', timeout: 5000 },
  );
  capture('typed-empty-hooks', busEvidence);
  assert.equal(busEvidence.status, 0, busEvidence.stderr);
  assert.deepEqual(
    parseEmptyServiceHooks(busEvidence.stdout),
    Object.fromEntries(supervisedServiceHooks.map((name) => [name, ''])),
  );
  const beforeRawNonce = nonceCount();
  const validRaw = ok('raw-valid', rawCall(rawEnvelope));
  const afterRawNonce = nonceCount();
  const defaultShow = run('/usr/bin/systemctl', [
    'show',
    '--no-pager',
    '--property=' + supervisedBrokerProperties.join(','),
    r.unit,
  ]);
  const allShow = run('/usr/bin/systemctl', [
    'show',
    '--all',
    '--no-pager',
    '--property=' + supervisedBrokerProperties.join(','),
    r.unit,
  ]);
  const parsed = Object.fromEntries(
    allShow.split('\n').map((line) => {
      const i = line.indexOf('=');
      return [line.slice(0, i), line.slice(i + 1)];
    }),
  );
  const prefix = parsed.ExecStart?.slice(0, parsed.ExecStart.indexOf(' ; start_time='));
  capture('raw-valid-diagnostics', {
    beforeRawNonce,
    afterRawNonce,
    profile: r.e,
    defaultShow,
    allShow,
    parsed,
    missingDefault: supervisedBrokerProperties.filter(
      (key) => !defaultShow.split('\n').some((line) => line.startsWith(key + '=')),
    ),
    missingAll: supervisedBrokerProperties.filter((key) => !(key in parsed)),
    staticPrefix: prefix,
    staticHash: prefix && createHash('sha256').update(prefix).digest('hex'),
    expectedHash: r.e.unitCommandSha256,
    labels: {
      uid: parsed.User === String(r.e.runnerUid),
      dynamic: parsed.DynamicUser === 'no',
      restart: parsed.Restart === 'no',
      reload: parsed.NeedDaemonReload === 'no',
      transient: parsed.Transient === 'no',
      noNewPrivileges: parsed.NoNewPrivileges === 'yes',
      killMode: parsed.KillMode === 'control-group',
      delegate: parsed.Delegate === 'no',
      hooksEmpty: ['ExecStartPre', 'ExecStartPost', 'ExecCondition', 'ExecStop', 'ExecStopPost'].every(
        (key) => parsed[key] === '',
      ),
    },
  });
  assert.equal(
    validRaw.result?.state,
    'not-dispatched',
    'См. raw-valid-diagnostics: authentication nonce и exact manager properties',
  );
  const beforeWrong = nonceCount();
  const wrongKey = generateKeyPairSync('ed25519').privateKey;
  const invalidSigned = { ...rawEnvelope, nonce: randomUUID() };
  invalidSigned.signature = sign(null, brokerSigningBytes(ids[0], invalidSigned), wrongKey).toString('base64');
  for (const [name, value] of [
    ['wrong-key', invalidSigned],
    ['mutated-op', { ...rawEnvelope, op: 'reserve' }],
    ['replayed-nonce', rawEnvelope],
  ]) {
    const result = ok('raw-' + name, rawCall(value));
    assert.equal(result.error, 'held');
  }
  for (const [name, patch] of [
    ['scope', { scopeHash: 'd'.repeat(64) }],
    ['boot', { boot: randomUUID() }],
  ]) {
    const changed = { ...rawEnvelope, ...patch, nonce: randomUUID() };
    changed.signature = sign(null, brokerSigningBytes(ids[0], changed), privateKey).toString('base64');
    assert.equal(ok('raw-wrong-' + name, rawCall(changed)).error, 'held');
  }
  assert.equal(nonceCount(), beforeWrong);
  const originalUnit = fs.readFileSync(r.path);
  fs.appendFileSync(r.path, '\n# changed root pin\n');
  assert.notEqual(call(ids[0], 'reserve').status, 0);
  fs.writeFileSync(r.path, originalUnit);
  // Свежие scope с согласованными disk/loaded pins: отказ именно несовместимого lifecycle profile.
  for (const [index, label] of [
    [4, 'no-remain-after-exit'],
    [5, 'wrong-unit-type'],
  ]) {
    await startServer(ids[index]);
    ok(label + '-mode-normal', call(ids[index], 'mode', 'normal'));
    assert.notEqual(capture(label + '-denied', call(ids[index], 'reserve')).status, 0);
    const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[index]), undefined);
      assert.equal(
        db.prepare('SELECT scopeHash FROM broker_profile WHERE id=?').get(ids[index]).scopeHash,
        dispatchScopeHash(records[index].e),
      );
    } finally {
      db.close();
    }
  }
  const changedText = originalUnit.toString().replace('/usr/bin/sleep 30', '/usr/bin/sleep 31');
  fs.writeFileSync(r.path, changedText);
  const changedProfile = {
    ...r.e,
    unitSha256: createHash('sha256').update(changedText).digest('hex'),
    unitCommandSha256: createHash('sha256')
      .update('{ path=/usr/bin/sleep ; argv[]=/usr/bin/sleep 31 ; ignore_errors=no')
      .digest('hex'),
  };
  fs.writeFileSync(r.root + '/dispatch-enrollment.json', JSON.stringify(changedProfile));
  const staleLoaded = {
    protocol: 'ocw-supervisor/v1',
    id: ids[0],
    scopeHash: dispatchScopeHash(r.e),
    boot: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    nonce: randomUUID(),
    op: 'reserve',
    mode: null,
    expiresAt: Date.now() + 15000,
  };
  staleLoaded.scopeHash = dispatchScopeHash(changedProfile);
  staleLoaded.signature = sign(null, brokerSigningBytes(ids[0], staleLoaded), privateKey).toString('base64');
  const staleReply = spawnSync(process.execPath, [source + '/supervised-broker.mjs', 'handle', ids[0]], {
    input: JSON.stringify(staleLoaded),
    encoding: 'utf8',
    timeout: 20000,
  });
  capture('stale-loaded-command-denied', staleReply);
  assert.notEqual(staleReply.status, 0);
  const unchangedDb = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    assert.equal(unchangedDb.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[0]), undefined);
  } finally {
    unchangedDb.close();
  }
  fs.writeFileSync(r.path, originalUnit);
  fs.writeFileSync(r.root + '/dispatch-enrollment.json', JSON.stringify(r.e));
  run('/usr/bin/systemctl', ['daemon-reload']);

  const beforeReserveRogue = await rogue();
  assert.notEqual(capture('rogue-reserve-denied', call(ids[0], 'reserve')).status, 0);
  await stopService(beforeReserveRogue);
  await startServer(ids[8]);
  ok('prestart-mode', call(ids[8], 'mode', 'normal'));
  assert.equal(ok('prestart-stage', call(ids[8], 'stage')).state, 'staged');
  assert.equal(ok('prestart-withdraw', call(ids[8], 'withdraw')).state, 'withdrawn');
  assert.equal(ok('prestart-withdraw-repeat', call(ids[8], 'withdraw')).state, 'withdrawn');
  assert.equal(ok('prestart-no-regrant', call(ids[8], 'reserve')).state, 'withdrawn');
  assert.equal(ok('before-ack', call(ids[0], 'stage')).state, 'staged');
  assert.notEqual(capture('before-ack-no-attest', observe()).status, 0);
  assert.equal(ok('reserve', call(ids[0], 'reserve')).state, 'reserved');
  assert.notEqual(capture('after-ack-no-withdraw', call(ids[0], 'withdraw')).status, 0);
  const observerChanges = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  let rowsBefore;
  try {
    rowsBefore = observerChanges.prepare('SELECT count(*) AS n FROM broker_nonce').get().n;
  } finally {
    observerChanges.close();
  }
  const observation = ok('observer-reserved', observe());
  assert.notEqual(capture('release-observer-uncancelled-reservation-denied', observeRelease()).status, 0);
  assert.equal(observation.owner, ids[0]);
  assert.deepEqual(observation.binding, r.e.request);
  const observerAfter = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    assert.equal(observerAfter.prepare('SELECT count(*) AS n FROM broker_nonce').get().n, rowsBefore);
  } finally {
    observerAfter.close();
  }
  ok('observer-mode-hold', call(ids[0], 'mode', 'hold'));
  assert.notEqual(capture('observer-hold-denied', observe()).status, 0);
  ok('observer-mode-normal', call(ids[0], 'mode', 'normal'));
  fs.writeFileSync(
    source + '/observer-raw.mjs',
    `import net from 'node:net';const socket=net.createConnection(${JSON.stringify(r.root + '/observer/reservation.sock')});let data='';socket.setTimeout(3000,()=>process.exit(2));socket.on('error',()=>process.exit(3));socket.on('connect',()=>socket.write(JSON.stringify({protocol:'ocw-root-reservation/v1',id:process.argv[2],nonce:process.argv[3],op:process.argv[4]??'read-reservation'})+'\\n'));socket.on('data',d=>data+=d);socket.on('end',()=>console.log(data));`,
    { mode: 0o644 },
  );
  const rawController = ok(
    'observer-controller-raw-group-read',
    as(users[0], [source + '/observer-raw.mjs', ids[0], randomUUID()]),
  );
  assert.deepEqual(rawController.frame.binding, r.e.request);
  assert.notEqual(capture('observer-runner-denied', observe(users[1])).status, 0);
  assert.notEqual(capture('observer-controller-cli-role-denied', observe(users[0])).status, 0);
  fs.writeFileSync(r.root + '/cancelled', 'fixture', { mode: 0o444 });
  assert.notEqual(capture('observer-cancelled', observe()).status, 0);
  fs.unlinkSync(r.root + '/cancelled');

  await startServer(ids[3]);
  ok('grant-alias-mode', call(ids[3], 'mode', 'normal'));
  assert.notEqual(capture('grant-alias-before-release', call(ids[3], 'reserve')).status, 0);
  const aliasAbsent = () => {
    const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[3]), undefined);
      assert.equal(db.prepare('SELECT * FROM broker_lane WHERE runner=?').get(records[3].e.runnerUid), undefined);
    } finally {
      db.close();
    }
  };
  aliasAbsent();

  assert.notEqual(call(ids[0], 'start').status, 0); // Нет consume permit.
  ok('competitor-mode', call(ids[1], 'mode', 'normal'));
  assert.notEqual(capture('competitor-denied', call(ids[1], 'reserve')).status, 0);
  for (const user of [users[1], users[2]])
    assert.notEqual(as(user, [source + '/supervised-broker-cli.mjs', 'inspect', ids[0]]).status, 0);
  const permit = {
    schema: 1,
    scopeHash: createHash('sha256').update(JSON.stringify(r.e)).digest('hex'),
    boot: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    managerInvocation: null,
    receiptSha256: 'c'.repeat(64),
    source: 'taskservice-authority',
    purpose: 'consume',
  };
  fs.writeFileSync(r.root + '/supervisor/dispatch-permit.json', JSON.stringify(permit), { mode: 0o444 });
  // Отдельный UID: естественный выход main не равен drain живого потомка или domain effect.
  const natural = records[6];
  await startServer(ids[6]);
  ok('natural-mode', call(ids[6], 'mode', 'normal'));
  assert.equal(ok('natural-reserve', call(ids[6], 'reserve')).state, 'reserved');
  fs.writeFileSync(
    natural.root + '/supervisor/dispatch-permit.json',
    JSON.stringify({
      ...permit,
      scopeHash: dispatchScopeHash(natural.e),
    }),
    { mode: 0o444 },
  );
  const naturalStart = ok('natural-one-start', call(ids[6], 'start'));
  assert.equal(naturalStart.state, 'dispatched');
  const runningObservation = ok('natural-current-process-inspect', call(ids[6], 'inspect'));
  assert.equal(runningObservation.state, 'dispatched');
  assert.equal(runningObservation.drained, false);
  assert.equal(runningObservation.runnerActive, true);

  const naturalLive = spawn(
    '/usr/sbin/runuser',
    ['-u', users[2], '--', process.execPath, source + '/supervised-live-witness.mjs', 'serve', ids[6]],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  services.push(naturalLive);
  for (let n = 0; n < 40 && !fs.existsSync(natural.root + '/witness/live.sock'); n++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const naturalFrame = ok(
    'natural-live-launch',
    as(users[0], [source + '/supervised-live-witness.mjs', 'read', ids[6]]),
  );
  assert.equal(naturalFrame.launch.invocation, naturalStart.managerInvocation);
  await stopService(naturalLive);
  fs.writeFileSync(source + '/natural-main-release', 'fixture', { mode: 0o644, flag: 'wx' });
  let naturalState;
  for (let n = 0; n < 60; n++) {
    naturalState = run('/usr/bin/systemctl', ['show', '--value', '--property=SubState', natural.unit]);
    if (naturalState === 'exited') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(naturalState, 'exited');
  const childHeld = ok(
    'natural-live-descendant-held',
    as(users[2], [source + '/supervised-witness-cli.mjs', 'terminal', ids[6]]),
  );
  assert.equal(childHeld.phase, 'held-not-empty');
  const descendantOnly = ok('natural-descendant-only-inspect', call(ids[6], 'inspect'));
  assert.equal(descendantOnly.state, 'dispatched');
  assert.equal(descendantOnly.drained, false);
  assert.equal(descendantOnly.runnerActive, false);

  fs.writeFileSync(source + '/natural-child-release', 'fixture', { mode: 0o644, flag: 'wx' });
  let naturalTerminal;
  for (let n = 0; n < 50; n++) {
    naturalTerminal = ok(
      'natural-terminal-observation-' + n,
      as(users[2], [source + '/supervised-witness-cli.mjs', 'terminal', ids[6]]),
    );
    if (naturalTerminal.phase === 'process-exited-success') break;
    assert.equal(naturalTerminal.phase, 'held-not-empty');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(naturalTerminal.phase, 'process-exited-success');
  assert.equal(naturalTerminal.invocation, naturalStart.managerInvocation);
  assert.deepEqual(
    ok('natural-restarted-terminal-reader', as(users[2], [source + '/supervised-witness-cli.mjs', 'readback', ids[6]])),
    naturalTerminal,
  );
  const naturalDrain = ok('natural-signed-drain-inspect', call(ids[6], 'inspect'));
  assert.equal(naturalDrain.state, 'drained-held');
  assert.equal(naturalDrain.drained, true);
  assert.equal(naturalDrain.runnerActive, false);
  assert.equal(naturalDrain.managerInvocation, naturalStart.managerInvocation);
  assert.deepEqual(ok('natural-repeated-drain-inspect', call(ids[6], 'inspect')), naturalDrain);
  assert.notEqual(capture('natural-no-domain-release', call(ids[6], 'release')).status, 0);
  const naturalDb = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    assert.equal(naturalDb.prepare('SELECT id FROM broker_lane WHERE runner=?').get(natural.e.runnerUid).id, ids[6]);
    assert.equal(
      naturalDb.prepare("SELECT count(*) n FROM broker_journal WHERE id=? AND state='dispatch-unknown'").get(ids[6]).n,
      1,
    );
  } finally {
    naturalDb.close();
  }
  assert.deepEqual(ok('natural-stop-after-drain', call(ids[6], 'stop')), naturalDrain);
  const marker = fs.readFileSync(natural.root + '/cancelled', 'utf8');
  assert.equal(JSON.parse(marker).managerInvocation, naturalStart.managerInvocation);
  assert.deepEqual(ok('natural-stop-after-drain-repeated', call(ids[6], 'stop')), naturalDrain);
  assert.equal(fs.readFileSync(natural.root + '/cancelled', 'utf8'), marker);
  const beforeStartRogue = await rogue();
  assert.notEqual(capture('rogue-start-denied', call(ids[0], 'start')).status, 0);
  assert.equal(ok('rogue-start-lane-held', call(ids[0], 'inspect')).state, 'reserved');
  await stopService(beforeStartRogue);
  // Только native fixture: новый control nonce допустим, пока physical dispatch CAS доказанно не потрачен.
  const startDeadline = Date.now() + 5000;
  const startScope = JSON.stringify(r.e),
    startBoot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const startSnapshot = () => {
    const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
    db.exec('BEGIN');
    try {
      const result = {
        profile: db.prepare('SELECT * FROM broker_profile WHERE id=?').get(ids[0]),
        dispatch: db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[0]),
        grant: db.prepare('SELECT * FROM broker_grant WHERE owner=?').get(ids[0]),
        lane: db.prepare('SELECT * FROM broker_lane WHERE runner=?').get(r.e.runnerUid),
        mode: db.prepare('SELECT * FROM broker_mode WHERE id=?').get(ids[0]),
        journal: db.prepare('SELECT seq,state FROM broker_journal WHERE id=? ORDER BY seq').all(ids[0]),
      };
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      db.close();
    }
  };
  const unspent = (snapshot) =>
    snapshot.profile?.scopeHash === dispatchScopeHash(r.e) &&
    snapshot.dispatch?.id === ids[0] &&
    snapshot.dispatch.scope === startScope &&
    snapshot.dispatch.boot === startBoot &&
    snapshot.dispatch.state === 'reserved' &&
    snapshot.dispatch.manager === null &&
    snapshot.dispatch.pid === null &&
    snapshot.dispatch.stop_ack === 0 &&
    snapshot.grant?.owner === ids[0] &&
    snapshot.grant.claim === r.e.request.claimIdentity &&
    snapshot.grant.invocation === r.e.request.invocation &&
    snapshot.lane?.id === ids[0] &&
    snapshot.lane.runner === r.e.runnerUid &&
    snapshot.mode?.value === 'normal' &&
    snapshot.journal.filter((entry) => entry.state === 'dispatch-unknown' || entry.state === 'dispatched').length === 0;
  const runnerSnapshot = () => {
    const result = { processes: [], unknown: [], truncated: false };
    for (const pid of fs.readdirSync('/proc').filter((p) => /^[1-9][0-9]*$/.test(p))) {
      if (Date.now() >= startDeadline) {
        result.truncated = true;
        break;
      }
      try {
        const text = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
        const ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(text);
        if (!ids) {
          result.unknown.push({ pid, error: 'missing-uid' });
          continue;
        }
        if (ids.slice(1).map(Number).includes(r.e.runnerUid))
          result.processes.push({
            pid,
            status: text
              .split('\n')
              .filter((line) => /^(Name|State|Pid|PPid|Uid):/.test(line))
              .join('\n'),
            stat: fs.readFileSync('/proc/' + pid + '/stat', 'utf8'),
          });
      } catch (error) {
        result.unknown.push({ pid, error: error.code ?? 'unknown' });
      }
    }
    return result;
  };
  let startReply,
    controlAttempts = 0;
  for (let attempt = 1; attempt <= 5 && Date.now() < startDeadline; attempt++) {
    controlAttempts = attempt;
    startReply = capture(
      'one-start-control-' + attempt,
      call(ids[0], 'start', undefined, Math.max(1, startDeadline - Date.now())),
    );
    if (startReply.status === 0) {
      try {
        if (JSON.parse(startReply.stdout).state === 'dispatched') break;
      } catch {
        /* Неопределённый ответ не разрешает ещё один start. */
      }
    }
    let diagnostics;
    try {
      const before = startSnapshot();
      const kernel = spawnSync(
        '/usr/bin/systemctl',
        ['show', '--all', '--no-pager', '--property=' + supervisedBrokerProperties.join(','), r.unit],
        { encoding: 'utf8', timeout: Math.max(1, Math.min(1000, startDeadline - Date.now())), maxBuffer: 32768 },
      );
      const parsed = Object.fromEntries(
        (kernel.stdout ?? '')
          .trimEnd()
          .split('\n')
          .map((line) => {
            const i = line.indexOf('=');
            return [line.slice(0, i), line.slice(i + 1)];
          }),
      );
      const runners = runnerSnapshot();
      const after = startSnapshot();
      const cancelled = Boolean(fs.lstatSync(r.root + '/cancelled', { throwIfNoEntry: false }));
      const sameBoot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() === startBoot;
      const inactive =
        kernel.status === 0 &&
        parsed.Id === r.unit &&
        parsed.LoadState === 'loaded' &&
        parsed.ActiveState === 'inactive' &&
        parsed.SubState === 'dead' &&
        parsed.MainPID === '0' &&
        parsed.ExecMainPID === '0' &&
        parsed.ControlGroup === '';
      const mayRetry =
        startReply.status !== 0 &&
        unspent(before) &&
        unspent(after) &&
        inactive &&
        sameBoot &&
        !cancelled &&
        Date.now() < startDeadline;
      diagnostics = {
        fixtureOnly: true,
        reply: startReply,
        before,
        after,
        kernel,
        parsed,
        runners,
        cancelled,
        sameBoot,
        inactive,
        mayRetry,
        remainingMs: Math.max(0, startDeadline - Date.now()),
      };
      capture('one-start-rejected-' + attempt, diagnostics);
      if (!mayRetry) {
        capture('one-start-readonly-after-hold', call(ids[0], 'inspect'));
        break;
      }
    } catch (error) {
      capture('one-start-rejected-' + attempt, {
        fixtureOnly: true,
        reply: startReply,
        error: error.code ?? 'unknown',
        mayRetry: false,
      });
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(50, startDeadline - Date.now()))));
  }
  const started = ok(
    'one-start',
    startReply ?? { status: 1, stderr: 'Fixture control budget expired before first request' },
  );
  const acceptedSnapshot = startSnapshot();
  capture('one-start-accepted-control', {
    fixtureOnly: true,
    controlAttempts,
    snapshot: acceptedSnapshot,
    acceptedManager: started.managerInvocation,
  });
  assert.equal(acceptedSnapshot.journal.filter((entry) => entry.state === 'dispatch-unknown').length, 1);
  assert.equal(acceptedSnapshot.journal.filter((entry) => entry.state === 'dispatched').length, 1);
  assert.equal(acceptedSnapshot.dispatch.state, 'dispatched');
  assert.equal(acceptedSnapshot.dispatch.manager, started.managerInvocation);
  assert.match(acceptedSnapshot.dispatch.manager, /^[a-f0-9]{32}$/);

  const readDiagnostic = (path) => {
    try {
      return { value: fs.readFileSync(path, 'utf8') };
    } catch (error) {
      return { error: error.code ?? 'unknown' };
    }
  };
  const startDb = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  let dbState;
  try {
    dbState = {
      dispatch: startDb.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[0]),
      lane: startDb.prepare('SELECT * FROM broker_lane WHERE runner=?').get(r.e.runnerUid),
      journal: startDb.prepare('SELECT seq,state FROM broker_journal WHERE id=? ORDER BY seq').all(ids[0]),
    };
  } finally {
    startDb.close();
  }
  capture('one-start-kernel-diagnostics', {
    show: spawnSync(
      '/usr/bin/systemctl',
      ['show', '--all', '--no-pager', '--property=' + supervisedBrokerProperties.join(','), r.unit],
      { encoding: 'utf8', timeout: 5000 },
    ),
    typedHooks: spawnSync(
      '/usr/bin/busctl',
      [
        '--system',
        '--no-pager',
        '--timeout=5s',
        'get-property',
        'org.freedesktop.systemd1',
        supervisedUnitBusPath(r.unit),
        'org.freedesktop.systemd1.Service',
        ...supervisedServiceHooks,
      ],
      { encoding: 'utf8', timeout: 5000 },
    ),
    events: readDiagnostic('/sys/fs/cgroup/system.slice/' + r.unit + '/cgroup.events'),
    pids: readDiagnostic('/sys/fs/cgroup/system.slice/' + r.unit + '/cgroup.procs'),
    enrollment: readDiagnostic(r.root + '/enrollment.json'),
    dbState,
    unitJournal: spawnSync('/usr/bin/journalctl', ['--no-pager', '-n', '40', '-u', r.unit], {
      encoding: 'utf8',
      timeout: 5000,
    }),
  });
  assert.equal(started.state, 'dispatched');
  const enrolled = fs.readFileSync(r.root + '/enrollment.json');
  const witnessLaunch = ok(
    'root-enrollment-witness-launch',
    as(users[2], [source + '/supervised-witness-cli.mjs', 'launch', ids[0]]),
  );
  assert.equal(witnessLaunch.launch.invocation, started.managerInvocation);
  assert.deepEqual(witnessLaunch.request, r.e.request);
  const ctrlRead = as(users[0], [
    '--input-type=module',
    '-e',
    `import {readWitnessFrame} from '${source}/supervised-process-witness.mjs';console.log(JSON.stringify(readWitnessFrame('${ids[0]}','launch.json')));`,
  ]);
  assert.deepEqual(ok('root-enrollment-controller-read', ctrlRead), witnessLaunch);
  const liveWitness = spawn(
    '/usr/sbin/runuser',
    ['-u', users[2], '--', process.execPath, source + '/supervised-live-witness.mjs', 'serve', ids[0]],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  services.push(liveWitness);
  for (let n = 0; n < 40 && !fs.existsSync(r.root + '/witness/live.sock'); n++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const liveRead = () => as(users[0], [source + '/supervised-live-witness.mjs', 'read', ids[0]]);
  assert.equal(ok('pre-stop-live', liveRead()).launch.invocation, started.managerInvocation);

  const manager = started.managerInvocation;
  assert.equal(ok('replay', call(ids[0], 'start')).managerInvocation, manager);
  await stopService(first);
  currentFirst = await startServer(ids[0]);
  assert.equal(ok('restart-replay', call(ids[0], 'start')).managerInvocation, manager);
  assert.deepEqual(fs.readFileSync(r.root + '/enrollment.json'), enrolled);
  capture('kernel-before-stop', run('/usr/bin/systemctl', ['show', r.unit]));
  const stopping = ok('stop', call(ids[0], 'stop'));
  capture('kernel-after-stop', run('/usr/bin/systemctl', ['show', r.unit]));
  capture(
    'kernel-after-stop-job',
    spawnSync(
      '/usr/bin/busctl',
      [
        '--system',
        '--no-pager',
        '--timeout=5s',
        'get-property',
        'org.freedesktop.systemd1',
        supervisedUnitBusPath(r.unit),
        'org.freedesktop.systemd1.Unit',
        'Job',
      ],
      { encoding: 'utf8', timeout: 5000 },
    ),
  );
  const cancellation = JSON.parse(fs.readFileSync(r.root + '/cancelled', 'utf8'));
  assert.equal(cancellation.managerInvocation, manager);
  const reader = ok(
    'post-stop-historical-unsafe',
    as(users[0], [source + '/supervised-evidence.mjs', 'terminal', ids[0], 'project-checker']),
  );
  assert.equal(reader.evidence.phase, 'held-cancelled-unconfirmed');
  assert.notEqual(capture('post-stop-live-denied', liveRead()).status, 0);

  assert.ok(['stop-intent', 'stop-acked', 'drained-held'].includes(stopping.state));
  let drained;
  for (let n = 0; n < 40; n++) {
    drained = ok('drain-' + n, call(ids[0], 'inspect'));
    if (drained.state === 'drained-held') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(drained.state, 'drained-held');
  const countObserverNonces = () => {
    const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
    try {
      return db.prepare('SELECT count(*) n FROM broker_nonce').get().n;
    } finally {
      db.close();
    }
  };
  const nonceBeforeReleaseRead = countObserverNonces();
  const releaseFact = ok('release-observer-stopped-drain', observeRelease());
  assert.equal(releaseFact.state, 'drained-held');
  assert.equal(releaseFact.managerInvocation, manager);
  assert.equal(releaseFact.pid, drained.pid);
  assert.equal(releaseFact.stopAck, 1);
  assert.equal(releaseFact.purpose, 'terminal-or-revocation');
  assert.deepEqual(releaseFact.binding, r.e.request);
  assert.equal(Object.keys(releaseFact).length, 10);
  assert.deepEqual(ok('release-observer-repeat', observeRelease()), releaseFact);
  const rawRelease = ok(
    'release-observer-controller-raw-group-read',
    as(users[0], [source + '/observer-raw.mjs', ids[0], randomUUID(), 'read-release']),
  );
  assert.deepEqual(rawRelease.frame, releaseFact);
  assert.notEqual(capture('release-observer-controller-cli-role-denied', observeRelease(ids[0], users[0])).status, 0);
  assert.notEqual(capture('release-observer-runner-denied', observeRelease(ids[0], users[1])).status, 0);
  assert.equal(countObserverNonces(), nonceBeforeReleaseRead);
  // Только fixture: моделируем crash после физического stop, но до durable stop acknowledgement.
  await stopService(currentFirst);
  const recoveryDb = new DatabaseSync(base + '/supervisor.db');
  let acknowledged;
  try {
    acknowledged = recoveryDb.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[0]);
    assert.equal(acknowledged.stop_ack, 1);
    recoveryDb
      .prepare(
        "UPDATE broker_dispatch SET state='stop-intent',stop_ack=0 WHERE id=? AND scope=? AND boot=? AND manager=? AND pid=?",
      )
      .run(ids[0], acknowledged.scope, acknowledged.boot, acknowledged.manager, acknowledged.pid);
  } finally {
    recoveryDb.close();
  }
  capture('fixture-crash-before-ack', {
    fixtureOnly: true,
    originalState: acknowledged.state,
    originalAck: acknowledged.stop_ack,
    simulatedState: 'stop-intent',
    simulatedAck: 0,
  });
  currentFirst = await startServer(ids[0]);
  assert.equal(ok('missing-ack-reset-holds', call(ids[0], 'inspect')).state, 'held-identity');
  assert.notEqual(capture('release-observer-missing-ack-denied', observeRelease()).status, 0);
  assert.notEqual(call(ids[0], 'stop').status, 0);
  await stopService(currentFirst);
  const restoreDb = new DatabaseSync(base + '/supervisor.db');
  try {
    assert.equal(restoreDb.prepare('SELECT id FROM broker_lane WHERE runner=?').get(r.e.runnerUid).id, ids[0]);
    restoreDb
      .prepare(
        "UPDATE broker_dispatch SET state=?,stop_ack=1 WHERE id=? AND state='stop-intent' AND stop_ack=0 AND scope=? AND boot=? AND manager=? AND pid=?",
      )
      .run(acknowledged.state, ids[0], acknowledged.scope, acknowledged.boot, acknowledged.manager, acknowledged.pid);
  } finally {
    restoreDb.close();
  }
  currentFirst = await startServer(ids[0]);
  assert.equal(ok('durable-ack-reset-recovery', call(ids[0], 'inspect')).state, 'drained-held');

  assert.notEqual(call(ids[1], 'reserve').status, 0);
  assert.notEqual(call(ids[0], 'release').status, 0);
  fs.writeFileSync(
    r.root + '/supervisor/release-permit.json',
    JSON.stringify({ ...permit, managerInvocation: manager, purpose: 'terminal-or-revocation' }),
    { mode: 0o444 },
  );
  const beforeReleaseRogue = await rogue();
  assert.notEqual(capture('rogue-release-denied', call(ids[0], 'release')).status, 0);
  capture('rogue-release-inspect-holds', call(ids[0], 'inspect'));
  const heldDb = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    assert.equal(heldDb.prepare('SELECT state FROM broker_dispatch WHERE id=?').get(ids[0]).state, 'drained-held');
    assert.equal(heldDb.prepare('SELECT id FROM broker_lane WHERE runner=?').get(r.e.runnerUid).id, ids[0]);
  } finally {
    heldDb.close();
  }
  await stopService(beforeReleaseRogue);
  assert.equal(ok('release', call(ids[0], 'release')).state, 'released');
  assert.notEqual(capture('observer-after-release', observe()).status, 0);
  assert.notEqual(capture('release-observer-after-release-denied', observeRelease()).status, 0);
  assert.notEqual(capture('grant-alias-after-release', call(ids[3], 'reserve')).status, 0);
  aliasAbsent();
  assert.equal(fs.existsSync(r.root + '/cancelled'), true);
  assert.equal(ok('tombstone', call(ids[0], 'start')).state, 'released');
  assert.equal(ok('competitor-after-release', call(ids[1], 'reserve')).state, 'reserved');
  const second = records[1];
  const unknownPermit = { ...permit, scopeHash: createHash('sha256').update(JSON.stringify(second.e)).digest('hex') };
  fs.writeFileSync(second.root + '/supervisor/dispatch-permit.json', JSON.stringify(unknownPermit), { mode: 0o444 });
  const unknownBoot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const fastExit = ok('unknown-start', call(ids[1], 'start'));
  assert.ok(['dispatch-unknown', 'dispatched', 'drained-held'].includes(fastExit.state));
  const initialAttempt = run('/usr/bin/systemctl', [
    'show',
    '--value',
    '--property=ExecMainStartTimestampMonotonic',
    second.unit,
  ]);
  assert.match(initialAttempt, /^[0-9]+$/);
  assert.ok(BigInt(initialAttempt) > 0n);
  const enrollmentFile = second.root + '/enrollment.json';
  const enrollmentBytes = fs.existsSync(enrollmentFile) ? fs.readFileSync(enrollmentFile) : null;
  await stopService(currentSecond);
  if (fastExit.state !== 'dispatch-unknown') {
    // Только negative fixture: моделируем crash после enrollment publish, до binding COMMIT.
    // Это не instruction-level crash injection и не production recovery/rollback.
    assert.notEqual(enrollmentBytes, null);
    const db = new DatabaseSync(base + '/supervisor.db');
    try {
      db.exec('BEGIN IMMEDIATE');
      const saved = db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[1]);
      const journal = db.prepare('SELECT seq,state FROM broker_journal WHERE id=? ORDER BY seq').all(ids[1]);
      const boundaries = journal.filter((entry) => entry.state === 'dispatch-unknown');
      assert.equal(boundaries.length, 1);
      assert.equal(saved.scope, JSON.stringify(second.e));
      assert.equal(saved.boot, unknownBoot);
      assert.equal(saved.state, fastExit.state);
      assert.equal(saved.manager, fastExit.managerInvocation);
      assert.equal(saved.pid, fastExit.pid);
      assert.equal(saved.stop_ack, 0);
      assert.equal(db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(second.e.runnerUid).id, ids[1]);
      const grant = db.prepare('SELECT * FROM broker_grant WHERE owner=?').get(ids[1]);
      assert.equal(grant.claim, second.e.request.claimIdentity);
      assert.equal(grant.invocation, second.e.request.invocation);
      assert.equal(
        db
          .prepare(
            "UPDATE broker_dispatch SET state='dispatch-unknown',manager=NULL,pid=NULL,stop_ack=0 WHERE id=? AND state=? AND scope=? AND boot=? AND manager=? AND pid=? AND stop_ack=0",
          )
          .run(ids[1], saved.state, saved.scope, saved.boot, saved.manager, saved.pid).changes,
        1,
      );
      db.prepare('DELETE FROM broker_journal WHERE id=? AND seq>?').run(ids[1], boundaries[0].seq);
      db.exec('COMMIT');
      capture('unknown-modeled-crash-boundary', {
        fixtureOnly: true,
        modeledNegativeState: true,
        instructionLevelCrashTest: false,
        boundary: 'after-enrollment-publish-before-binding-commit',
        actualFastExit: fastExit,
        savedBefore: saved,
        journalBefore: journal,
        retainedDispatchBoundary: boundaries[0],
        enrollmentRetained: true,
        grantAndLaneRetained: true,
      });
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      db.close();
    }
  } else {
    capture('unknown-natural-boundary', { fixtureOnly: true, modeledNegativeState: false, actualFastExit: fastExit });
  }
  currentSecond = await startServer(ids[1]);
  const readUnknownState = () => {
    const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
    try {
      const row = db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[1]);
      const journal = db.prepare('SELECT seq,state FROM broker_journal WHERE id=? ORDER BY seq').all(ids[1]);
      const lane = db.prepare('SELECT * FROM broker_lane WHERE runner=?').get(second.e.runnerUid);
      const grant = db.prepare('SELECT * FROM broker_grant WHERE owner=?').get(ids[1]);
      assert.equal(row.state, 'dispatch-unknown');
      assert.equal(row.manager, null);
      assert.equal(row.pid, null);
      assert.equal(row.stop_ack, 0);
      assert.equal(row.scope, JSON.stringify(second.e));
      assert.equal(row.boot, unknownBoot);
      assert.equal(lane.id, ids[1]);
      assert.equal(grant.claim, second.e.request.claimIdentity);
      assert.equal(grant.invocation, second.e.request.invocation);
      assert.equal(journal.filter((entry) => entry.state === 'dispatch-unknown').length, 1);
      assert.equal(journal.filter((entry) => ['dispatched', 'drained-held'].includes(entry.state)).length, 0);
      return { row, journal, lane, grant };
    } finally {
      db.close();
    }
  };
  const unknownBeforeReplay = readUnknownState();
  capture('unknown-durable-before-replay', unknownBeforeReplay);
  assert.equal(ok('unknown-replay', call(ids[1], 'start')).state, 'dispatch-unknown');
  assert.equal(
    run('/usr/bin/systemctl', ['show', '--value', '--property=ExecMainStartTimestampMonotonic', second.unit]),
    initialAttempt,
  );
  assert.notEqual(capture('unknown-release-denied', call(ids[1], 'release')).status, 0);
  assert.deepEqual(readUnknownState(), unknownBeforeReplay);
  assert.equal(fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), unknownBoot);
  if (enrollmentBytes !== null) assert.deepEqual(fs.readFileSync(enrollmentFile), enrollmentBytes);
  else assert.equal(fs.existsSync(enrollmentFile), false);
  capture('unknown-held-verdict', {
    fixtureOnly: true,
    actualInitialState: fastExit.state,
    modeledNegativeState: fastExit.state !== 'dispatch-unknown',
    kernelStartTimestampUnchanged: initialAttempt,
    journalGrantLaneUnchanged: true,
    releaseDenied: true,
  });
  // Отдельный disposable профиль: закрытая unused история остаётся читаемой после expiry и mode hold.
  const unused = records[7];
  unused.e.admission.expiresAt = Date.now() + 6000;
  fs.writeFileSync(unused.root + '/dispatch-enrollment.json', JSON.stringify(unused.e));
  await startServer(ids[7]);
  ok('unused-observer-mode', call(ids[7], 'mode', 'normal'));
  assert.equal(ok('unused-observer-reserve', call(ids[7], 'reserve')).state, 'reserved');
  const unusedObserver = spawn(process.execPath, [source + '/supervised-reservation-observer.mjs', 'serve', ids[7]], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  services.push(unusedObserver);
  unusedObserver.stdout.resume();
  unusedObserver.stderr.resume();
  for (let n = 0; n < 100 && !fs.existsSync(unused.root + '/observer/reservation.sock'); n++)
    await new Promise((r) => setTimeout(r, 25));
  assert.equal(fs.existsSync(unused.root + '/observer/reservation.sock'), true);
  assert.notEqual(capture('unused-release-observer-before-cancel-denied', observeRelease(ids[7])).status, 0);
  assert.equal(ok('unused-observer-root-cancellation', call(ids[7], 'stop')).state, 'cancelled-reserved-held');
  ok('unused-observer-mode-hold', call(ids[7], 'mode', 'hold'));
  const remaining = unused.e.admission.expiresAt - Date.now();
  if (remaining >= 0) await new Promise((r) => setTimeout(r, remaining + 10));
  const unusedNonces = countObserverNonces();
  const unusedFact = ok('release-observer-expired-held-unused', observeRelease(ids[7]));
  assert.equal(unusedFact.state, 'reserved');
  assert.equal(unusedFact.purpose, 'unused-revocation');
  assert.equal(unusedFact.managerInvocation, null);
  assert.equal(unusedFact.pid, null);
  assert.equal(unusedFact.stopAck, 0);
  assert.deepEqual(unusedFact.binding, unused.e.request);
  assert.equal(countObserverNonces(), unusedNonces);
  assert.notEqual(
    capture(
      'reservation-observer-expired-cancelled-hold-denied',
      as(users[2], [source + '/supervised-reservation-observer.mjs', 'read', ids[7]]),
    ).status,
    0,
  );
  fs.writeFileSync(
    unused.root + '/supervisor/release-permit.json',
    JSON.stringify({ ...permit, scopeHash: dispatchScopeHash(unused.e), purpose: 'unused-revocation' }),
    { mode: 0o444 },
  );
  assert.equal(ok('unused-observer-fixture-release', call(ids[7], 'release')).state, 'released');
  assert.notEqual(capture('unused-release-observer-after-release-denied', observeRelease(ids[7])).status, 0);
  assert.equal(
    run('/usr/bin/systemctl', ['show', '--value', '--property=ExecMainStartTimestampMonotonic', unused.unit]),
    '0',
  );
  const unusedDb = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    assert.equal(
      unusedDb.prepare("SELECT count(*) n FROM broker_journal WHERE id=? AND state='dispatch-unknown'").get(ids[7]).n,
      0,
    );
  } finally {
    unusedDb.close();
  }
  const race = records[2];
  // Только fixture: удерживаем старый loaded unit ссылкой на постоянном D-Bus соединении.
  fs.writeFileSync(
    source + '/hold-unit.py',
    `import ctypes, sys
lib=ctypes.CDLL('libsystemd.so.0')
lib.sd_bus_open_system.argtypes=[ctypes.POINTER(ctypes.c_void_p)]
lib.sd_bus_open_system.restype=ctypes.c_int
lib.sd_bus_call_method.argtypes=[ctypes.c_void_p,ctypes.c_char_p,ctypes.c_char_p,ctypes.c_char_p,ctypes.c_char_p,ctypes.c_void_p,ctypes.POINTER(ctypes.c_void_p),ctypes.c_char_p]
lib.sd_bus_call_method.restype=ctypes.c_int
lib.sd_bus_message_unref.argtypes=[ctypes.c_void_p]
lib.sd_bus_unref.argtypes=[ctypes.c_void_p]
bus=ctypes.c_void_p()
if lib.sd_bus_open_system(ctypes.byref(bus))<0: raise RuntimeError('system bus unavailable')
unit=sys.argv[1].encode('ascii')
def call(method):
    reply=ctypes.c_void_p()
    result=lib.sd_bus_call_method(bus,b'org.freedesktop.systemd1',b'/org/freedesktop/systemd1',b'org.freedesktop.systemd1.Manager',method,None,ctypes.byref(reply),b's',ctypes.c_char_p(unit))
    if reply.value: lib.sd_bus_message_unref(reply)
    if result<0: raise RuntimeError('unit reference rejected: '+str(result))
try:
    call(b'LoadUnit')
    call(b'RefUnit')
    print('READY',flush=True)
    sys.stdin.buffer.read(1)
    call(b'UnrefUnit')
finally:
    lib.sd_bus_unref(bus)
`,
    { mode: 0o644 },
  );
  const pin = spawn('/usr/bin/python3', [source + '/hold-unit.py', race.unit], { stdio: ['pipe', 'pipe', 'pipe'] });
  services.push(pin);
  let pinOut = '',
    pinErr = '';
  pin.stderr.on('data', (d) => (pinErr = (pinErr + d).slice(-4096)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Fixture RefUnit readiness timeout: ' + pinErr)), 5000);
    pin.stdout.on('data', (chunk) => {
      pinOut += chunk;
      if (pinOut.includes('READY\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    pin.once('exit', (code) => {
      clearTimeout(timer);
      reject(Error('Fixture RefUnit exited before ready: ' + code + ' ' + pinErr));
    });
  });
  const loadedBefore = run('/usr/bin/systemctl', [
    'show',
    '--all',
    '--property=ExecStart,NeedDaemonReload,LoadState',
    race.unit,
  ]);
  capture('pinned-loaded-before-edit', { fixtureOnly: true, stdout: loadedBefore, pinOut, pinErr });
  assert.match(loadedBefore, /argv\[\]=\/usr\/bin\/sleep 30 ;/);
  assert.match(loadedBefore, /^NeedDaemonReload=no$/m);
  // Новый ID ещё не имеет profile fence: отказ обязан происходить на реально устаревшем loaded unit.
  const staleRaceText = fs.readFileSync(race.path, 'utf8').replace('/usr/bin/sleep 30', '/usr/bin/sleep 31');
  fs.writeFileSync(race.path, staleRaceText);
  race.e.unitSha256 = createHash('sha256').update(staleRaceText).digest('hex');
  race.e.unitCommandSha256 = createHash('sha256')
    .update('{ path=/usr/bin/sleep ; argv[]=/usr/bin/sleep 31 ; ignore_errors=no')
    .digest('hex');
  fs.writeFileSync(race.root + '/dispatch-enrollment.json', JSON.stringify(race.e));
  const loadedStale = run('/usr/bin/systemctl', [
    'show',
    '--all',
    '--property=ExecStart,NeedDaemonReload,LoadState',
    race.unit,
  ]);
  capture('pinned-loaded-after-disk-edit', { fixtureOnly: true, stdout: loadedStale, pinOut, pinErr });
  assert.match(loadedStale, /argv\[\]=\/usr\/bin\/sleep 30 ;/);
  assert.match(loadedStale, /^NeedDaemonReload=yes$/m);
  await startServer(ids[2]);
  ok('race-mode', call(ids[2], 'mode', 'normal'));
  assert.notEqual(capture('fresh-profile-stale-loaded-denied', call(ids[2], 'reserve')).status, 0);
  const untouched = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    assert.equal(untouched.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(ids[2]), undefined);
  } finally {
    untouched.close();
  }
  run('/usr/bin/systemctl', ['daemon-reload']);
  assert.equal(ok('race-reserve', call(ids[2], 'reserve')).state, 'reserved');
  const loadedFresh = run('/usr/bin/systemctl', [
    'show',
    '--all',
    '--property=ExecStart,NeedDaemonReload,LoadState',
    race.unit,
  ]);
  capture('pinned-loaded-after-reload', { fixtureOnly: true, stdout: loadedFresh });
  assert.match(loadedFresh, /argv\[\]=\/usr\/bin\/sleep 31 ;/);
  assert.match(loadedFresh, /^NeedDaemonReload=no$/m);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Fixture UnrefUnit exit timeout')), 5000);
    pin.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(Error('Fixture UnrefUnit failed: ' + pinErr));
    });
    pin.stdin.end('release\n');
  });

  const racePermit = { ...permit, scopeHash: createHash('sha256').update(JSON.stringify(race.e)).digest('hex') };
  fs.writeFileSync(race.root + '/supervisor/dispatch-permit.json', JSON.stringify(racePermit), { mode: 0o444 });
  fs.writeFileSync(
    race.root + '/supervisor/release-permit.json',
    JSON.stringify({ ...racePermit, purpose: 'unused-revocation' }),
    { mode: 0o444 },
  );
  const direct = (op) =>
    new Promise((resolve) => {
      const envelope = {
        protocol: 'ocw-supervisor/v1',
        id: ids[2],
        scopeHash: dispatchScopeHash(race.e),
        boot: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
        nonce: randomUUID(),
        op,
        mode: null,
        expiresAt: Date.now() + 15000,
      };
      envelope.signature = sign(null, brokerSigningBytes(ids[2], envelope), privateKey).toString('base64');
      const child = spawn(process.execPath, [source + '/supervised-broker.mjs', 'handle', ids[2]], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.once('exit', (status, signal) => {
        clearTimeout(timer);
        resolve({ status, signal, stdout, stderr });
      });
      child.stdin.end(JSON.stringify(envelope));
    });
  const results = await Promise.all([direct('start'), direct('release')]);
  capture('race-root-processes', results);
  const final = ok('race-final', call(ids[2], 'inspect'));
  assert.ok(['reserved', 'released', 'dispatched', 'dispatch-unknown'].includes(final.state));
  const raceDb = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    const starts = raceDb
      .prepare("SELECT count(*) AS n FROM broker_journal WHERE id=? AND state='dispatch-unknown'")
      .get(ids[2]).n;
    assert.ok(starts <= 1);
    const lane = raceDb.prepare('SELECT id FROM broker_lane WHERE runner=?').get(race.e.runnerUid);
    if (final.state === 'reserved') {
      // Неопределённое наблюдение procfs вправе удержать обе конкурирующие операции.
      assert.ok(results.every((result) => result.status !== 0));
      assert.equal(starts, 0);
      assert.equal(lane.id, ids[2]);
      assert.equal(run('/usr/bin/systemctl', ['show', '--value', '--property=MainPID', race.unit]), '0');
    } else if (final.state === 'released') {
      assert.equal(starts, 0);
      assert.equal(lane, undefined);
      assert.equal(run('/usr/bin/systemctl', ['show', '--value', '--property=MainPID', race.unit]), '0');
    } else assert.equal(lane.id, ids[2]);
  } finally {
    raceDb.close();
  }

  const collision = spawnSync(process.execPath, [source + '/supervised-reservation-observer.mjs', 'serve', ids[0]], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(capture('observer-socket-collision', collision).status, 0);
  fs.renameSync(r.root + '/observer/reservation.sock', r.root + '/observer/retired.sock');
  fs.writeFileSync(r.root + '/observer/reservation.sock', 'replacement sentinel', { mode: 0o600 });
  await stopService(observer);
  assert.equal(fs.readFileSync(r.root + '/observer/reservation.sock', 'utf8'), 'replacement sentinel');
  capture('verdict', {
    passed: true,
    raceObservedState: final.state,
    scope:
      'root broker synthetic process; fixture-not-PackHTTP permits; no actual Pack consume/terminal HTTP or task/model effects',
  });
} finally {
  // Только собственные disposable unit: сохраняем состояние до удаления любых доказательств.
  for (const record of records) {
    try {
      const safeRead = (path) => {
        try {
          return { value: fs.readFileSync(path, 'utf8') };
        } catch (error) {
          return { error: error.code ?? 'unknown' };
        }
      };
      let database;
      try {
        const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
        try {
          database = {
            dispatch: db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(record.e.admission.id),
            lane: db.prepare('SELECT * FROM broker_lane WHERE runner=?').get(record.e.runnerUid),
            journal: db
              .prepare('SELECT seq,state FROM broker_journal WHERE id=? ORDER BY seq DESC LIMIT 100')
              .all(record.e.admission.id),
          };
        } finally {
          db.close();
        }
      } catch (error) {
        database = { error: error.code ?? 'unknown' };
      }
      capture('finally-' + record.e.admission.id, {
        fixtureOnly: true,
        show: spawnSync(
          '/usr/bin/systemctl',
          ['show', '--all', '--no-pager', '--property=' + supervisedBrokerProperties.join(','), record.unit],
          { encoding: 'utf8', timeout: 2000, maxBuffer: 65536 },
        ),
        typedHooks: spawnSync(
          '/usr/bin/busctl',
          [
            '--system',
            '--no-pager',
            '--timeout=2s',
            'get-property',
            'org.freedesktop.systemd1',
            supervisedUnitBusPath(record.unit),
            'org.freedesktop.systemd1.Service',
            ...supervisedServiceHooks,
          ],
          { encoding: 'utf8', timeout: 2000, maxBuffer: 8192 },
        ),
        unitJob: spawnSync(
          '/usr/bin/busctl',
          [
            '--system',
            '--no-pager',
            '--timeout=2s',
            'get-property',
            'org.freedesktop.systemd1',
            supervisedUnitBusPath(record.unit),
            'org.freedesktop.systemd1.Unit',
            'Job',
          ],
          { encoding: 'utf8', timeout: 2000, maxBuffer: 2048 },
        ),
        events: safeRead('/sys/fs/cgroup/system.slice/' + record.unit + '/cgroup.events'),
        pids: safeRead('/sys/fs/cgroup/system.slice/' + record.unit + '/cgroup.procs'),
        database,
        unitJournal: spawnSync('/usr/bin/journalctl', ['--no-pager', '-n', '40', '-u', record.unit], {
          encoding: 'utf8',
          timeout: 2000,
          maxBuffer: 65536,
        }),
      });
    } catch (error) {
      capture('finally-' + record.e.admission.id, { fixtureOnly: true, error: error.code ?? 'unknown' });
    }
  }
  for (const service of services) await stopService(service).catch(() => {});
  for (const record of records) {
    spawnSync('/usr/bin/systemctl', ['stop', record.unit], { timeout: 10000 });
    fs.rmSync(record.path, { force: true });
  }
  spawnSync('/usr/bin/systemctl', ['daemon-reload'], { timeout: 10000 });
  if (namespaceCreated) fs.rmSync(base, { recursive: true, force: true });
  if (sourceCreated) fs.rmSync(source, { recursive: true, force: true });
  for (const user of createdUsers.reverse()) spawnSync('/usr/sbin/userdel', [user], { timeout: 10000 });
  for (const ownedGroup of createdGroups.reverse()) spawnSync('/usr/sbin/groupdel', [ownedGroup], { timeout: 10000 });
}
