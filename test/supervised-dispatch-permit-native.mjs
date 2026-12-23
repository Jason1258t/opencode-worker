// GH-only TLS fixture. Нормализованная квитанция синтетическая, не настоящий TaskService/Pack proof.
import { copyRuntimeDomains } from './native-runtime-copy.mjs';
import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, createHash, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { dispatchScopeHash, openSupervisedBroker, brokerSigningBytes } from '../supervised-broker.mjs';
if (
  process.platform !== 'linux' ||
  process.getuid() !== 0 ||
  process.env.GITHUB_ACTIONS !== 'true' ||
  process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
  fs.readFileSync('/proc/1/comm', 'utf8').trim() !== 'systemd'
)
  throw Error('Только disposable GH root TLS fixture');
const base = '/var/lib/ocw-supervised';
if (fs.existsSync(base)) throw Error('Чужой supervisor namespace');
const id = randomBytes(16).toString('hex'),
  root = join(base, id),
  source = '/opt/ocw-permit-fixture-' + id;
const evidence = resolve('native-permit-evidence');
fs.mkdirSync(evidence, { recursive: true });
const capture = (name, value) => {
  fs.writeFileSync(join(evidence, name + '.json'), JSON.stringify(value, null, 2));
  return value;
};
const tag = 'ocp' + id.slice(0, 8),
  users = ['c', 'r', 'w'].map((s) => tag + s),
  controlGroup = tag + 'g',
  witnessGroup = tag + 'wg';
const createdUsers = [],
  createdGroups = [];
const unit = 'ocw-supervised-' + id + '.service',
  unitPath = '/run/systemd/system/' + unit;
let unitCreated = false;
const run = (program, args) =>
  execFileSync(program, args, { encoding: 'utf8', timeout: 10000, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }).trim();
let server,
  createdBase = false,
  createdSource = false;
try {
  for (const name of [controlGroup, witnessGroup]) {
    run('/usr/sbin/groupadd', [name]);
    createdGroups.push(name);
  }
  for (const name of users) {
    run('/usr/sbin/useradd', ['--no-create-home', '--shell', '/usr/sbin/nologin', name]);
    createdUsers.push(name);
  }
  run('/usr/sbin/usermod', ['-a', '-G', controlGroup, users[0]]);
  for (const name of [users[0], users[2]]) run('/usr/sbin/usermod', ['-a', '-G', witnessGroup, name]);
  const uids = users.map((name) => Number(run('/usr/bin/id', ['-u', name]))),
    controlGid = Number(run('/usr/bin/getent', ['group', controlGroup]).split(':')[2]),
    witnessGid = Number(run('/usr/bin/getent', ['group', witnessGroup]).split(':')[2]);
  fs.mkdirSync(base, { mode: 0o755 });
  createdBase = true;
  fs.mkdirSync(root, { mode: 0o755 });
  fs.mkdirSync(source, { mode: 0o755 });
  createdSource = true;
  for (const file of [
    'supervised-dispatch-permit.mjs',
    'supervised-authority-transport.mjs',
    'supervised-broker.mjs',
    'supervised-process-witness.mjs',
    'supervised-task-authority-config.mjs',
    'supervised-reservation-observer.mjs',
    'protected-socket-publication.mjs',
  ])
    fs.copyFileSync(resolve(file), join(source, file));
  copyRuntimeDomains(source);
  execFileSync(
    '/usr/bin/openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=fixture-only',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      source + '/tls.key',
      '-out',
      source + '/tls.crt',
    ],
    { timeout: 10000, stdio: 'ignore' },
  );
  fs.chmodSync(source + '/tls.key', 0o600);
  fs.writeFileSync(source + '/server.json', JSON.stringify({ token: 'ocwu_' + 'a'.repeat(43), receipt: {}, ref: '' }), {
    mode: 0o600,
  });
  fs.writeFileSync(
    source + '/server.mjs',
    `import https from 'node:https';import fs from 'node:fs';import {isDeepStrictEqual} from 'node:util';const root=process.argv[2];const server=https.createServer({key:fs.readFileSync(root+'/tls.key'),cert:fs.readFileSync(root+'/tls.crt')},(req,res)=>{const cfg=JSON.parse(fs.readFileSync(root+'/server.json'));let chunks=[],size=0;req.on('data',d=>{size+=d.length;if(size>16384)req.destroy();else chunks.push(d);});req.on('end',()=>{let body;try{body=JSON.parse(Buffer.concat(chunks));}catch{res.writeHead(400);return res.end();}if(req.method!=='POST'||req.url!=='/task-authority/v1/tasks/'+encodeURIComponent(cfg.ref)+'/verified-consume-receipt'||req.headers['x-ocw-task-authority']!=='Bearer '+cfg.token||body.schema!==1||!isDeepStrictEqual(body.request,cfg.expectedRequest)){res.writeHead(403);return res.end();}const rawAuthority=[];for(let i=0;i<req.rawHeaders.length;i+=2)if(req.rawHeaders[i].toLowerCase()==='x-ocw-task-authority')rawAuthority.push(req.rawHeaders[i+1]);if(rawAuthority.length!==1||rawAuthority[0]!=='Bearer '+cfg.token){res.writeHead(400);return res.end();}fs.writeFileSync(root+'/wire.json',JSON.stringify({fixtureOnly:true,method:req.method,path:req.url,authorityHeader:rawAuthority[0],expectedAuthorityHeader:'Bearer '+cfg.token,body}));if(cfg.redirect){res.writeHead(302,{Location:'https://example.invalid/'});return res.end();}res.setHeader('Content-Type','application/json');res.end(JSON.stringify(cfg.receipt));});});server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));process.once('SIGTERM',()=>server.close());`,
    { mode: 0o644 },
  );
  server = spawn(process.execPath, [source + '/server.mjs', source], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '',
    err = '';
  server.stderr.on('data', (d) => (err = (err + d).slice(-4096)));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('TLS fixture readiness: ' + err)), 5000);
    server.stdout.on('data', (d) => {
      out += d;
      if (out.includes('\n')) {
        clearTimeout(timer);
        resolve(JSON.parse(out.trim()).port);
      }
    });
    server.once('exit', () => {
      clearTimeout(timer);
      reject(Error('TLS fixture exited: ' + err));
    });
  });
  const fixtureKey = generateKeyPairSync('ed25519');
  const pub = fixtureKey.publicKey;
  const unitText = `[Service]\nType=exec\nRemainAfterExit=yes\nUser=${uids[1]}\nDynamicUser=no\nRestart=no\nExecStart=/usr/bin/sleep 30\nNoNewPrivileges=yes\nPrivateNetwork=yes\nKillMode=control-group\nRuntimeMaxSec=40\n`;
  fs.writeFileSync(unitPath, unitText, { mode: 0o644, flag: 'wx' });
  unitCreated = true;
  run('/usr/bin/systemctl', ['daemon-reload']);
  const loaded = run('/usr/bin/systemctl', ['show', '--value', '--property=ExecStart', unit]);
  const commandPrefix = loaded.slice(0, loaded.indexOf(' ; start_time='));
  const der = pub.export({ format: 'der', type: 'spki' });
  const e = {
    admission: {
      id,
      project: 'tls-fixture',
      devId: 1,
      generation: 1,
      attempt: 1,
      version: 1,
      expiresAt: Date.now() + 120000,
    },
    ref: 'builtin:tls-fixture/one',
    devId: 1,
    request: {
      queueId: randomUUID(),
      generation: 1,
      attempt: 1,
      project: 'tls-fixture',
      expectedRev: 1,
      claimIdentity: randomUUID(),
      executorId: 'main',
      profileId: 'tls-fixture',
      branch: 'fixture/tls',
      invocation: randomUUID(),
      note: 'Синтетический audit TLS',
    },
    controllerUid: uids[0],
    runnerUid: uids[1],
    witnessUid: uids[2],
    witnessReadGid: witnessGid,
    supervisorControlGid: controlGid,
    unitSha256: createHash('sha256').update(unitText).digest('hex'),
    unitCommandSha256: createHash('sha256').update(commandPrefix).digest('hex'),
    supervisorControlPublicKey: pub.export({ format: 'pem', type: 'spki' }),
    taskServiceOrigin: 'https://127.0.0.1:' + port,
    taskServiceStateVersion: 7,
  };
  const normalized = {
    schema: 1,
    protocol: 'task-authority/v1',
    kind: 'consumed',
    taskRef: e.ref,
    taskId: e.devId,
    verifiedRequest: e.request,
    stateVersion: 7,
    controllerSpkiDerBase64: der.toString('base64'),
    controllerSpkiSha256: createHash('sha256').update(der).digest('hex'),
    canonicalProofSha256: createHash('sha256')
      .update(JSON.stringify({ fixtureOnly: true, taskId: e.devId, proof: 'synthetic' }))
      .digest('hex'),
    canonicalReceiptSha256: createHash('sha256')
      .update(
        JSON.stringify({
          fixtureOnly: true,
          taskRef: e.ref,
          taskId: e.devId,
          verifiedRequest: e.request,
          stateVersion: 7,
        }),
      )
      .digest('hex'),
  };
  let config = { token: 'ocwu_' + 'a'.repeat(43), ref: e.ref, expectedRequest: e.request, receipt: normalized };
  const saveConfig = () => fs.writeFileSync(source + '/server.json', JSON.stringify(config));
  saveConfig();
  fs.writeFileSync(root + '/dispatch-enrollment.json', JSON.stringify(e), { mode: 0o444 });
  fs.mkdirSync(root + '/authority', { mode: 0o700 });
  fs.writeFileSync(root + '/authority/client.json', JSON.stringify({ schema: 1, token: config.token }), {
    mode: 0o600,
  });
  fs.copyFileSync(source + '/tls.crt', root + '/authority/ca.pem');
  fs.chmodSync(root + '/authority/ca.pem', 0o444);
  fs.mkdirSync(root + '/supervisor', { mode: 0o750 });
  fs.chownSync(root + '/supervisor', 0, e.supervisorControlGid);
  // Положительный reserve проходит настоящий broker API/schema/constraints; физический start не вызывается.
  const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const envelope = (op, mode = null) => {
    const value = {
      protocol: 'ocw-supervisor/v1',
      id,
      scopeHash: dispatchScopeHash(e),
      boot,
      nonce: randomUUID(),
      op,
      mode,
      expiresAt: Date.now() + 15000,
    };
    value.signature = sign(null, brokerSigningBytes(id, value), fixtureKey.privateKey).toString('base64');
    return value;
  };
  const broker = openSupervisedBroker(id);
  let reserved;
  try {
    capture('actual-broker-mode', broker.handle(envelope('mode', 'normal')));
    const deadline = Date.now() + 5000;
    for (let attempt = 1; attempt <= 5 && Date.now() < deadline; attempt++) {
      try {
        reserved = capture('actual-broker-reserve-' + attempt, broker.handle(envelope('reserve')));
        if (reserved.state === 'reserved') break;
      } catch (error) {
        const check = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
        let snapshot;
        try {
          snapshot = {
            row: check.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(id),
            lane: check.prepare('SELECT * FROM broker_lane WHERE runner=?').get(e.runnerUid),
            grant: check.prepare('SELECT * FROM broker_grant WHERE owner=?').get(id),
            profile: check.prepare('SELECT * FROM broker_profile WHERE id=?').get(id),
            mode: check.prepare('SELECT * FROM broker_mode WHERE id=?').get(id),
            journal: check.prepare('SELECT seq,state FROM broker_journal WHERE id=? ORDER BY seq').all(id),
          };
        } finally {
          check.close();
        }
        capture('actual-reserve-rejected-' + attempt, { fixtureOnly: true, error: error.code ?? 'held', snapshot });
        if (
          snapshot.profile?.scopeHash !== dispatchScopeHash(e) ||
          snapshot.mode?.value !== 'normal' ||
          (snapshot.lane && snapshot.lane.id !== id) ||
          (snapshot.grant &&
            (snapshot.grant.owner !== id ||
              snapshot.grant.claim !== e.request.claimIdentity ||
              snapshot.grant.invocation !== e.request.invocation))
        )
          throw error;
        if (
          snapshot.journal.some((row) => ['dispatch-unknown', 'dispatched'].includes(row.state)) ||
          (snapshot.row &&
            !(
              snapshot.row.state === 'reserved' &&
              snapshot.row.scope === JSON.stringify(e) &&
              snapshot.row.boot === boot &&
              snapshot.row.manager === null &&
              snapshot.row.pid === null &&
              snapshot.row.stop_ack === 0
            ))
        )
          throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(50, deadline - Date.now()))));
    }
    assert.equal(reserved?.state, 'reserved');
  } finally {
    broker.close();
  }
  const initialKernel = run('/usr/bin/systemctl', [
    'show',
    '--all',
    '--property=MainPID,InvocationID,ExecMainStartTimestampMonotonic,ActiveState,SubState',
    unit,
  ]);
  capture('physical-starts-before-prepare', { fixtureOnly: true, stdout: initialKernel });
  assert.match(initialKernel, /^MainPID=0$/m);
  assert.match(initialKernel, /^ExecMainStartTimestampMonotonic=0$/m);
  const prepare = (env = process.env) =>
    spawnSync(process.execPath, [source + '/supervised-dispatch-permit.mjs', 'prepare', id], {
      encoding: 'utf8',
      timeout: 10000,
      env,
    });
  const concurrent = () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [source + '/supervised-dispatch-permit.mjs', 'prepare', id], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '',
        stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.once('exit', (status, signal) => {
        clearTimeout(timer);
        resolve({ status, signal, stdout, stderr });
      });
    });
  const initialReplies = capture('tls-concurrent-first-prepare', await Promise.all([concurrent(), concurrent()]));
  // Проигравший процесс вправе hold на кратком nlink=2; опубликованные файлы не ослабляются.
  const success = initialReplies.find((reply) => reply.status === 0 && JSON.parse(reply.stdout).state === 'prepared');
  assert.ok(success, 'Нет prepared ответа; см. tls-concurrent-first-prepare');
  capture('tls-prepare', success);
  const wire = JSON.parse(fs.readFileSync(source + '/wire.json', 'utf8'));
  capture('tls-wire-contract', wire);
  assert.equal(wire.authorityHeader, 'Bearer ' + config.token);
  assert.equal(wire.expectedAuthorityHeader, wire.authorityHeader);
  assert.equal(wire.method, 'POST');
  assert.equal(wire.path, '/task-authority/v1/tasks/' + encodeURIComponent(e.ref) + '/verified-consume-receipt');
  assert.deepEqual(wire.body, { schema: 1, request: e.request });

  const cache = root + '/authority/verified-consume-receipt.json',
    permit = root + '/supervisor/dispatch-permit.json';
  const cacheBytes = fs.readFileSync(cache),
    permitBytes = fs.readFileSync(permit),
    cacheStat = fs.statSync(cache),
    permitStat = fs.statSync(permit);
  assert.equal(cacheStat.mode & 0o7777, 0o600);
  assert.equal(permitStat.mode & 0o7777, 0o444);
  const replay = capture('tls-replay', prepare());
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).state, 'already-prepared');
  assert.equal(fs.statSync(cache).ino, cacheStat.ino);
  assert.equal(fs.statSync(permit).ino, permitStat.ino);
  fs.renameSync(root + '/authority/ca.pem', root + '/authority/ca.saved');
  assert.notEqual(
    capture('tls-untrusted-owner-ca-denied', prepare({ ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '0' })).status,
    0,
  );
  fs.renameSync(root + '/authority/ca.saved', root + '/authority/ca.pem');
  for (const [name, patch] of [
    ['version', { stateVersion: 8 }],
    ['task-id', { taskId: 2 }],
    ['request-note', { verifiedRequest: { ...e.request, note: 'Другой аудит' } }],
    ['hash', { canonicalReceiptSha256: 'bad' }],
    ['extra', { extra: true }],
  ]) {
    config = { ...config, receipt: { ...normalized, ...patch } };
    saveConfig();
    assert.notEqual(capture('reject-' + name, prepare()).status, 0);
  }
  config = { ...config, receipt: normalized, redirect: true };
  saveConfig();
  assert.notEqual(capture('redirect-denied', prepare()).status, 0);
  config = { ...config, redirect: false };
  saveConfig();
  fs.chmodSync(cache, 0o644);
  assert.notEqual(capture('cache-mode-denied', prepare()).status, 0);
  fs.chmodSync(cache, 0o600);
  fs.linkSync(cache, cache + '.hard');
  assert.notEqual(capture('cache-hardlink-denied', prepare()).status, 0);
  fs.unlinkSync(cache + '.hard');
  fs.renameSync(cache, cache + '.real');
  fs.symlinkSync(cache + '.real', cache);
  assert.notEqual(capture('cache-symlink-denied', prepare()).status, 0);
  fs.unlinkSync(cache);
  fs.renameSync(cache + '.real', cache);
  config = { ...config, token: 'ocwu_' + 'b'.repeat(43) };
  saveConfig();
  fs.writeFileSync(root + '/authority/client.json', JSON.stringify({ schema: 1, token: config.token }));
  const rotated = capture('credential-rotation', prepare());
  assert.equal(rotated.status, 0, rotated.stderr);
  assert.equal(JSON.parse(rotated.stdout).scopeHash, dispatchScopeHash(e));
  // Только negative corruption fixture после настоящего reserve; authority не копируется и не запускается.
  const stateDb = new DatabaseSync(base + '/supervisor.db');
  try {
    for (const state of ['dispatch-unknown', 'released']) {
      stateDb.prepare('UPDATE broker_dispatch SET state=? WHERE id=?').run(state, id);
      assert.notEqual(capture('state-' + state + '-denied', prepare()).status, 0);
    }
    stateDb.prepare("UPDATE broker_dispatch SET state='reserved' WHERE id=?").run(id);
    stateDb.prepare("UPDATE broker_mode SET value='hold' WHERE id=?").run(id);
    assert.notEqual(capture('mode-hold-denied', prepare()).status, 0);
    stateDb.prepare("UPDATE broker_mode SET value='normal' WHERE id=?").run(id);
  } finally {
    stateDb.close();
  }
  fs.writeFileSync(root + '/cancelled', 'fixture', { mode: 0o444 });
  assert.notEqual(capture('cancelled-denied', prepare()).status, 0);
  fs.unlinkSync(root + '/cancelled');
  assert.deepEqual(fs.readFileSync(cache), cacheBytes);
  assert.deepEqual(fs.readFileSync(permit), permitBytes);
  const unchanged = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    assert.equal(unchanged.prepare('SELECT state FROM broker_dispatch WHERE id=?').get(id).state, 'reserved');
    assert.equal(unchanged.prepare('SELECT manager FROM broker_dispatch WHERE id=?').get(id).manager, null);
  } finally {
    unchanged.close();
  }
  const finalKernel = run('/usr/bin/systemctl', [
    'show',
    '--all',
    '--property=MainPID,InvocationID,ExecMainStartTimestampMonotonic,ActiveState,SubState',
    unit,
  ]);
  capture('physical-starts-after-prepare', { fixtureOnly: true, stdout: finalKernel });
  assert.match(finalKernel, /^MainPID=0$/m);
  assert.match(finalKernel, /^ExecMainStartTimestampMonotonic=0$/m);
  capture('verdict', {
    passed: true,
    scope:
      'actual local TLS prepare/cache/NOREPLACE; fixture-not-TaskServiceHTTP, no canonical source proof or kernel dispatch/model/task effects',
  });
} finally {
  if (unitCreated) {
    capture(
      'finally-owned-unit',
      spawnSync(
        '/usr/bin/systemctl',
        ['show', '--all', '--property=MainPID,InvocationID,ExecMainStartTimestampMonotonic,ActiveState,SubState', unit],
        { encoding: 'utf8', timeout: 2000 },
      ),
    );
  }
  if (server && server.exitCode === null && server.signalCode === null)
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        server.kill('SIGKILL');
        resolve();
      }, 5000);
      server.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      server.kill('SIGTERM');
    });
  if (unitCreated) {
    fs.rmSync(unitPath, { force: true });
    spawnSync('/usr/bin/systemctl', ['daemon-reload'], { timeout: 10000 });
  }
  if (createdBase) fs.rmSync(base, { recursive: true, force: true });
  if (createdSource) fs.rmSync(source, { recursive: true, force: true });
  for (const name of createdUsers.reverse()) spawnSync('/usr/sbin/userdel', [name], { timeout: 10000 });
  for (const name of createdGroups.reverse()) spawnSync('/usr/sbin/groupdel', [name], { timeout: 10000 });
}
