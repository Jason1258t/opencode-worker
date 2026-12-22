// GH-only actual HTTP composition. Подписи/исключение fixture не подтверждают production custody/lock.
import * as fs from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { fork, execFileSync, spawnSync } from 'node:child_process';
import https from 'node:https';
import http from 'node:http';
import { generateKeyPairSync, randomUUID, randomBytes, createHash, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { openSupervisedBroker, brokerSigningBytes, dispatchScopeHash } from '../supervised-broker.mjs';
import { prepareDispatchPermit, validateAuthorityClientConfig } from '../supervised-dispatch-permit.mjs';
if (
  process.platform !== 'linux' ||
  process.getuid() !== 0 ||
  process.env.GITHUB_ACTIONS !== 'true' ||
  process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
  fs.readFileSync('/proc/1/comm', 'utf8').trim() !== 'systemd'
)
  throw Error('Только disposable GH root systemd composition');
const [serverArg, serverSha, ...extra] = process.argv.slice(2);
if (extra.length || !isAbsolute(serverArg ?? '') || !/^[a-f0-9]{40}$/.test(serverSha ?? ''))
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
  source = '/opt/ocw-composition-fixture-' + id,
  unit = 'ocw-supervised-' + id + '.service',
  unitPath = '/run/systemd/system/' + unit;
const tag = 'occ' + id.slice(0, 8),
  users = ['c', 'r', 'w'].map((x) => tag + x),
  groups = [tag + 'g', tag + 'wg'];
const createdUsers = [],
  createdGroups = [];
const evidence = resolve('native-taskservice-composition-evidence');
fs.mkdirSync(evidence, { recursive: true });
const capture = (name, value) => fs.writeFileSync(join(evidence, name + '.json'), JSON.stringify(value, null, 2));
let child,
  relay,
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
  const path = '/task-authority/v1/tasks/' + encodeURIComponent(ready.ref) + '/verified-consume-receipt';
  const wires = [];
  relay = https.createServer(
    { key: fs.readFileSync(source + '/tls.key'), cert: fs.readFileSync(source + '/tls.crt') },
    (req, res) => {
      const authority = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        if (req.rawHeaders[i].toLowerCase() === 'x-ocw-task-authority') authority.push(req.rawHeaders[i + 1]);
      if (
        req.method !== 'POST' ||
        req.url !== path ||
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
          response.on('data', (chunk) => record.responseChunks.push(chunk));
          response.on('error', () => res.destroy());
          response.pipe(res);
        },
      );
      upstream.setTimeout(5000, () => upstream.destroy());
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
  const unitText = `[Service]\nType=exec\nRemainAfterExit=yes\nUser=${uids[1]}\nDynamicUser=no\nRestart=no\nExecStart=/usr/bin/sleep 30\nNoNewPrivileges=yes\nPrivateNetwork=yes\nKillMode=control-group\nRuntimeMaxSec=40\n`;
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
  const prepared = await prepareDispatchPermit(id);
  capture('prepared', prepared);
  assert.equal(prepared.state, 'prepared');
  assert.equal(wires.length, 1);
  const cacheFile = root + '/authority/verified-consume-receipt.json',
    permitFile = root + '/supervisor/dispatch-permit.json';
  const cacheBytes = fs.readFileSync(cacheFile),
    permitBytes = fs.readFileSync(permitFile);
  const cache = JSON.parse(cacheBytes);
  assert.deepEqual(JSON.parse(Buffer.concat(wires[0].requestChunks)), { schema: 1, request });
  assert.deepEqual(JSON.parse(Buffer.concat(wires[0].responseChunks)), cache.receipt);
  const revoked = await command('revoke');
  capture('canonical-revocation', revoked);
  assert.equal(revoked.type, 'revoked');
  assert.equal(revoked.state, 'stop-pending');
  await assert.rejects(prepareDispatchPermit(id));
  assert.equal(wires.length, 2);
  assert.notEqual(wires[1].status, 200);
  assert.deepEqual(fs.readFileSync(cacheFile), cacheBytes);
  assert.deepEqual(fs.readFileSync(permitFile), permitBytes);
  // Отказ свежего prepare сам по себе не отзывает старый permit. Root cancellation — отдельный шаг.
  const cancelling = openSupervisedBroker(id);
  try {
    const stopped = cancelling.handle(envelope('stop'));
    capture('root-reserved-cancellation', stopped);
    assert.equal(stopped.state, 'cancelled-reserved-held');
    assert.equal(stopped.neverDispatched, true);
    assert.equal(stopped.managerInvocation, null);
    const inode = fs.lstatSync(root + '/cancelled').ino;
    assert.deepEqual(cancelling.handle(envelope('stop')), stopped);
    assert.equal(fs.lstatSync(root + '/cancelled').ino, inode);
    assert.throws(() => cancelling.handle(envelope('start')));
    assert.throws(() => cancelling.handle(envelope('release')));
    assert.deepEqual(fs.readFileSync(permitFile), permitBytes);
    capture('old-permit-after-root-cancel', { startDenied: true, releaseDenied: true, permitUnchanged: true });
  } finally {
    cancelling.close();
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
    assert.equal(row.state, 'reserved');
    assert.equal(row.manager, null);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM broker_journal WHERE id=? AND state='dispatch-unknown'").get(id).n,
      0,
    );
    capture('root-state-no-dispatch', { state: row.state, manager: row.manager, pid: row.pid, physicalDispatches: 0 });
  } finally {
    db.close();
  }
  const kernel = run('/usr/bin/systemctl', [
    'show',
    '--all',
    '--property=MainPID,InvocationID,ExecMainStartTimestampMonotonic,ActiveState,SubState',
    unit,
  ]);
  capture('zero-physical-starts', { stdout: kernel });
  assert.match(kernel, /^MainPID=0$/m);
  assert.match(kernel, /^ExecMainStartTimestampMonotonic=0$/m);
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
      'actual producer→TLS raw-byte relay→actual OCW→actual Pack; canonical revoke then separate root reserved cancellation blocks old permit; fixture attestation; zero physical unit/model starts; no installed runtime acceptance',
  });
} finally {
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
    if (child.exitCode === null) child.kill('SIGTERM');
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
        ['show', '--all', '--property=MainPID,ExecMainStartTimestampMonotonic,ActiveState,SubState', unit],
        { encoding: 'utf8', timeout: 2000 },
      ),
    );
    fs.rmSync(unitPath, { force: true });
    spawnSync('/usr/bin/systemctl', ['daemon-reload'], { timeout: 10000 });
  }
  if (namespaceCreated) fs.rmSync(base, { recursive: true, force: true });
  if (sourceCreated) fs.rmSync(source, { recursive: true, force: true });
  for (const name of createdUsers.reverse()) spawnSync('/usr/sbin/userdel', [name], { timeout: 10000 });
  for (const name of createdGroups.reverse()) spawnSync('/usr/sbin/groupdel', [name], { timeout: 10000 });
}
