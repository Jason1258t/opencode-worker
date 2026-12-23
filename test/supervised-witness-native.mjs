// Одноразовая приёмка GitHub-hosted Linux. На установленном воркере не запускать.
import { copyRuntimeDomains } from './native-runtime-copy.mjs';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve, join } from 'node:path';

if (
  process.platform !== 'linux' ||
  process.getuid() !== 0 ||
  process.env.GITHUB_ACTIONS !== 'true' ||
  process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
  fs.readFileSync('/proc/1/comm', 'utf8').trim() !== 'systemd'
)
  throw Error('Requires disposable GH-hosted systemd root job');
const id = randomBytes(16).toString('hex');
const tag = 'ocw' + id.slice(0, 8);
const users = ['c', 'r', 'w'].map((s) => tag + s);
const group = tag + 'g';
const root = '/var/lib/ocw-supervised/' + id;
const source = '/opt/ocw-supervised-source-' + id;
const unit = 'ocw-supervised-' + id + '.service';
const unitFile = '/run/systemd/system/' + unit;
const evidence = resolve('native-witness-evidence');
fs.mkdirSync(evidence, { recursive: true });
const run = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }).trim();
const as = (uid, args) =>
  spawnSync('/usr/sbin/runuser', ['-u', uid, '--', process.execPath, ...args], { encoding: 'utf8', timeout: 20000 });
const cli = (op) => as(users[2], [join(source, 'supervised-witness-cli.mjs'), op, id]);
const capture = (name, result) => {
  fs.writeFileSync(join(evidence, name + '.json'), JSON.stringify(result, null, 2));
  return result;
};
const extraResources = [];
const createdUsers = [];
let groupCreated = false;
const controller = (op, target = id) =>
  as(users[0], [join(source, 'supervised-evidence.mjs'), op, target, 'project-checker']);
let liveService;
let liveStdout = '';
let liveStderr = '';
async function stopLiveService(child) {
  const started = Date.now();
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', done);
      reject(Error('Live service exit deadline'));
    }, 20000);
    function done(code, signal) {
      clearTimeout(timer);
      resolve({ code, signal });
    }
    if (child.exitCode !== null || child.signalCode !== null) done(child.exitCode, child.signalCode);
    else {
      child.once('exit', done);
      child.kill('SIGTERM');
    }
  }).catch((error) => {
    capture('live-shutdown-failed', {
      stdout: liveStdout,
      stderr: liveStderr,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      elapsedMs: Date.now() - started,
    });
    throw error;
  });
  capture('live-shutdown', { ...exit, stdout: liveStdout, stderr: liveStderr, elapsedMs: Date.now() - started });
  return exit;
}

let parentCreated = false;
try {
  run('/usr/sbin/groupadd', [group]);
  groupCreated = true;
  for (const name of users) {
    run('/usr/sbin/useradd', ['--no-create-home', '--shell', '/usr/sbin/nologin', name]);
    createdUsers.push(name);
  }
  for (const name of [users[0], users[2]]) run('/usr/sbin/usermod', ['-a', '-G', group, name]);
  const uids = users.map((name) => Number(run('/usr/bin/id', ['-u', name])));
  const controllerGid = Number(run('/usr/bin/id', ['-g', users[0]]));
  const gid = Number(run('/usr/bin/getent', ['group', group]).split(':')[2]);
  if (!fs.existsSync('/var/lib/ocw-supervised')) {
    fs.mkdirSync('/var/lib/ocw-supervised', { mode: 0o755 });
    parentCreated = true;
  }
  fs.mkdirSync(root, { mode: 0o755 });
  fs.mkdirSync(root + '/witness', { mode: 0o750 });
  fs.chownSync(root + '/witness', uids[2], gid);
  fs.mkdirSync(root + '/controller', { mode: 0o700 });
  fs.chownSync(root + '/controller', uids[0], controllerGid);
  fs.writeFileSync(root + '/controller/fake-secret', 'fixture', { mode: 0o600 });
  fs.chownSync(root + '/controller/fake-secret', uids[0], controllerGid);
  fs.mkdirSync(source, { mode: 0o755 });
  for (const file of [
    'supervised-process-witness.mjs',
    'supervised-task-authority-config.mjs',
    'supervised-witness-cli.mjs',
    'supervised-evidence.mjs',
    'supervised-live-witness.mjs',
    'protected-socket-publication.mjs',
    'task-service-reconciliation.mjs',
    'task-service-client.mjs',
    'terminal-reconciliation.mjs',
    'reconciliation-controller.mjs',
  ])
    fs.copyFileSync(resolve(file), join(source, file));
  copyRuntimeDomains(source);
  fs.writeFileSync(
    unitFile,
    `[Unit]\nDescription=Disposable OCW witness proof\n[Service]\nType=oneshot\nRemainAfterExit=yes\nUser=${uids[1]}\nDynamicUser=no\nExecStart=/usr/bin/sleep 20\nNoNewPrivileges=yes\nKillMode=control-group\nPrivateNetwork=yes\nRuntimeMaxSec=30\nTimeoutStartSec=25\n`,
  );
  run('/usr/bin/systemctl', ['daemon-reload']);
  run('/usr/bin/systemctl', ['start', '--no-block', unit]);
  let manager;
  for (let n = 0; n < 40; n++) {
    manager = Object.fromEntries(
      run('/usr/bin/systemctl', ['show', '--property=InvocationID,MainPID', unit])
        .split('\n')
        .map((l) => l.split('=')),
    );
    if (/^[a-f0-9]{32}$/.test(manager.InvocationID) && Number(manager.MainPID) > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const admission = {
    id,
    project: 'native-proof',
    devId: 1,
    generation: 1,
    attempt: 1,
    version: 1,
    expiresAt: Date.now() + 120000,
  };
  const request = {
    queueId: randomUUID(),
    generation: 1,
    attempt: 1,
    project: admission.project,
    expectedRev: 1,
    claimIdentity: randomUUID(),
    executorId: 'main',
    profileId: 'native-proof',
    branch: 'fixture/native',
    invocation: randomUUID(),
  };
  const enrollment = {
    admission,
    ref: 'tfc:native/native-proof:1',
    devId: 1,
    request,
    managerInvocation: manager.InvocationID,
    controllerUid: uids[0],
    runnerUid: uids[1],
    witnessUid: uids[2],
    witnessReadGid: gid,
  };
  fs.writeFileSync(root + '/enrollment.json', JSON.stringify(enrollment), { mode: 0o444 });
  liveService = spawn(
    '/usr/sbin/runuser',
    ['-u', users[2], '--', process.execPath, join(source, 'supervised-live-witness.mjs'), 'serve', id],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  liveService.stdout.on('data', (chunk) => {
    liveStdout = (liveStdout + chunk).slice(-16384);
  });
  liveService.stderr.on('data', (chunk) => {
    liveStderr = (liveStderr + chunk).slice(-16384);
  });
  const liveRead = (user) => as(user, [join(source, 'supervised-live-witness.mjs'), 'read', id]);
  for (let n = 0; n < 40 && !fs.existsSync(root + '/witness/live.sock'); n++)
    await new Promise((r) => setTimeout(r, 25));
  const live = capture('live-controller', liveRead(users[0]));
  assert.equal(live.status, 0, live.stderr);
  assert.deepEqual(JSON.parse(live.stdout).request, request);
  fs.writeFileSync(
    source + '/consumer.mjs',
    `import {createSupervisedLiveReader} from './supervised-live-witness.mjs';
import {registerTaskServiceAdmission} from './task-service-reconciliation.mjs';
import {loadSupervisedEnrollment} from './supervised-process-witness.mjs';
const id=process.argv[2];const {enrollment:e}=loadSupervisedEnrollment(id,'controller');let reads=0,inspections=0,records=0;
const live=createSupervisedLiveReader(id);
const result=await registerTaskServiceAdmission({readTrustedLaunch:async()=>{reads++;return live();},taskService:{inspectStart:async()=>{inspections++;const r=e.request;return {recoveryOnly:true,startReceipt:{schema:1,state:'current',holder:'ocworker',devId:e.devId,project:r.project,queueId:r.queueId,generation:r.generation,attempt:r.attempt,claimIdentity:r.claimIdentity,committedRev:r.expectedRev+1}};}},controller:{recordAdmission(spec){records++;if(spec.launch.invocation!==e.managerInvocation)throw Error('wrong manager');return {state:'admitted'};}}});
console.log(JSON.stringify({result,reads,inspections,records,receiptSource:'fixture-not-PackHTTP'}));
`,
    { mode: 0o644 },
  );
  const consumer = capture('native-register-admission', as(users[0], [source + '/consumer.mjs', id]));
  assert.equal(consumer.status, 0, consumer.stderr);
  assert.deepEqual(JSON.parse(consumer.stdout), {
    result: { state: 'admitted' },
    reads: 2,
    inspections: 1,
    records: 1,
    receiptSource: 'fixture-not-PackHTTP',
  });

  const collision = as(users[2], [join(source, 'supervised-live-witness.mjs'), 'serve', id]);
  capture('live-collision', collision);
  assert.notEqual(collision.status, 0);
  assert.equal(fs.lstatSync(root + '/witness/live.sock').nlink, 1);
  fs.writeFileSync(root + '/cancelled', 'fixture', { mode: 0o444 });
  assert.notEqual(capture('live-cancelled-running', liveRead(users[0])).status, 0);
  fs.unlinkSync(root + '/cancelled');
  const raw = (payload) =>
    as(users[0], [
      '--input-type=module',
      '-e',
      `import net from 'node:net';const c=net.createConnection(${JSON.stringify(root + '/witness/live.sock')});let data='';c.setTimeout(2000,()=>process.exit(2));c.on('error',()=>process.exit(3));c.on('connect',()=>c.write(${JSON.stringify(payload)}));c.on('data',d=>data+=d);c.on('end',()=>{console.log(data);});`,
    ]);
  const nonce = randomUUID();
  const valid = { protocol: 'ocw-live-witness/v1', id, nonce, op: 'live-launch' };
  const first = capture('native-nonce-first', raw(JSON.stringify(valid) + '\n'));
  assert.equal(first.status, 0, first.stderr);
  assert.ok(JSON.parse(first.stdout).frame);
  for (const [name, payload] of [
    ['nonce', JSON.stringify(valid) + '\n'],
    ['op', JSON.stringify({ ...valid, nonce: randomUUID(), op: 'stop' }) + '\n'],
    ['malformed', '{bad}\n'],
    ['cap', 'x'.repeat(600) + '\n'],
  ]) {
    const result = capture('reject-protocol-' + name, raw(payload));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).error, 'held');
  }

  assert.notEqual(capture('live-runner-denied', liveRead(users[1])).status, 0);
  const launch = capture('launch', cli('launch'));
  assert.equal(launch.status, 0, launch.stderr);
  const frame = JSON.parse(launch.stdout);
  assert.deepEqual(frame.request, request);
  assert.equal(frame.launch.invocation, manager.InvocationID);
  const historicalLaunch = capture('controller-launch', controller('launch'));
  assert.equal(historicalLaunch.status, 0, historicalLaunch.stderr);
  assert.deepEqual(JSON.parse(historicalLaunch.stdout).evidence, frame);
  const pending = capture('running', cli('terminal'));
  assert.equal(pending.status, 0, pending.stderr);
  assert.match(pending.stdout, /held-/);
  assert.equal(fs.existsSync(root + '/witness/terminal.json'), false);
  const check = (name, code, ok) => {
    const result = as(name, ['-e', code]);
    assert.equal(result.status === 0, ok, result.stderr);
  };
  check(users[0], `require('fs').readFileSync('${root}/witness/launch.json')`, true);
  check(users[0], `require('fs').writeFileSync('${root}/witness/unauthorized','x')`, false);
  for (const user of [users[1], users[2]])
    check(user, `require('fs').readFileSync('${root}/controller/fake-secret')`, false);
  check(users[1], `require('fs').readFileSync('${root}/witness/launch.json')`, false);
  check(users[1], `require('fs').writeFileSync('${root}/witness/unauthorized','x')`, false);
  fs.writeFileSync(root + '/cancelled', 'fixture', { mode: 0o444 });
  for (let n = 0; n < 250; n++) {
    if (run('/usr/bin/systemctl', ['show', '--value', '--property=SubState', unit]) === 'exited') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.notEqual(capture('live-after-exit', liveRead(users[0])).status, 0);
  const cancelled = capture('cancelled', cli('terminal'));
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.match(cancelled.stdout, /held-cancelled/);
  fs.unlinkSync(root + '/cancelled');
  const terminal = capture('terminal', cli('terminal'));
  assert.equal(terminal.status, 0, terminal.stderr);
  assert.equal(JSON.parse(terminal.stdout).phase, 'process-exited-success');
  const historicalTerminal = capture('controller-terminal', controller('terminal'));
  assert.equal(historicalTerminal.status, 0, historicalTerminal.stderr);
  assert.equal(JSON.parse(historicalTerminal.stdout).evidence.phase, 'process-exited-success');
  fs.writeFileSync(root + '/cancelled', 'fixture', { mode: 0o444 });
  const unsafe = capture('controller-cancelled', controller('terminal'));
  assert.equal(unsafe.status, 0, unsafe.stderr);
  assert.equal(JSON.parse(unsafe.stdout).evidence.phase, 'held-cancelled-unconfirmed');
  fs.unlinkSync(root + '/cancelled');
  const saved = root + '/witness/terminal.json';
  const receiptBytes = fs.readFileSync(saved);
  for (const [name, changed] of [
    ['manager', { ...enrollment, managerInvocation: 'f'.repeat(32) }],
    ['overflow', { ...enrollment, request: { ...request, expectedRev: Number.MAX_SAFE_INTEGER } }],
    ['scope', { ...enrollment, request: { ...request, attempt: 2 } }],
  ]) {
    fs.writeFileSync(root + '/enrollment.json', JSON.stringify(changed));
    assert.notEqual(capture('reject-' + name, controller('terminal')).status, 0);
    fs.writeFileSync(root + '/enrollment.json', JSON.stringify(enrollment));
  }

  fs.chmodSync(saved, 0o644);
  assert.notEqual(cli('readback').status, 0);
  fs.chmodSync(saved, 0o640);
  fs.linkSync(saved, saved + '.hard');
  assert.notEqual(cli('readback').status, 0);
  fs.unlinkSync(saved + '.hard');
  fs.renameSync(saved, saved + '.real');
  fs.symlinkSync(saved + '.real', saved);
  assert.notEqual(cli('readback').status, 0);
  fs.unlinkSync(saved);
  fs.renameSync(saved + '.real', saved);
  run('/usr/bin/systemctl', ['restart', '--no-block', unit]);
  await new Promise((r) => setTimeout(r, 200));
  assert.notEqual(cli('launch').status, 0);
  assert.notEqual(capture('live-replaced', liveRead(users[0])).status, 0);
  const restarted = capture('restart', cli('terminal'));
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(JSON.parse(restarted.stdout).phase, 'held-invocation');
  assert.deepEqual(fs.readFileSync(saved), receiptBytes);

  // Второй одноразовый unit сохраняет дочерний процесс после выхода основного.
  const childId = randomBytes(16).toString('hex');
  const childRoot = '/var/lib/ocw-supervised/' + childId;
  const childUnit = 'ocw-supervised-' + childId + '.service';
  const childUnitFile = '/run/systemd/system/' + childUnit;
  extraResources.push({ root: childRoot, unit: childUnit, file: childUnitFile });
  fs.mkdirSync(childRoot, { mode: 0o755 });
  fs.mkdirSync(childRoot + '/witness', { mode: 0o750 });
  fs.chownSync(childRoot + '/witness', uids[2], gid);
  fs.writeFileSync(
    source + '/descendant.mjs',
    "import {spawn} from 'node:child_process'; spawn('/usr/bin/sleep',['12'],{stdio:'ignore'}).unref(); setTimeout(()=>process.exit(0),4000);\n",
    { mode: 0o644 },
  );
  fs.writeFileSync(
    childUnitFile,
    `[Service]\nType=exec\nExitType=cgroup\nRemainAfterExit=yes\nUser=${uids[1]}\nDynamicUser=no\nExecStart=${process.execPath} ${source}/descendant.mjs\nNoNewPrivileges=yes\nKillMode=control-group\nPrivateNetwork=yes\nRuntimeMaxSec=20\n`,
  );
  run('/usr/bin/systemctl', ['daemon-reload']);
  run('/usr/bin/systemctl', ['start', childUnit]);
  const childManager = run('/usr/bin/systemctl', ['show', '--value', '--property=InvocationID', childUnit]);
  const childEnrollment = {
    ...enrollment,
    ref: 'sqlite:enrolled-' + childId,
    admission: { ...admission, id: childId },
    managerInvocation: childManager,
    request: { ...request, queueId: randomUUID(), claimIdentity: randomUUID(), invocation: randomUUID() },
  };
  fs.writeFileSync(childRoot + '/enrollment.json', JSON.stringify(childEnrollment), { mode: 0o444 });
  const childCli = (op) => as(users[2], [join(source, 'supervised-witness-cli.mjs'), op, childId]);
  const childLaunch = capture('descendant-launch', childCli('launch'));
  assert.equal(childLaunch.status, 0, childLaunch.stderr);
  await new Promise((r) => setTimeout(r, 4500));
  const childState = Object.fromEntries(
    run('/usr/bin/systemctl', ['show', '--property=MainPID,ExecMainCode,ExecMainStatus', childUnit])
      .split('\n')
      .map((line) => line.split('=')),
  );
  assert.equal(childState.MainPID, '0');
  assert.equal(childState.ExecMainCode, '1');
  assert.equal(childState.ExecMainStatus, '0');
  const childPending = capture('descendant-after-main-exit', childCli('terminal'));
  assert.equal(childPending.status, 0, childPending.stderr);
  assert.match(JSON.parse(childPending.stdout).phase, /^held-/);
  assert.equal(fs.existsSync(childRoot + '/witness/terminal.json'), false);
  const childEvents = fs.readFileSync('/sys/fs/cgroup/system.slice/' + childUnit + '/cgroup.events', 'utf8');
  assert.match(childEvents, /^populated 1$/m);

  fs.renameSync(root + '/witness/live.sock', root + '/witness/retired.sock');
  fs.writeFileSync(root + '/witness/live.sock', 'replacement sentinel', { mode: 0o600 });
  await stopLiveService(liveService);
  assert.equal(fs.readFileSync(root + '/witness/live.sock', 'utf8'), 'replacement sentinel');
  assert.ok(liveService.exitCode !== null || liveService.signalCode !== null);
  liveService = undefined;

  fs.writeFileSync(
    join(evidence, 'verdict.json'),
    JSON.stringify({
      passed: true,
      scope: 'disposable GH kernel process witness; no model, task write or effect authority',
    }),
  );
} finally {
  if (liveService) {
    try {
      await stopLiveService(liveService);
    } catch {
      // Только одноразовый UID этого job; отказ наблюдения не отменяет очистку остальных ресурсов.
      if (createdUsers.includes(users[2])) spawnSync('/usr/bin/pkill', ['-KILL', '-u', users[2]], { timeout: 10000 });
    }
  }
  for (const resource of extraResources) {
    spawnSync('/usr/bin/systemctl', ['stop', resource.unit], { timeout: 10000 });
    fs.rmSync(resource.file, { force: true });
    fs.rmSync(resource.root, { recursive: true, force: true });
  }
  spawnSync('/usr/bin/systemctl', ['stop', unit], { timeout: 10000 });
  fs.rmSync(unitFile, { force: true });
  spawnSync('/usr/bin/systemctl', ['daemon-reload'], { timeout: 10000 });
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(source, { recursive: true, force: true });
  if (parentCreated)
    try {
      fs.rmdirSync('/var/lib/ocw-supervised');
    } catch {}
  for (const name of createdUsers.reverse()) spawnSync('/usr/sbin/userdel', [name], { timeout: 10000 });
  if (groupCreated) spawnSync('/usr/sbin/groupdel', [group], { timeout: 10000 });
}
