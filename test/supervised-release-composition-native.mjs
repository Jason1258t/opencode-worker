// GH-only actual HTTP composition. Подписи/исключение fixture не подтверждают production custody/lock.
import { copyRuntimeDomains } from './native-runtime-copy.mjs';
import * as fs from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { fork, execFileSync, spawnSync, spawn } from 'node:child_process';
import https from 'node:https';
import http from 'node:http';
import { generateKeyPairSync, randomUUID, randomBytes, createHash, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { openSupervisedBroker, brokerSigningBytes, dispatchScopeHash } from '../supervised-broker.mjs';
import { prepareDispatchPermit, validateAuthorityClientConfig } from '../supervised-dispatch-permit.mjs';
import { prepareReleasePermit } from '../supervised-release-permit.mjs';
import { enrollModelGate, modelGateRelay } from '../supervised-model-gate.mjs';
import { currentRunner, gateReport } from '../supervised-gate-service.mjs';
import { reservationSnapshot } from '../supervised-reservation-observer.mjs';
if (
  process.platform !== 'linux' ||
  process.getuid() !== 0 ||
  process.env.GITHUB_ACTIONS !== 'true' ||
  process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
  fs.readFileSync('/proc/1/comm', 'utf8').trim() !== 'systemd'
)
  throw Error('Только disposable GH root systemd composition');
const [serverArg, serverSha, closureKind, ...extra] = process.argv.slice(2);
if (
  extra.length ||
  !isAbsolute(serverArg ?? '') ||
  !/^[a-f0-9]{40}$/.test(serverSha ?? '') ||
  !['stopped', 'terminal'].includes(closureKind)
)
  throw Error('Нужны exact server checkout и полный SHA');
const serverRepo = fs.realpathSync(serverArg);
const run = (program, args) =>
  execFileSync(program, args, {
    encoding: 'utf8',
    timeout: 15000,
    env: { PATH: process.env.PATH, LC_ALL: 'C' },
  }).trim();
assert.equal(run('/usr/bin/git', ['-C', serverRepo, 'rev-parse', 'HEAD']), serverSha);
assert.equal(run('/usr/bin/git', ['-C', serverRepo, 'status', '--porcelain']), '');
const base = '/var/lib/ocw-supervised';
if (fs.existsSync(base)) throw Error('Чужой supervisor namespace');
const id = randomBytes(16).toString('hex'),
  root = join(base, id),
  source = '/opt/ocw-release-composition-fixture-' + id,
  unit = 'ocw-supervised-' + id + '.service',
  unitPath = '/run/systemd/system/' + unit;
const tag = 'ocr' + id.slice(0, 8),
  users = ['c', 'r', 'w'].map((x) => tag + x),
  groups = [tag + 'g', tag + 'wg'];
const createdUsers = [],
  createdGroups = [];
const evidence = resolve('native-release-composition-evidence-' + closureKind);
fs.mkdirSync(evidence, { recursive: true });
const capture = (name, value) => fs.writeFileSync(join(evidence, name + '.json'), JSON.stringify(value, null, 2));
let child,
  liveService,
  relay,
  modelRelay,
  modelDb,
  modelUpstream,
  restoreModelTransport,
  namespaceCreated = false,
  sourceCreated = false,
  unitCreated = false,
  childClosed = false;
const messages = [],
  pending = [];
let childOut = '',
  childErr = '';
const waitMessage = (predicate, timeout = 60000) => {
  const index = messages.findIndex(predicate);
  if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
  return new Promise((resolve, reject) => {
    const item = {
      predicate,
      resolve: (value) => {
        clearTimeout(item.timer);
        resolve(value);
      },
      reject,
    };
    item.timer = setTimeout(() => {
      pending.splice(pending.indexOf(item), 1);
      reject(Error('Composition IPC timeout'));
    }, timeout);
    pending.push(item);
  });
};
const command = async (name) => {
  const commandId = name + '-' + randomBytes(8).toString('hex');
  const reply = waitMessage((x) => x.id === commandId, 15000);
  child.send({ protocol: 'task-authority-composition/v1', id: commandId, command: name });
  return reply;
};
const sanitize = (text) => text.replace(/ocwu_[A-Za-z0-9_-]{43}/g, '<private-fixture-credential>');
const waitExit = (processChild, timeout = 20000) =>
  new Promise((resolve, reject) => {
    if (processChild.exitCode !== null || processChild.signalCode !== null) return resolve();
    const timer = setTimeout(() => {
      processChild.off('exit', exited);
      reject(Error('Disposable child exit timeout'));
    }, timeout);
    function exited() {
      clearTimeout(timer);
      resolve();
    }
    processChild.once('exit', exited);
  });

try {
  for (const name of groups) {
    run('/usr/sbin/groupadd', [name]);
    createdGroups.push(name);
  }
  for (const name of users) {
    run('/usr/sbin/useradd', ['--no-create-home', '--shell', '/usr/sbin/nologin', name]);
    createdUsers.push(name);
  }
  run('/usr/sbin/usermod', ['-a', '-G', groups[0], users[0]]);
  for (const name of [users[0], users[2]]) run('/usr/sbin/usermod', ['-a', '-G', groups[1], name]);
  const uids = users.map((name) => Number(run('/usr/bin/id', ['-u', name]))),
    gids = groups.map((name) => Number(run('/usr/bin/getent', ['group', name]).split(':')[2]));
  fs.mkdirSync(base, { mode: 0o755 });
  namespaceCreated = true;
  fs.mkdirSync(root, { mode: 0o755 });
  fs.mkdirSync(source, { mode: 0o755 });
  sourceCreated = true;
  const fixtureKey = generateKeyPairSync('ed25519'),
    keyFile = root + '/fixture-controller.pem';
  fs.writeFileSync(keyFile, fixtureKey.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const readyPromise = waitMessage((x) => x.type === 'ready');
  child = fork(join(serverRepo, 'test/task-authority-composition-cli.mjs'), [], {
    cwd: serverRepo,
    execArgv: [],
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTIONS: 'true',
      RUNNER_ENVIRONMENT: 'github-hosted',
      OCW_AUTHORITY_COMPOSITION: 'disposable-v1',
      OCW_AUTHORITY_FIXTURE_CONTROLLER_KEY_FILE: keyFile,
      OCW_AUTHORITY_FIXTURE_CLOSURE_KIND: closureKind,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  for (const [stream, name] of [
    [child.stdout, 'out'],
    [child.stderr, 'err'],
  ])
    stream.on('data', (bytes) => {
      if (name === 'out') childOut = (childOut + bytes).slice(-32768);
      else childErr = (childErr + bytes).slice(-32768);
    });
  child.on('message', (message) => {
    if (message?.protocol !== 'task-authority-composition/v1') return child.kill('SIGTERM');
    if (message.type === 'closed') childClosed = message.clean === true;
    const index = pending.findIndex((item) => item.predicate(message));
    if (index >= 0) pending.splice(index, 1)[0].resolve(message);
    else messages.push(message);
  });
  child.once('exit', () => {
    for (const item of pending.splice(0)) {
      clearTimeout(item.timer);
      item.reject(Error('Composition exited before expected IPC message'));
    }
  });
  const ready = await readyPromise;
  assert.equal(ready.closureKind, closureKind);
  assert.match(ready.completionId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.equal(ready.fixtureOnly, true);
  assert.equal(ready.authorityReadPerformed, false);
  assert.ok(Number.isSafeInteger(ready.taskId) && ready.taskId > 0);
  assert.ok(Number.isSafeInteger(ready.stateVersion) && ready.stateVersion > 0);
  assert.equal(
    ready.controllerSpkiDerBase64,
    fixtureKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  );
  const upstreamOrigin = new URL(ready.origin);
  assert.equal(upstreamOrigin.protocol, 'http:');
  assert.equal(upstreamOrigin.hostname, '127.0.0.1');
  assert.equal(upstreamOrigin.origin, ready.origin);
  const credentialFd = fs.openSync(
    ready.clientFile,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  let credential;
  try {
    const st = fs.fstatSync(credentialFd);
    assert.ok(st.isFile() && st.uid === 0 && st.nlink === 1 && (st.mode & 0o7777) === 0o600 && st.size <= 8192);
    credential = validateAuthorityClientConfig(JSON.parse(fs.readFileSync(credentialFd, 'utf8')));
  } finally {
    fs.closeSync(credentialFd);
  }
  capture('pinned-before-authority-read', {
    serverSha,
    protocol: ready.protocol,
    ref: ready.ref,
    taskId: ready.taskId,
    request: ready.request,
    controllerSpkiDerBase64: ready.controllerSpkiDerBase64,
    stateVersion: ready.stateVersion,
    origin: ready.origin,
    fixtureOnly: true,
    authorityReadPerformed: false,
    closureKind,
    completionId: ready.completionId,
  });
  run('/usr/bin/openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=fixture-composition',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-keyout',
    source + '/tls.key',
    '-out',
    source + '/tls.crt',
  ]);
  fs.chmodSync(source + '/tls.key', 0o600);
  const paths = ['verified-consume-receipt', 'verified-closure-receipt'].map(
    (suffix) => '/task-authority/v1/tasks/' + encodeURIComponent(ready.ref) + '/' + suffix,
  );
  const wires = [];
  relay = https.createServer(
    { key: fs.readFileSync(source + '/tls.key'), cert: fs.readFileSync(source + '/tls.crt') },
    (req, res) => {
      const authority = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        if (req.rawHeaders[i].toLowerCase() === 'x-ocw-task-authority') authority.push(req.rawHeaders[i + 1]);
      if (
        req.method !== 'POST' ||
        !paths.includes(req.url) ||
        authority.length !== 1 ||
        authority[0] !== 'Bearer ' + credential.token
      ) {
        res.writeHead(403);
        return res.end();
      }
      const record = {
        method: req.method,
        path: req.url,
        authorityHeaderMatches: true,
        requestChunks: [],
        responseChunks: [],
      };
      wires.push(record);
      const upstream = http.request(
        new URL(req.url, upstreamOrigin),
        { method: req.method, headers: req.rawHeaders, agent: false },
        (response) => {
          record.status = response.statusCode;
          res.writeHead(response.statusCode, response.rawHeaders);
          let responseSize = 0;
          response.on('data', (chunk) => {
            responseSize += chunk.length;
            if (responseSize > 16384) {
              response.destroy();
              res.destroy();
            } else record.responseChunks.push(chunk);
          });
          response.on('error', () => res.destroy());
          response.pipe(res);
        },
      );
      const deadline = setTimeout(() => upstream.destroy(), 5000);
      res.once('close', () => clearTimeout(deadline));
      upstream.on('error', () => res.destroy());
      let bytes = 0;
      req.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 16384) {
          req.destroy();
          upstream.destroy();
        } else record.requestChunks.push(chunk);
      });
      req.on('error', () => upstream.destroy());
      req.pipe(upstream);
    },
  );
  await new Promise((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(0, '127.0.0.1', resolve);
  });
  const fixtureExecutor = ready.request.executorId;
  assert.ok(['main', 'freellmapi'].includes(fixtureExecutor));
  const fixtureProvider = fixtureExecutor === 'main' ? 'nvidia' : 'freellmapi';
  const fixtureModel = fixtureExecutor === 'main' ? 'fixture/lifecycle-model' : 'auto:ocw-groq';
  const fixtureInference = 'fixture-local-inference-' + randomBytes(16).toString('hex');
  const modelProofDir = join(source, 'model-proof');
  fs.mkdirSync(modelProofDir, { mode: 0o700 });
  const runnerGid = Number(run('/usr/bin/id', ['-g', users[1]]));
  fs.chownSync(modelProofDir, uids[1], runnerGid);
  const modelRunner =
    closureKind === 'terminal'
      ? `
    while(!fs.existsSync(${JSON.stringify(source + '/model-go')})){if(Date.now()>end)process.exit(3);await new Promise(r=>setTimeout(r,25));}
    const result=await new Promise((resolve,reject)=>{
      const req=http.request({socketPath:${JSON.stringify(source + '/model.sock')},path:'/v1/chat/completions',method:'POST',agent:false,headers:{authorization:'Bearer '+${JSON.stringify(fixtureInference)},'content-type':'application/json'}},async(res)=>{
        const body=Buffer.concat(await Array.fromAsync(res)).toString();resolve({status:res.statusCode,body});
      });req.on('error',reject);req.end(JSON.stringify({model:${JSON.stringify(fixtureModel)},messages:[{role:'user',content:'synthetic native fixture'}],max_tokens:256,stream:false}));
    });
    if(result.status!==200||!result.body.includes('fixture-model-ok'))process.exit(4);
    fs.writeFileSync(${JSON.stringify(join(modelProofDir, 'result.json'))},JSON.stringify({status:result.status,synthetic:true}),{flag:'wx',mode:0o600});
  `
      : '';
  fs.writeFileSync(
    source + '/barrier.mjs',
    `import fs from 'node:fs';import http from 'node:http';\nconst end=Date.now()+45000;\n${modelRunner}\nwhile(!fs.existsSync(${JSON.stringify(source + '/main-release')})){if(Date.now()>end)process.exit(2);await new Promise(r=>setTimeout(r,25));}\n`,
    { mode: 0o444, flag: 'wx' },
  );
  const unitText = `[Service]\nType=exec\nRemainAfterExit=yes\nUser=${uids[1]}\nDynamicUser=no\nRestart=no\nExecStart=${process.execPath} ${source}/barrier.mjs\nNoNewPrivileges=yes\nPrivateNetwork=yes\nKillMode=control-group\nRuntimeMaxSec=55\n`;
  fs.writeFileSync(unitPath, unitText, { mode: 0o644, flag: 'wx' });
  unitCreated = true;
  run('/usr/bin/systemctl', ['daemon-reload']);
  const loaded = run('/usr/bin/systemctl', ['show', '--value', '--property=ExecStart', unit]);
  const request = structuredClone(ready.request);
  const e = {
    admission: {
      id,
      project: request.project,
      devId: ready.taskId,
      generation: request.generation,
      attempt: request.attempt,
      version: 1,
      expiresAt: Date.now() + 120000,
    },
    ref: ready.ref,
    devId: ready.taskId,
    request,
    controllerUid: uids[0],
    runnerUid: uids[1],
    witnessUid: uids[2],
    witnessReadGid: gids[1],
    supervisorControlGid: gids[0],
    unitSha256: createHash('sha256').update(unitText).digest('hex'),
    unitCommandSha256: createHash('sha256')
      .update(loaded.slice(0, loaded.indexOf(' ; start_time=')))
      .digest('hex'),
    supervisorControlPublicKey: fixtureKey.publicKey.export({ format: 'pem', type: 'spki' }),
    taskServiceOrigin: 'https://127.0.0.1:' + relay.address().port,
    taskServiceStateVersion: ready.stateVersion,
  };
  fs.writeFileSync(root + '/dispatch-enrollment.json', JSON.stringify(e), { mode: 0o444 });
  fs.mkdirSync(root + '/authority', { mode: 0o700 });
  fs.writeFileSync(root + '/authority/client.json', JSON.stringify(credential), { mode: 0o600 });
  fs.copyFileSync(source + '/tls.crt', root + '/authority/ca.pem');
  fs.chmodSync(root + '/authority/ca.pem', 0o444);
  fs.mkdirSync(root + '/supervisor', { mode: 0o750 });
  fs.chownSync(root + '/supervisor', 0, gids[0]);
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
  try {
    capture('broker-mode', broker.handle(envelope('mode', 'normal')));
    let reserved;
    const deadline = Date.now() + 5000;
    for (let attempt = 0; attempt < 5 && Date.now() < deadline; attempt++) {
      try {
        reserved = broker.handle(envelope('reserve'));
        if (reserved.state === 'reserved') break;
      } catch (error) {
        const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
        try {
          const row = db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(id);
          const starts = db
            .prepare("SELECT count(*) AS n FROM broker_journal WHERE id=? AND state='dispatch-unknown'")
            .get(id).n;
          capture('reserve-rejection-' + attempt, { fixtureOnly: true, error: error.code ?? 'held', row, starts });
          if (
            starts ||
            (row &&
              !(
                row.state === 'reserved' &&
                row.scope === JSON.stringify(e) &&
                row.boot === boot &&
                row.manager === null &&
                row.pid === null
              ))
          )
            throw error;
        } finally {
          db.close();
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(reserved?.state, 'reserved');
    capture('actual-root-reservation', reserved);
  } finally {
    broker.close();
  }
  const witnessDir = root + '/witness';
  fs.mkdirSync(witnessDir, { mode: 0o750 });
  fs.chownSync(witnessDir, uids[2], gids[1]);
  for (const name of [
    'supervised-process-witness.mjs',
    'supervised-task-authority-config.mjs',
    'supervised-witness-cli.mjs',
    'supervised-live-witness.mjs',
    'supervised-evidence.mjs',
    'protected-socket-publication.mjs',
  ])
    fs.copyFileSync(new URL('../' + name, import.meta.url), source + '/' + name);
  copyRuntimeDomains(source);
  const as = (user, args) => {
    const result = spawnSync('/usr/sbin/runuser', ['-u', user, '--', process.execPath, ...args], {
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(
      result.status,
      0,
      JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr }),
    );
    return JSON.parse(result.stdout);
  };
  const stateBroker = openSupervisedBroker(id);
  let managerInvocation = null,
    dispatchPermitBytes;
  try {
    if (closureKind === 'stopped') {
      const stopped = stateBroker.handle(envelope('stop'));
      capture('root-reserved-cancellation', stopped);
      assert.equal(stopped.state, 'cancelled-reserved-held');
      assert.equal(stopped.neverDispatched, true);
    } else {
      // The physical unit is network-isolated and only reaches the synthetic
      // fixture over its exact local model socket. The real relay still checks
      // independent observed manager/PID/UID/cgroup identity before arming.
      let liveRegistration = null,
        upstreamHits = 0;
      const modelDescriptor = {
        executorId: fixtureExecutor,
        profileId: 'bounded-docs-review-v1',
        model: fixtureProvider + '/' + fixtureModel,
        transport: 'opencode',
      };
      const modelPolicy = {
        ...modelDescriptor,
        scopeDigest: 'b'.repeat(64),
        ok: true,
        reserveTokens: 15000,
        budgetBasis: fixtureProvider === 'nvidia' ? 'owner-unlimited' : 'owner-task-budget',
        expiresAt: e.admission.expiresAt,
      };
      const route = {
        profile: fixtureModel,
        provider: 'groq',
        model: 'fixture-model',
        keyRecord: 'fixture',
        freeOnly: true,
        fallback: false,
        retries: 0,
        expiresAt: e.admission.expiresAt,
      };
      const modelOptions = {
        scopeHash: dispatchScopeHash(e),
        descriptor: modelDescriptor,
        policy: modelPolicy,
        credential: 'synthetic-upstream-credential-only',
        sessionHash: createHash('sha256').update(fixtureInference).digest('hex'),
        verifyRoute: () => route,
        verifyLive: () => {
          if (!liveRegistration) return false;
          const state = Object.fromEntries(
            run('/usr/bin/systemctl', [
              'show',
              '--no-pager',
              '-p',
              'ControlGroup,ActiveState,SubState,InvocationID,MainPID,User',
              unit,
            ])
              .split('\n')
              .map((l) => l.split('=')),
          );
          try {
            return currentRunner(
              id,
              e,
              liveRegistration,
              state,
              fs.readFileSync('/proc/' + liveRegistration.pid + '/status', 'utf8'),
              fs.readFileSync('/proc/' + liveRegistration.pid + '/cgroup', 'utf8'),
            );
          } catch {
            return false;
          }
        },
      };
      modelDb = new DatabaseSync(join(source, 'model-calls.db'));
      enrollModelGate(modelDb, modelOptions, fixtureProvider === 'nvidia' ? null : route);
      assert.equal(modelDb.prepare('select expires_at from bounded_call_budget').get().expires_at, 0);
      modelUpstream = http.createServer(async (req, res) => {
        const value = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        assert.equal(value.model, fixtureModel);
        assert.equal(value.max_tokens, 256);
        assert.equal(req.headers.authorization, 'Bearer synthetic-upstream-credential-only');
        upstreamHits++;
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(
            JSON.stringify({
              choices: [{ message: { content: 'fixture-model-ok' }, finish_reason: 'stop' }],
              usage: { total_tokens: 5 },
            }),
          );
      });
      await new Promise((resolve, reject) => {
        modelUpstream.once('error', reject);
        modelUpstream.listen(0, '127.0.0.1', resolve);
      });
      const transport = fixtureProvider === 'nvidia' ? https : http,
        originalRequest = transport.request,
        localRequest = http.request;
      transport.request = function (url, options, callback) {
        const address = url instanceof URL ? url : null;
        const expected =
          fixtureProvider === 'nvidia'
            ? 'https://integrate.api.nvidia.com/v1/chat/completions'
            : 'http://127.0.0.1:3001/v1/chat/completions';
        if (address?.href === expected)
          return localRequest.call(
            http,
            'http://127.0.0.1:' + modelUpstream.address().port,
            { ...options, agent: false },
            callback,
          );
        return originalRequest.apply(this, arguments);
      };
      restoreModelTransport = () => {
        transport.request = originalRequest;
        restoreModelTransport = null;
      };
      modelRelay = modelGateRelay({ ...modelOptions, db: modelDb });
      await new Promise((resolve, reject) => {
        modelRelay.server.once('error', reject);
        modelRelay.server.listen(join(source, 'model.sock'), resolve);
      });
      fs.chownSync(join(source, 'model.sock'), 0, runnerGid);
      fs.chmodSync(join(source, 'model.sock'), 0o660);
      capture('physical-model-budget-unarmed', { fixtureOnly: true, expiresAt: 0, actualCalls: 0 });
      const prepared = await prepareDispatchPermit(id);
      capture('actual-consume-permit', prepared);
      assert.equal(prepared.state, 'prepared');
      dispatchPermitBytes = fs.readFileSync(root + '/supervisor/dispatch-permit.json');
      let dispatched;
      const startDeadline = Date.now() + 5000;
      for (let attempt = 0; attempt < 5 && Date.now() < startDeadline; attempt++) {
        try {
          dispatched = stateBroker.handle(envelope('start'));
          break;
        } catch (error) {
          // Повтор control request разрешён только пока physical CAS явно не потрачен.
          const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
          try {
            const row = db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(id);
            const journal = db.prepare('SELECT seq,state FROM broker_journal WHERE id=?').all(id);
            const kernel = run('/usr/bin/systemctl', [
              'show',
              '--all',
              '--property=ActiveState,SubState,MainPID,InvocationID',
              unit,
            ]);
            capture('unspent-start-rejection-' + attempt, { fixtureOnly: true, row, journal, kernel, error: 'held' });
            reservationSnapshot(db, e, id, boot);
            assert.equal(row.manager, null);
            assert.equal(row.pid, null);
            assert.equal(row.stop_ack, 0);
            assert.equal(journal.filter((x) => x.state === 'dispatch-unknown').length, 0);
            assert.equal(fs.existsSync(root + '/cancelled'), false);
            assert.match(kernel, /^ActiveState=inactive$/m);
            assert.match(kernel, /^SubState=dead$/m);
            assert.match(kernel, /^MainPID=0$/m);
            assert.match(kernel, /^InvocationID=$/m);
          } finally {
            db.close();
          }
          if (attempt === 4) throw error;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      capture('one-physical-start', dispatched);
      assert.equal(dispatched?.state, 'dispatched');
      managerInvocation = dispatched.managerInvocation;
      liveService = spawn(
        '/usr/sbin/runuser',
        ['-u', users[2], '--', process.execPath, source + '/supervised-live-witness.mjs', 'serve', id],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let out = '',
        err = '';
      liveService.stdout.on('data', (b) => {
        out = (out + b).slice(-16384);
      });
      liveService.stderr.on('data', (b) => {
        err = (err + b).slice(-16384);
      });
      liveService.fixtureOutput = () => ({ stdout: out, stderr: err });
      for (let n = 0; n < 100 && !fs.existsSync(witnessDir + '/live.sock'); n++)
        await new Promise((r) => setTimeout(r, 25));
      const fresh = as(users[0], [source + '/supervised-live-witness.mjs', 'read', id]);
      capture('independent-live-launch', fresh);
      assert.equal(fresh.launch.invocation, managerInvocation);
      liveRegistration = { invocation: managerInvocation, pid: String(fresh.launch.pid ?? dispatched.pid) };
      // If the witness representation does not expose a pid, use the exact
      // signed broker dispatch record, then independently compare systemd.
      if (!/^[1-9][0-9]*$/.test(liveRegistration.pid)) {
        const d = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
        try {
          liveRegistration.pid = String(d.prepare('select pid from broker_dispatch where id=?').get(id).pid);
        } finally {
          d.close();
        }
      }
      assert.equal(modelOptions.verifyLive(), true);
      fs.writeFileSync(source + '/model-go', 'fixture', { mode: 0o444, flag: 'wx' });
      for (let n = 0; n < 200 && !fs.existsSync(join(modelProofDir, 'result.json')); n++)
        await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(JSON.parse(fs.readFileSync(join(modelProofDir, 'result.json'), 'utf8')), {
        status: 200,
        synthetic: true,
      });
      const modelReport = gateReport(modelDb, dispatchScopeHash(e), {
        executorId: fixtureExecutor,
        queueId: request.queueId,
        attempt: request.attempt,
        generation: request.generation,
      });
      assert.equal(upstreamHits, 1);
      assert.equal(modelReport.events.length, 1);
      assert.equal(modelReport.budget.calls, 1);
      assert.ok(modelReport.budget.expires_at > Date.now());
      assert.ok(modelReport.budget.expires_at <= e.admission.expiresAt);
      capture('one-physical-model-call', {
        fixtureOnly: true,
        actualLiveVerification: true,
        upstreamHits,
        report: modelReport,
      });
      await modelRelay.close();
      modelRelay = null;
      modelDb.close();
      modelDb = null;
      restoreModelTransport();
      await new Promise((resolve) => modelUpstream.close(resolve));
      modelUpstream = null;
      fs.writeFileSync(source + '/main-release', 'fixture', { mode: 0o444, flag: 'wx' });
      let kernel;
      for (let n = 0; n < 100; n++) {
        kernel = run('/usr/bin/systemctl', [
          'show',
          '--all',
          '--property=ActiveState,SubState,MainPID,ExecMainPID,InvocationID',
          unit,
        ]);
        if (/^SubState=exited$/m.test(kernel) && /^MainPID=0$/m.test(kernel)) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      capture('natural-exit-retained-identity', { stdout: kernel });
      assert.match(kernel, /^SubState=exited$/m);
      assert.match(kernel, new RegExp('^InvocationID=' + managerInvocation + '$', 'm'));
      const terminal = as(users[2], [source + '/supervised-witness-cli.mjs', 'terminal', id]);
      capture('independent-terminal-process-fact', terminal);
      assert.equal(terminal.phase, 'process-exited-success');
      let inspected;
      for (let n = 0; n < 50; n++) {
        inspected = stateBroker.handle(envelope('inspect'));
        if (inspected.state === 'drained-held') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      capture('signed-inspect-natural-drain', inspected);
      assert.equal(inspected.state, 'drained-held');
      assert.equal(inspected.managerInvocation, managerInvocation);
    }
    const cacheFile = root + '/authority/verified-closure-receipt.json',
      permitFile = root + '/supervisor/release-permit.json';
    const assertUnprepared = () => {
      assert.equal(fs.existsSync(cacheFile), false);
      assert.equal(fs.existsSync(permitFile), false);
    };
    assertUnprepared();
    // Настоящий canonical writer вызывается после root drain/cancellation; его effect остаётся fixture.
    const closed = await command('close-' + closureKind);
    capture('actual-canonical-closure', closed);
    assert.equal(closed.type, 'closed-canonical');
    assert.equal(closed.kind, closureKind);
    assert.equal(closed.completionId, ready.completionId);
    assert.equal(closed.state, closureKind === 'stopped' ? 'stopped' : 'committed');
    await assert.rejects(prepareReleasePermit(id, closureKind, randomUUID()));
    assertUnprepared();
    await assert.rejects(
      prepareReleasePermit(id, closureKind === 'stopped' ? 'terminal' : 'stopped', ready.completionId),
    );
    assertUnprepared();
    const prepared = await prepareReleasePermit(id, closureKind, ready.completionId);
    capture('prepared-release', prepared);
    assert.equal(prepared.state, 'prepared');
    const cacheBytes = fs.readFileSync(cacheFile),
      permitBytes = fs.readFileSync(permitFile);
    const inodes = [fs.lstatSync(cacheFile).ino, fs.lstatSync(permitFile).ino];
    const cached = JSON.parse(cacheBytes),
      permit = JSON.parse(permitBytes);
    assert.equal(cached.receipt.kind, closureKind);
    assert.equal(cached.receipt.completionId, ready.completionId);
    assert.equal(permit.managerInvocation, managerInvocation);
    assert.equal(permit.purpose, closureKind === 'stopped' ? 'unused-revocation' : 'terminal-or-revocation');
    const again = await prepareReleasePermit(id, closureKind, ready.completionId);
    assert.equal(again.state, 'already-prepared');
    assert.deepEqual(fs.readFileSync(cacheFile), cacheBytes);
    assert.deepEqual(fs.readFileSync(permitFile), permitBytes);
    assert.deepEqual([fs.lstatSync(cacheFile).ino, fs.lstatSync(permitFile).ino], inodes);
    capture('immutable-release-replay', { again, inodes });
    const released = stateBroker.handle(envelope('release'));
    assert.equal(released.state, 'released');
    assert.equal(stateBroker.handle(envelope('release')).state, 'released');
    const readDispatchJournal = () => {
      const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
      try {
        return db
          .prepare(
            "SELECT seq,state FROM broker_journal WHERE id=? AND state IN ('dispatch-unknown','dispatched') ORDER BY seq",
          )
          .all(id);
      } finally {
        db.close();
      }
    };
    const journalBefore = readDispatchJournal();
    const kernelStartBefore = run('/usr/bin/systemctl', [
      'show',
      '--value',
      '--property=ExecMainStartTimestampMonotonic',
      unit,
    ]);
    assert.match(kernelStartBefore, /^[0-9]+$/);
    const startReplay = stateBroker.handle(envelope('start'));
    assert.equal(startReplay.state, 'released');
    assert.equal(startReplay.managerInvocation, managerInvocation);
    assert.deepEqual(readDispatchJournal(), journalBefore);
    const kernelStartAfter = run('/usr/bin/systemctl', [
      'show',
      '--value',
      '--property=ExecMainStartTimestampMonotonic',
      unit,
    ]);
    assert.equal(kernelStartAfter, kernelStartBefore);
    await assert.rejects(prepareReleasePermit(id, closureKind, ready.completionId));
    assert.deepEqual(fs.readFileSync(permitFile), permitBytes);
    if (dispatchPermitBytes)
      assert.deepEqual(fs.readFileSync(root + '/supervisor/dispatch-permit.json'), dispatchPermitBytes);
    capture('signed-release-and-no-repeat', {
      released,
      replayReleased: true,
      startReplay,
      dispatchJournalUnchanged: true,
      kernelStartBefore,
      kernelStartAfter,
      permitUnchanged: true,
    });
  } finally {
    stateBroker.close();
  }
  for (const record of wires) {
    if (record.status !== 200) continue;
    const body = JSON.parse(Buffer.concat(record.requestChunks)),
      response = JSON.parse(Buffer.concat(record.responseChunks));
    assert.deepEqual(body.request, request);
    if (record.path.endsWith('/verified-closure-receipt')) {
      assert.deepEqual(body, { schema: 1, kind: closureKind, request, completionId: ready.completionId });
      assert.equal(response.kind, closureKind);
      assert.equal(response.completionId, ready.completionId);
      assert.equal(response.taskId, ready.taskId);
    }
  }
  capture(
    'raw-relay-evidence',
    wires.map((record) => ({
      method: record.method,
      path: record.path,
      authorityHeaderMatches: record.authorityHeaderMatches,
      status: record.status,
      requestBytes: Buffer.concat(record.requestChunks).length,
      requestSha256: createHash('sha256').update(Buffer.concat(record.requestChunks)).digest('hex'),
      responseBytes: Buffer.concat(record.responseChunks).length,
      responseSha256: createHash('sha256').update(Buffer.concat(record.responseChunks)).digest('hex'),
    })),
  );
  const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
  try {
    const row = db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(id);
    assert.equal(row.state, 'released');
    assert.equal(row.manager, managerInvocation);
    assert.equal(db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid), undefined);
    assert.equal(db.prepare('SELECT owner FROM broker_grant WHERE owner=?').get(id).owner, id);
    const starts = db
      .prepare("SELECT count(*) n FROM broker_journal WHERE id=? AND state='dispatch-unknown'")
      .get(id).n;
    assert.equal(starts, closureKind === 'stopped' ? 0 : 1);
    capture('root-permanent-release-state', {
      row,
      physicalDispatches: starts,
      journal: db.prepare('SELECT seq,state FROM broker_journal WHERE id=?').all(id),
    });
  } finally {
    db.close();
  }
  const finalKernel = run('/usr/bin/systemctl', [
    'show',
    '--all',
    '--property=MainPID,InvocationID,ExecMainStartTimestampMonotonic,ActiveState,SubState',
    unit,
  ]);
  capture('final-kernel-state', { stdout: finalKernel });
  assert.match(finalKernel, /^MainPID=0$/m);
  if (closureKind === 'stopped') assert.match(finalKernel, /^ExecMainStartTimestampMonotonic=0$/m);
  const stopping = await command('shutdown');
  assert.equal(stopping.type, 'stopping');
  const closed = await waitMessage((x) => x.type === 'closed', 15000);
  assert.equal(closed.clean, true);
  await new Promise((resolve, reject) => {
    if (child.exitCode !== null) return child.exitCode === 0 ? resolve() : reject(Error('Composition exit failure'));
    const timer = setTimeout(() => reject(Error('Composition exit timeout')), 15000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(Error('Composition exit failure'));
    });
  });
  capture('verdict', {
    passed: true,
    serverSha,
    actualTaskServiceHTTP: true,
    fixtureExclusionNotProductionLock: true,
    scope:
      'actual closure producer→TLS raw-byte relay→actual OCW→actual Pack; signed root release; terminal scenario real physical runner→verified local model gate→synthetic upstream; fixture effect/attestation/exclusion; no production provider or installed runtime acceptance',
    closureKind,
  });
} finally {
  if (modelRelay) await modelRelay.close().catch(() => {});
  if (modelDb) modelDb.close();
  if (restoreModelTransport) restoreModelTransport();
  if (modelUpstream) {
    modelUpstream.closeAllConnections();
    await new Promise((resolve) => modelUpstream.close(resolve));
  }
  if (liveService && liveService.exitCode === null && liveService.signalCode === null) {
    liveService.kill('SIGTERM');
    try {
      await waitExit(liveService);
    } catch {
      liveService.kill('SIGKILL');
      await waitExit(liveService, 5000);
    }
    capture('live-service-close', {
      ...liveService.fixtureOutput(),
      exitCode: liveService.exitCode,
      signalCode: liveService.signalCode,
    });
  }
  if (relay) {
    relay.closeAllConnections();
    await new Promise((resolve) => relay.close(resolve));
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      if (child.connected) {
        const closing = waitMessage((x) => x.type === 'closed', 10000);
        child.send({ protocol: 'task-authority-composition/v1', id: 'finally-shutdown', command: 'shutdown' });
        await closing;
      }
    } catch {}
    try {
      await waitExit(child, 15000);
    } catch {
      child.kill('SIGTERM');
      try {
        await waitExit(child, 10000);
      } catch {
        child.kill('SIGKILL');
        await waitExit(child, 5000);
      }
    }
  }
  capture('fixture-process-close', { clean: childClosed, stdout: sanitize(childOut), stderr: sanitize(childErr) });
  for (const item of pending.splice(0)) {
    clearTimeout(item.timer);
    item.reject(Error('Fixture cleanup'));
  }
  if (unitCreated) {
    capture(
      'finally-owned-unit',
      spawnSync(
        '/usr/bin/systemctl',
        [
          'show',
          '--all',
          '--property=MainPID,ExecMainPID,InvocationID,ControlGroup,ExecMainStartTimestampMonotonic,ActiveState,SubState',
          unit,
        ],
        { encoding: 'utf8', timeout: 2000 },
      ),
    );
    spawnSync('/usr/bin/systemctl', ['stop', unit], { timeout: 10000 });
    fs.rmSync(unitPath, { force: true });
    spawnSync('/usr/bin/systemctl', ['daemon-reload'], { timeout: 10000 });
  }
  if (namespaceCreated && fs.existsSync(base + '/supervisor.db')) {
    const db = new DatabaseSync(base + '/supervisor.db', { readOnly: true });
    try {
      capture('finally-root-state', {
        row: db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(id),
        lane: db.prepare('SELECT * FROM broker_lane WHERE id=?').get(id),
        journal: db.prepare('SELECT seq,state FROM broker_journal WHERE id=? ORDER BY seq').all(id),
        grant: db.prepare('SELECT * FROM broker_grant WHERE owner=?').get(id),
      });
    } finally {
      db.close();
    }
  }
  if (namespaceCreated) fs.rmSync(base, { recursive: true, force: true });
  if (sourceCreated) fs.rmSync(source, { recursive: true, force: true });
  for (const name of createdUsers.reverse()) spawnSync('/usr/sbin/userdel', [name], { timeout: 10000 });
  for (const name of createdGroups.reverse()) spawnSync('/usr/sbin/groupdel', [name], { timeout: 10000 });
}
