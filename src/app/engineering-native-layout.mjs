/* eslint no-shadow: "error" */
import { createHash, createPublicKey, randomBytes, X509Certificate, verify } from 'node:crypto';
import {
  mkdirSync,
  writeFileSync,
  openSync,
  fchmodSync,
  fchownSync,
  fsyncSync,
  closeSync,
  chownSync,
  chmodSync,
  lstatSync,
  renameSync,
  unlinkSync,
  readdirSync,
  constants,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import {
  ENGINEERING_PROFILE,
  validateEngineeringGitAccess,
  rootMigrationDirectory,
  readRootMigrationFile,
  readEngineeringRoute,
  readEngineeringManifest,
  verifyEngineeringRouteManifest,
  canonicalEngineeringJson,
} from '../common/index.mjs';
import { run } from '../../process.mjs';
import { verifyRegistrationReceipt } from './engineering-registration.mjs';
import { gateReady } from '../../supervised-gate-ready.mjs';
import { ordinaryScopeDigest } from '../../ordinary-execution.mjs';
import { validateDispatchEnrollment, dispatchScopeHash, readReleasedReservation } from '../../supervised-broker.mjs';
import { validateSupervisedDocuments } from '../../ordinary-fixed-unit.mjs';
import { supervisedUnits } from '../../supervised-units.mjs';
import { checkBoundedExecutorAdmission } from '../../bounded-executor-admission.mjs';

const deny = () => {
  throw Error('Engineering native layout held');
};
const hash = (x) => createHash('sha256').update(x).digest('hex');
const pos = (x) => Number.isSafeInteger(x) && x > 0;
const hex40 = (x) => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x);
const hex64 = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);

/** Render exactly the existing protected unit and scope contracts. Draft can
 * install only fixed inactive unit text; it cannot enroll or dispatch. Seal
 * requires the manager's actual ExecStart fingerprint, not a guessed hash. */
export function renderEngineeringNative({
  candidate,
  task,
  row,
  roles: r,
  files,
  brief,
  routePolicy,
  gitAccess,
  workerRevision,
  adapterSha256,
  taskServiceOrigin,
  taskServiceStateVersion,
  canonicalHosts = false,
  now,
  nativeFingerprint = null,
}) {
  const { input, admission, request, profile } = candidate;
  if (
    !routePolicy ||
    Object.keys(routePolicy).some(
      (k) => !['nvidiaUnlimitedAdmission', 'sybilFreeAdmission', 'engineeringRequestTimeoutMs'].includes(k),
    )
  )
    deny();
  if (
    !candidate ||
    typeof canonicalHosts !== 'boolean' ||
    candidate.schema !== 1 ||
    admission.expiresAt <= now ||
    !hex40(workerRevision) ||
    !hex64(adapterSha256) ||
    !pos(taskServiceStateVersion) ||
    new URL(taskServiceOrigin).origin !== taskServiceOrigin ||
    new URL(taskServiceOrigin).protocol !== 'https:' ||
    !same(
      files.map((f) => f.path),
      profile.files,
    ) ||
    input.checks.some((c) => c.tests.some((f) => profile.files.includes(f)))
  )
    deny();
  const id = admission.id,
    scopeDigest = ordinaryScopeDigest(input.project, profile);
  const model = input.model,
    transport = 'opencode';
  const uidFields = [
    'controllerUid',
    'runnerUid',
    'witnessUid',
    'admissionUid',
    'operatorUid',
    'effectUid',
    'gateUid',
    'semanticUid',
  ];
  const gidFields = [
    'runnerGid',
    'witnessReadGid',
    'supervisorControlGid',
    'controlGid',
    'pairGid',
    'readyGid',
    'semanticGid',
    'testGid',
  ];
  if (
    !uidFields.every((k) => pos(r[k])) ||
    !gidFields.every((k) => pos(r[k])) ||
    new Set(uidFields.map((k) => r[k])).size !== uidFields.length ||
    new Set(gidFields.map((k) => r[k])).size !== gidFields.length
  )
    deny();
  const semantic = createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(r.semanticPublicKey, 'base64') });
  if (
    semantic.asymmetricKeyType !== 'ed25519' ||
    semantic.export({ type: 'spki', format: 'der' }).toString('base64') !== r.semanticPublicKey
  )
    deny();
  const e = {
    admission,
    ref: input.taskRef,
    devId: input.devId,
    request,
    controllerUid: r.controllerUid,
    runnerUid: r.runnerUid,
    witnessUid: r.witnessUid,
    witnessReadGid: r.witnessReadGid,
    supervisorControlGid: r.supervisorControlGid,
    unitSha256: '0'.repeat(64),
    unitCommandSha256: '0'.repeat(64),
    supervisorControlPublicKey: r.supervisorControlPublicKey,
    taskServiceOrigin,
    taskServiceStateVersion,
  };
  const spec = {
    scopeHash: '0'.repeat(64),
    scopeDigest,
    descriptor: { executorId: input.executorId, profileId: ENGINEERING_PROFILE, model, transport },
    gateUid: r.gateUid,
    documents: {
      schema: 1,
      scope: {
        id,
        queueId: input.queueId,
        project: input.project,
        devId: input.devId,
        generation: input.generation,
        attempt: input.attempt,
        trackerRev: input.expectedRev,
      },
      controllerUid: r.controllerUid,
      runnerUid: r.runnerUid,
      runnerGid: r.runnerGid,
      expiresAt: admission.expiresAt,
      sourceCommit: input.sourceCommit,
      expectedFile: null,
      route: model.slice(model.indexOf('/') + 1),
      files,
      brief,
    },
  };
  const roles = {
    scopeHash: spec.scopeHash,
    admissionUid: r.admissionUid,
    operatorUid: r.operatorUid,
    effectUid: r.effectUid,
    controlGid: r.controlGid,
  };
  validateEngineeringGitAccess(gitAccess, input.repository);
  const manifest = {
    schema: 1,
    scopeHash: spec.scopeHash,
    engineeringScope: request.engineeringScope,
    requiredChecks: input.checks.map((c) => c.id),
    adapterSha256,
    semanticUid: r.semanticUid,
    semanticPublicKey: r.semanticPublicKey,
    semanticGid: r.semanticGid,
    checks: input.checks.map((c) => ({ ...c, minTests: c.expectedNames.length })),
    testGid: r.testGid,
    workerRevision,
    ...(gitAccess && { gitAccess }),
  };
  const unitInput = {
    id,
    e,
    spec,
    roles,
    pairGid: r.pairGid,
    readyGid: r.readyGid,
    port: r.port,
    engineeringManifest: manifest,
    ...(canonicalHosts && { canonicalHosts }),
  };
  const units = supervisedUnits(unitInput),
    runnerUnit = 'ocw-supervised-' + id + '.service';
  e.unitSha256 = hash(units[runnerUnit]);
  if (nativeFingerprint !== null) {
    const fixed =
      '{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/opencode-worker/supervised-documents.mjs ' +
      id +
      ' ; ignore_errors=no';
    if (nativeFingerprint !== fixed) deny();
    e.unitCommandSha256 = hash(nativeFingerprint);
  }
  validateDispatchEnrollment(e, id);
  spec.scopeHash = roles.scopeHash = manifest.scopeHash = dispatchScopeHash(e);
  validateSupervisedDocuments(spec, e);
  if (!same(units, supervisedUnits(unitInput))) deny();
  const grant = {
    version: 1,
    executorId: input.executorId,
    model,
    transport,
    scopeDigest,
    queueId: input.queueId,
    devId: input.devId,
    project: input.project,
    generation: input.generation,
    trackerRev: input.expectedRev,
    expiresAt: admission.expiresAt,
  };
  const policy = checkBoundedExecutorAdmission({
    config: {
      ordinaryTaskService: { engineering: true },
      strictDirectPanel: true,
      agentName: 'OCWorker',
      ...routePolicy,
    },
    project: { ordinaryEngineering: profile },
    task,
    row,
    executor: { id: input.executorId, model, transport, enabled: true, ready: true, busy: false },
    grant,
    ...(input.retryBudget !== undefined && { retryBudget: input.retryBudget }),
    now,
  });
  if (!policy.ok) deny();
  if (nativeFingerprint === null)
    return { schema: 1, sealed: false, id, units, runnerUnit, runnerUnitSha256: e.unitSha256 };
  return {
    schema: 1,
    sealed: true,
    id,
    units,
    runnerUnit,
    unitInput,
    dispatchEnrollment: e,
    documents: spec,
    launchRoles: roles,
    engineeringRoute: manifest,
    gatePolicy: policy,
  };
}

const staging = '/var/lib/ocw-supervised/native-staging';
function put(path, data, uid = 0, gid = 0, mode = 0o444) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    writeFileSync(fd, Buffer.isBuffer(data) ? data : typeof data === 'string' ? data : JSON.stringify(data));
    fchownSync(fd, uid, gid);
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function dir(path, uid = 0, gid = 0, mode = 0o700) {
  mkdirSync(path, { mode });
  chownSync(path, uid, gid);
  chmodSync(path, mode);
  return path;
}
function syncDir(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function identity(path) {
  const s = lstatSync(path);
  return [s.dev, s.ino];
}
function privateFile(path) {
  const s = lstatSync(path);
  if (!s.isFile() || s.uid !== 0 || s.nlink !== 1 || (s.mode & 0o077) !== 0) deny();
  return readRootMigrationFile(path, 65536);
}

/** Fixed role local layout transaction. Credentials come from root-authored
 * per-project/per-executor template files, not task or server payload.
 * This only stages fresh inactive files; no service start or pool replacement. */
export async function stageEngineeringNativeRoles({
  sealed,
  pins,
  primaryGids,
  sybilAccount,
  candidate,
  registration,
  validateOnly = false,
}) {
  if (typeof validateOnly !== 'boolean') deny();
  if (process.platform !== 'linux' || process.getuid() !== 0 || sealed?.sealed !== true) deny();
  rootMigrationDirectory(staging);
  const { id, dispatchEnrollment: e, documents: spec, unitInput: u, engineeringRoute: m } = sealed;
  validateDispatchEnrollment(e, id);
  validateSupervisedDocuments(spec, e);
  if (
    !same(candidate?.request, e.request) ||
    !same(candidate?.admission, e.admission) ||
    !same(
      candidate?.profile?.files,
      spec.documents.files.map((f) => f.path),
    ) ||
    ordinaryScopeDigest(e.request.project, candidate.profile) !== spec.scopeDigest ||
    verifyRegistrationReceipt(registration, candidate, registration.profileSha256).state !== 'registered'
  )
    deny();
  if (!m.gitAccess || !validateEngineeringGitAccess(m.gitAccess, e.request.engineeringScope.repository)) deny();
  if (
    dispatchScopeHash(e) !== spec.scopeHash ||
    !same(supervisedUnits(u), sealed.units) ||
    !same(u.e, e) ||
    !same(u.spec, spec) ||
    !same(u.roles, sealed.launchRoles) ||
    !same(u.engineeringManifest, m) ||
    !same(pins.request, e.request) ||
    pins.target?.admissionId !== id ||
    pins.target?.rootScopeHash !== spec.scopeHash ||
    pins.stateVersion !== e.taskServiceStateVersion ||
    !same(pins.pairScope?.[18], e.request.engineeringScope) ||
    e.admission.expiresAt <= Date.now()
  )
    deny();
  const final = join(staging, id);
  if (lstatSync(final, { throwIfNoEntry: false })) deny(); // don't overwrite an old stage
  const p = join('/etc/ocw/provisioner/native', e.request.executorId, e.request.project);
  rootMigrationDirectory(p);
  const r = u.roles,
    controller = e.controllerUid,
    runner = e.runnerUid,
    witness = e.witnessUid,
    gate = spec.gateUid,
    effect = r.effectUid,
    admission = r.admissionUid;
  const gid = (uid) => {
    const g = primaryGids[String(uid)];
    if (!pos(g)) deny();
    return g;
  };
  const credentialLayout = {
    supervised: { inference: null },
    gate: { upstream: 'upstream', 'proxy.env': 'proxy.env' },
    pair: {
      'bridge-key': 'bridge-key',
      'bridge-cert': 'bridge-cert',
      'bridge-ca': 'bridge-ca',
      'pair-key': 'process-witness-key',
    },
    admission: { 'admission-token': 'admission-token' },
    operator: { 'pair-key': 'operator-key' },
    effect: { 'pair-key': 'effect-key' },
    'engineering-semantic': { 'semantic-key': 'semantic-key' },
    'engineering-attest': { 'pair-key': 'effect-key' },
    'engineering-ready': { 'pair-key': 'effect-key' },
    'engineering-ready-writer': {
      'pair-key': 'controller-key',
      'engineering-git-deploy-key': 'git-deploy-key',
      'engineering-git-known-hosts': 'git-known-hosts',
    },
    'engineering-prepare': {
      'pair-key': 'controller-key',
      'engineering-git-deploy-key': 'git-deploy-key',
      'engineering-git-known-hosts': 'git-known-hosts',
      'controller-token': 'controller-token',
    },
    'engineering-execute': {
      'pair-key': 'controller-key',
      'engineering-git-deploy-key': 'git-deploy-key',
      'engineering-git-known-hosts': 'git-known-hosts',
      'controller-token': 'controller-token',
    },
  };
  const secret = (name) => privateFile(join(p, name));
  const assertKey = (name, pub, format) => {
    const derived = createPublicKey(secret(name));
    if (
      derived.asymmetricKeyType !== 'ed25519' ||
      derived.export(format).toString(format.format === 'der' ? 'base64' : 'utf8') !== pub
    )
      deny();
  };
  assertKey('controller-key', e.supervisorControlPublicKey, { type: 'spki', format: 'pem' });
  assertKey('semantic-key', m.semanticPublicKey, { type: 'spki', format: 'der' });
  assertKey('operator-key', pins.pairScope[14], { type: 'spki', format: 'der' });
  assertKey('effect-key', pins.pairScope[16], { type: 'spki', format: 'der' });
  assertKey('process-witness-key', pins.pairScope[17], { type: 'spki', format: 'der' });
  if (
    !same(pins.roles, {
      admission,
      controller,
      operator: r.operatorUid,
      effectAuthority: effect,
      processWitness: witness,
    }) ||
    !same(pins.pairScope.slice(3, 12), [
      e.devId,
      e.request.project,
      e.request.branch,
      e.request.queueId,
      e.request.generation,
      e.request.attempt,
      e.request.expectedRev,
      e.request.invocation,
      spec.documents.sourceCommit,
    ])
  )
    deny();
  const cert = new X509Certificate(secret('bridge-cert')),
    ca = new X509Certificate(secret('bridge-ca'));
  if (
    !cert.verify(ca.publicKey) ||
    !cert.publicKey.equals(createPublicKey(secret('bridge-key'))) ||
    hash(cert.publicKey.export({ type: 'spki', format: 'der' })) !== pins.serverPin ||
    Date.parse(cert.validTo) <= Date.now() ||
    Date.parse(cert.validFrom) > Date.now()
  )
    deny();
  const proxy = secret('proxy.env').toString('utf8');
  if (
    proxy
      .split('\n')
      .some((line) => line.trim() && !line.startsWith('#') && !/^(?:HTTPS_PROXY|NO_PROXY)=[^\r\n]+$/.test(line))
  )
    deny();
  for (const name of ['admission-token', 'controller-token', 'authority-token']) {
    if (
      !new RegExp('^' + (name === 'authority-token' ? 'ocwu_' : 'ocw_') + '[A-Za-z0-9_-]{43}$').test(
        secret(name).toString('utf8').trim(),
      )
    )
      deny();
  }
  if (hash(secret('git-known-hosts')) !== m.gitAccess.knownHostsSha256) deny();
  secret('git-deploy-key');
  const publicDeploy = await run('/usr/bin/ssh-keygen', ['-y', '-P', '', '-f', join(p, 'git-deploy-key')], {
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
    timeout: 5000,
    allowFailure: true,
  });
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?\n?$/.exec(publicDeploy.stdout);
  if (
    publicDeploy.code !== 0 ||
    publicDeploy.timedOut ||
    !match ||
    createHash('sha256').update(Buffer.from(match[1], 'base64')).digest('base64').replace(/=+$/, '') !==
      m.gitAccess.keyFingerprint
  )
    deny();
  for (const uid of [controller, runner, witness, gate, effect, admission, r.operatorUid, m.semanticUid]) {
    const passwd = await run('/usr/bin/getent', ['passwd', String(uid)], {
      env: { PATH: '/usr/bin:/bin' },
      timeout: 2000,
      allowFailure: true,
    });
    const fields = passwd.stdout.trim().split(':');
    if (passwd.code !== 0 || passwd.timedOut || fields[2] !== String(uid) || fields[3] !== String(gid(uid))) deny();
  }
  // Root read-only validation must exercise the real native key and UID
  // checks before any credential or role directory is created.
  if (validateOnly) return { valid: true };
  const temp = dir(join(staging, '.' + id + '-' + randomBytes(8).toString('hex')));
  const state = dir(join(temp, 'state'), 0, 0, 0o755),
    etc = dir(join(temp, 'etc')),
    units = dir(join(temp, 'units')),
    runDir = dir(join(temp, 'run'), 0, 0, 0o755);
  for (const [name, value] of Object.entries({
    'dispatch-enrollment': e,
    documents: spec,
    'launch-roles': sealed.launchRoles,
    'engineering-route': m,
    'gate-policy': sealed.gatePolicy,
    'execution-pins': pins,
    candidate,
    ordinaryEngineering: candidate.profile,
    'provisioner-registration': registration,
  }))
    put(join(state, name + '.json'), value);
  if (e.request.engineeringScope.providerRoute) {
    if (
      !sybilAccount ||
      sybilAccount.scopeHash !== spec.scopeHash ||
      sybilAccount.initialize !== false ||
      sybilAccount.accountIdentity !== hash(secret('upstream').toString('utf8').trim()) ||
      !same(sybilAccount.directory, identity('/var/lib/ocw-supervised/sybil-account')) ||
      !same(sybilAccount.file, identity('/var/lib/ocw-supervised/sybil-account/account.db'))
    )
      deny();
    put(join(state, 'sybil-account.json'), sybilAccount);
  }
  for (const [name, uid, group, mode] of [
    ['activation', controller, gid(controller), 0o755],
    ['controller', controller, gid(controller), 0o700],
    ['supervisor', 0, e.supervisorControlGid, 0o750],
    ['observer', 0, e.witnessReadGid, 0o750],
    ['witness', witness, e.witnessReadGid, 0o750],
    ['pair', controller, u.pairGid, 0o750],
    ['admission', admission, r.controlGid, 0o750],
    ['operator', 0, 0, 0o755],
    ['runner', runner, spec.documents.runnerGid, 0o700],
    ['model-private', gate, gid(gate), 0o700],
    ['model', gate, spec.documents.runnerGid, 0o750],
    ['gate-status', gate, u.readyGid, 0o750],
    ['engineering-writer', controller, gid(controller), 0o700],
    ['engineering-reader', effect, gid(effect), 0o700],
    ['engineering-semantic', 0, m.semanticGid, 0o750],
    ['engineering-test-jobs', 0, 0, 0o755],
    ['engineering-attest', effect, m.semanticGid, 0o750],
    ['authority', 0, 0, 0o700],
  ])
    dir(join(state, name), uid, group, mode);
  put(join(state, 'controller/supervisor-key.pem'), secret('controller-key'), controller, gid(controller), 0o600);
  const ledger = join(state, 'model-private/calls.db');
  put(ledger, Buffer.alloc(0), gate, gid(gate), 0o600);
  put(join(state, 'ledger-identity.json'), {
    scopeHash: spec.scopeHash,
    directory: identity(join(state, 'model-private')),
    file: identity(ledger),
  });
  put(
    join(state, 'authority/client.json'),
    { schema: 1, token: secret('authority-token').toString('utf8').trim() },
    0,
    0,
    0o600,
  );
  for (const [role, entries] of Object.entries(credentialLayout)) {
    const dest = dir(join(etc, role));
    for (const [name, source] of Object.entries(entries))
      put(join(dest, name), source === null ? randomBytes(32).toString('base64url') : secret(source), 0, 0, 0o400);
    syncDir(dest);
  }
  for (const [name, text] of Object.entries(sealed.units)) {
    if (!new RegExp('^ocw-[a-z-]+-' + id + '\\.service$').test(name)) deny();
    put(join(units, name), text, 0, 0, 0o644);
  }
  for (const name of ['engineering-writer', 'engineering-reader'])
    dir(
      join(state, name, 'scratch'),
      name.endsWith('writer') ? controller : effect,
      name.endsWith('writer') ? gid(controller) : gid(effect),
      0o700,
    );
  dir(join(state, 'engineering-writer/intents'), controller, gid(controller), 0o700);
  const mirror = join('/var/lib/ocw-supervised/mirrors', e.request.project + '.git');
  rootMigrationDirectory(mirror);
  const git = async (args) => {
    const result = await run(
      '/usr/bin/git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.file.allow=always',
        '--no-replace-objects',
        ...args,
      ],
      {
        env: {
          PATH: '/usr/bin:/bin',
          HOME: '/nonexistent',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
        timeout: 45000,
        allowFailure: true,
      },
    );
    if (result.code !== 0 || result.timedOut) deny();
    return result.stdout.trim();
  };
  if ((await git(['--git-dir=' + mirror, 'rev-parse', 'refs/heads/main'])) !== spec.documents.sourceCommit) deny();
  const owned = (path, uid, group) => {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) deny();
    if (st.isDirectory()) for (const name of readdirSync(path)) owned(join(path, name), uid, group);
    chownSync(path, uid, group);
  };
  for (const [name, owner, group, remote] of [
    [
      'engineering-writer/objects.git',
      controller,
      gid(controller),
      'ssh://git@github.com/' + m.gitAccess.repository + '.git',
    ],
    ['engineering-reader/objects.git', effect, gid(effect), 'https://github.com/' + m.gitAccess.repository + '.git'],
    ['engineering-semantic/mirror.git', 0, 0, 'https://github.com/' + m.gitAccess.repository + '.git'],
  ]) {
    const dest = join(state, name);
    await git(['clone', '--bare', '--no-local', '--no-hardlinks', '--', mirror, dest]);
    if ((await git(['--git-dir=' + dest, 'rev-parse', 'refs/heads/main'])) !== spec.documents.sourceCommit) deny();
    await git(['--git-dir=' + dest, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    await git(['--git-dir=' + dest, 'remote', 'set-url', 'origin', remote]);
    owned(dest, owner, group);
    chmodSync(dest, 0o700);
  }
  const receipt = {
    schema: 1,
    id,
    scopeHash: spec.scopeHash,
    status: 'role-layout-staged',
    active: false,
    mirrorsReady: true,
  };
  put(join(temp, 'staging-receipt.json'), receipt);
  for (const path of [state, etc, units, runDir, temp]) syncDir(path);
  renameSync(temp, final);
  syncDir(staging);
  return receipt;
}

const compareFile = (path, bytes, mode) => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return false;
  if (
    !st.isFile() ||
    st.uid !== 0 ||
    st.nlink !== 1 ||
    (st.mode & 0o7777) !== mode ||
    !readRootMigrationFile(path, 2 * 1024 * 1024).equals(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))
  )
    deny();
  return true;
};
function rootJson(path) {
  return JSON.parse(readRootMigrationFile(path, 2 * 1024 * 1024));
}
const manager = async (args, timeout = 15000) => {
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 185000) deny();
  const result = await run('/usr/bin/systemctl', args, {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    timeout,
    allowFailure: true,
  });
  if (result.code !== 0 || result.timedOut) deny();
  return result.stdout.trim();
};
async function fingerprintOf(name, id, unitHash) {
  const output = await manager([
    'show',
    '--no-pager',
    '-p',
    'ExecStart,ActiveState,LoadState,FragmentPath,NeedDaemonReload',
    name,
  ]);
  const props = Object.fromEntries(
    output.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  if (
    props.ActiveState !== 'inactive' ||
    props.LoadState !== 'loaded' ||
    props.NeedDaemonReload !== 'no' ||
    props.FragmentPath !== '/run/systemd/system/' + name ||
    hash(readRootMigrationFile(props.FragmentPath, 65536)) !== unitHash
  )
    deny();
  const marker = ' ; start_time=';
  if (typeof props.ExecStart !== 'string' || !props.ExecStart.includes(marker)) deny();
  const fixed = props.ExecStart.slice(0, props.ExecStart.indexOf(marker));
  if (
    fixed !==
    '{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/opencode-worker/supervised-documents.mjs ' +
      id +
      ' ; ignore_errors=no'
  )
    deny();
  return fixed;
}

/** Install only the immutable, inactive runner unit text and obtain actual
 * manager evidence for sealing. It cannot run without its missing scope and
 * credentials and this function never starts it. */
export async function installEngineeringDraftUnit(draft) {
  if (
    process.platform !== 'linux' ||
    process.getuid() !== 0 ||
    draft?.sealed !== false ||
    !/^[a-f0-9]{32}$/.test(draft.id) ||
    draft.runnerUnit !== 'ocw-supervised-' + draft.id + '.service' ||
    hash(draft.units[draft.runnerUnit]) !== draft.runnerUnitSha256
  )
    deny();
  const directory = '/run/systemd/system';
  rootMigrationDirectory(directory);
  const target = join(directory, draft.runnerUnit),
    text = draft.units[draft.runnerUnit];
  if (!compareFile(target, text, 0o644)) {
    put(target, text, 0, 0, 0o644);
    syncDir(directory);
  }
  await manager(['daemon-reload']);
  return fingerprintOf(draft.runnerUnit, draft.id, draft.runnerUnitSha256);
}

function credentialTree(path) {
  const s = lstatSync(path);
  if (s.uid !== 0 || s.isSymbolicLink()) deny();
  if (s.isFile()) {
    if (s.nlink !== 1 || (s.mode & 0o7777) !== 0o400) deny();
    return { file: hash(privateFile(path)) };
  }
  if (!s.isDirectory() || (s.mode & 0o7777) !== 0o700) deny();
  return Object.fromEntries(
    readdirSync(path)
      .sort()
      .map((name) => [name, credentialTree(join(path, name))]),
  );
}
function copyCredentials(from, to) {
  dir(to);
  for (const name of readdirSync(from)) {
    const source = join(from, name),
      dest = join(to, name),
      st = lstatSync(source);
    if (st.isDirectory()) copyCredentials(source, dest);
    else put(dest, privateFile(source), 0, 0, 0o400);
  }
  syncDir(to);
}

/** Journaled, no-overwrite native promotion after fresh authenticated CAS.
 * On interruption, exact same state inode and credential/unit hashes are
 * required; incomplete copy is held. This does not start any unit or alter
 * pool membership. */
export async function promoteEngineeringNative({ candidate, profileSha256, client }) {
  if (process.platform !== 'linux' || process.getuid() !== 0 || candidate.admission.expiresAt <= Date.now()) deny();
  const id = candidate.admission.id;
  if (!/^[a-f0-9]{32}$/.test(id)) deny();
  const registered = await client.read(candidate, profileSha256);
  if (registered?.state !== 'registered') deny();
  const stage = join(staging, id);
  rootMigrationDirectory(stage);
  const state = join(stage, 'state'),
    targetState = join('/var/lib/ocw-supervised', id),
    etc = join(stage, 'etc'),
    targetEtc = join('/etc/ocw-supervised', id),
    targetRun = join('/run/ocw-supervised', id);
  for (const parent of ['/var/lib/ocw-supervised', '/etc/ocw-supervised', '/run/ocw-supervised', '/run/systemd/system'])
    rootMigrationDirectory(parent);
  const registration = verifyRegistrationReceipt(
    rootJson(join(lstatSync(state, { throwIfNoEntry: false }) ? state : targetState, 'provisioner-registration.json')),
    candidate,
    profileSha256,
  );
  if (registration.state !== 'registered') deny();
  const receipt = rootJson(join(stage, 'staging-receipt.json'));
  if (receipt.id !== id || receipt.status !== 'role-layout-staged' || receipt.active !== false || !receipt.mirrorsReady)
    deny();
  const files = Object.fromEntries(
    readdirSync(join(stage, 'units'))
      .sort()
      .map((name) => {
        if (!new RegExp('^ocw-[a-z-]+-' + id + '\\.service$').test(name)) deny();
        return [name, hash(readRootMigrationFile(join(stage, 'units', name), 65536))];
      }),
  );
  const intentPath = join(stage, 'promotion-intent.json');
  let intent;
  if (lstatSync(intentPath, { throwIfNoEntry: false })) {
    intent = rootJson(intentPath);
    if (
      intent.id !== id ||
      intent.scopeHash !== receipt.scopeHash ||
      !same(intent.units, files) ||
      !same(intent.credentials, credentialTree(etc))
    )
      deny();
  } else {
    if ([targetState, targetEtc, targetRun].some((path) => lstatSync(path, { throwIfNoEntry: false }))) deny();
    intent = {
      schema: 1,
      id,
      scopeHash: receipt.scopeHash,
      stateIdentity: identity(state),
      units: files,
      credentials: credentialTree(etc),
    };
    put(intentPath, intent);
    syncDir(stage);
  }
  if (lstatSync(state, { throwIfNoEntry: false })) {
    if (lstatSync(targetState, { throwIfNoEntry: false }) || !same(identity(state), intent.stateIdentity)) deny();
    renameSync(state, targetState);
    syncDir('/var/lib/ocw-supervised');
    syncDir(stage);
  } else if (!same(identity(targetState), intent.stateIdentity)) deny();
  if (!lstatSync(targetEtc, { throwIfNoEntry: false })) {
    const intermediate = join('/etc/ocw-supervised', '.candidate-' + id);
    if (!lstatSync(intermediate, { throwIfNoEntry: false })) copyCredentials(etc, intermediate);
    if (!same(credentialTree(intermediate), intent.credentials)) deny();
    renameSync(intermediate, targetEtc);
    syncDir('/etc/ocw-supervised');
  } else if (!same(credentialTree(targetEtc), intent.credentials)) deny();
  if (!lstatSync(targetRun, { throwIfNoEntry: false })) dir(targetRun, 0, 0, 0o755);
  rootMigrationDirectory(targetRun);
  for (const [name, expected] of Object.entries(files)) {
    const bytes = readRootMigrationFile(join(stage, 'units', name), 65536),
      target = join('/run/systemd/system', name);
    if (hash(bytes) !== expected) deny();
    if (!compareFile(target, bytes, 0o644)) put(target, bytes, 0, 0, 0o644);
  }
  syncDir('/run/systemd/system');
  await manager(['daemon-reload']);
  const e = rootJson(join(targetState, 'dispatch-enrollment.json'));
  validateDispatchEnrollment(e, id);
  const actual = await fingerprintOf('ocw-supervised-' + id + '.service', id, e.unitSha256);
  if (hash(actual) !== e.unitCommandSha256 || dispatchScopeHash(e) !== receipt.scopeHash) deny();
  const done = {
    schema: 1,
    id,
    scopeHash: receipt.scopeHash,
    profileSha256,
    stateIdentity: intent.stateIdentity,
    status: 'promoted-inactive',
  };
  const donePath = join(stage, 'promotion-receipt.json');
  if (!compareFile(donePath, JSON.stringify(done), 0o444)) {
    put(donePath, done);
    syncDir(stage);
  }
  return done;
}

/** One-shot commands are never replayed on an unknown result. Their caller
 * timeout must exceed the unit's own bounded start timeout, but admission expiry
 * must not be crossed. The fixed Linux owner units use 90s/180s start budgets. */
export function engineeringNativeStartTimeout(role, expiresAt, now = Date.now()) {
  const timeouts = { enroll: 95000, 'ready-writer': 185000, ready: 95000 };
  if (!Object.hasOwn(timeouts, role)) deny();
  const timeout = timeouts[role];
  if (!timeout || !Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(now) || expiresAt - now <= timeout) deny();
  return timeout;
}

/** Type=exec establishes exec, not a listening socket. Only retry a missing or
 * not-yet-listening endpoint; wrong scope/custody and other failures hold. */
export async function awaitEngineeringGateReady(
  id,
  expiresAt,
  { check = gateReady, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) {
  const deadline = Math.min(now() + 10000, expiresAt);
  while (now() < deadline) {
    try {
      if ((await check(id)) !== true || now() >= deadline) deny();
      return true;
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error?.code)) throw error;
      const wait = Math.min(200, deadline - now());
      if (wait <= 0) break;
      await sleep(wait);
    }
  }
  deny();
}

/** A successfully drained retained Type=exec unit can remain active/exited.
 * Only the exact independently released native reservation may be normalized
 * after pool retirement: the broker verifier checks pinned unit, empty cgroup,
 * absent runner UID, no Unit.Job and immutable release identity. */
// A retired scope's Root coordinator may be finishing its independent release
// tick. Never stop that coordinator, or recycle its native role IDs before it exits.
export async function retiredLifecycleQuiescent(id, systemctl = manager) {
  if (!/^[a-f0-9]{32}$/.test(id)) deny();
  const unit = 'ocw-engineering-lifecycle@' + id + '.service';
  const show = (name) => systemctl(['show', '--value', '-p', name, unit]);
  const loaded = await show('LoadState');
  if (loaded === 'not-found') return true; // legacy scope, no instantiated coordinator
  if (loaded !== 'loaded') return false;
  if (!['inactive', 'failed'].includes(await show('ActiveState'))) return false;
  return (await show('MainPID')) === '0' && (await show('ControlGroup')) === '';
}

export async function stopVerifiedRetiredRunner(receipt, systemctl = manager, readReleased = readReleasedReservation) {
  if (!receipt || !/^[a-f0-9]{32}$/.test(receipt.id) || receipt.physical !== 'released') deny();
  const id = receipt.id,
    unit = 'ocw-supervised-' + id + '.service',
    show = (property) => systemctl(['show', '--value', '-p', property, unit]);
  if ((await show('LoadState')) === 'not-found' || (await show('ActiveState')) === 'inactive') return;
  const active = await show('ActiveState'),
    sub = await show('SubState');
  if (!((active === 'active' && sub === 'exited') || (active === 'failed' && sub === 'failed'))) deny();
  const proof = readReleased(id);
  if (
    proof.id !== id ||
    proof.scopeHash !== receipt.scopeHash ||
    proof.released !== true ||
    hash(canonicalEngineeringJson(proof)) !== receipt.rootReleaseSha256
  )
    deny();
  await systemctl(['stop', unit]);
  if ((await show('ActiveState')) === 'failed') {
    if ((await show('MainPID')) !== '0' || (await show('ControlGroup')) !== '') deny();
    await systemctl(['reset-failed', unit]);
  }
  if ((await show('ActiveState')) !== 'inactive' || !same(proof, readReleased(id))) deny();
}

export const engineeringNativeActivationOrder = Object.freeze({
  prerequisite: Object.freeze(['broker', 'observer', 'witness', 'pair', 'engineering-semantic', 'gate']),
  afterReadiness: Object.freeze(['engineering-attest', 'admission']),
});

async function startNativeActor(id, role) {
  if (
    ![...engineeringNativeActivationOrder.prerequisite, ...engineeringNativeActivationOrder.afterReadiness].includes(
      role,
    )
  )
    deny();
  const unit = 'ocw-' + role + '-' + id + '.service';
  if ((await manager(['show', '--value', '-p', 'ActiveState', unit])) !== 'active') await manager(['start', unit]);
  if ((await manager(['show', '--value', '-p', 'ActiveState', unit])) !== 'active') deny();
}
function actorSocket(root, name, uid, gid) {
  const d = lstatSync(join(root, name.directory));
  if (!d.isDirectory() || d.uid !== uid || d.gid !== gid || (d.mode & 0o7777) !== 0o750) deny();
  const st = lstatSync(join(root, name.directory, name.socket));
  if (!st.isSocket() || st.uid !== uid || st.gid !== gid || st.nlink !== 1 || (st.mode & 0o7777) !== 0o660) deny();
  return true;
}
async function startReadyActors(id, root, roles, manifest, expiresAt) {
  for (const role of engineeringNativeActivationOrder.afterReadiness) await startNativeActor(id, role);
  for (const [directory, socket, uid, gid] of [
    ['engineering-attest', 'attest.sock', roles.effectUid, manifest.semanticGid],
    ['admission', 'launch.sock', roles.admissionUid, roles.controlGid],
  ]) {
    await awaitEngineeringGateReady(id, expiresAt, { check: () => actorSocket(root, { directory, socket }, uid, gid) });
  }
  for (const role of engineeringNativeActivationOrder.afterReadiness)
    if ((await manager(['show', '--value', '-p', 'ActiveState', 'ocw-' + role + '-' + id + '.service'])) !== 'active')
      deny();
}

/** The local readiness proof may only be renewed for the same unstarted
 * native scope. The previous signed proof and server CAS receipt are immutable.
 * Root's guard independently rechecks exact pending queue, no local intent,
 * and current applied pool/control version before each publication. */
export async function renewEngineeringNativeReadiness({ candidate, profileSha256, client, guard }) {
  if (process.platform !== 'linux' || process.getuid() !== 0 || typeof guard !== 'function') deny();
  const id = candidate.admission.id,
    root = join('/var/lib/ocw-supervised', id),
    stage = join(staging, id);
  if (!/^[a-f0-9]{32}$/.test(id) || candidate.admission.expiresAt <= Date.now()) deny();
  rootMigrationDirectory(root);
  rootMigrationDirectory(stage);
  const e = rootJson(join(root, 'dispatch-enrollment.json')),
    spec = rootJson(join(root, 'documents.json')),
    roles = rootJson(join(root, 'launch-roles.json')),
    pins = rootJson(join(root, 'execution-pins.json')),
    fullRoles = { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid };
  const manifest = readEngineeringManifest({ root, scopeHash: spec.scopeHash, e, roles: fullRoles, pins });
  const reader = join(root, 'engineering-ready.json'),
    writer = join(root, 'engineering-writer-ready.json'),
    oldReader = readRootMigrationFile(reader, 8192),
    oldWriter = readRootMigrationFile(writer, 8192);
  const old = JSON.parse(oldReader),
    prior = verifyRegistrationReceipt(await client.read(candidate, profileSha256), candidate, profileSha256);
  if (!same(candidate.request, e.request) || !same(candidate.admission, e.admission) || prior.state !== 'ready') deny();
  verifyEngineeringRouteManifest({
    ...manifest,
    ready: old,
    scopeHash: spec.scopeHash,
    e,
    roles: fullRoles,
    pins,
    fresh: false,
  });
  if (old.record.validUntil > Date.now()) return false;
  const writerRecord = (bytes, fresh) => {
    const value = JSON.parse(bytes),
      record = value.record,
      signature = Buffer.from(value.signature ?? '', 'base64'),
      key = createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(pins.pairScope[15], 'base64') });
    if (
      !same(Object.keys(value).sort(), ['record', 'signature']) ||
      !same(Object.keys(record).sort(), ['issuedAt', 'manifestSha256', 'protocol', 'scopeHash']) ||
      record.protocol !== 'ocw-engineering-writer-ready-v1' ||
      record.scopeHash !== spec.scopeHash ||
      record.manifestSha256 !== manifest.manifestSha256 ||
      !Number.isSafeInteger(record.issuedAt) ||
      record.issuedAt > Date.now() ||
      (fresh && Date.now() - record.issuedAt >= 60000) ||
      signature.length !== 64 ||
      signature.toString('base64') !== value.signature ||
      !verify(null, Buffer.from(JSON.stringify(record)), key, signature)
    )
      deny();
    return record;
  };
  const previousWriter = writerRecord(oldWriter, false);
  if (!(await guard()) || !(await gateReady(id))) deny();
  const history = join(stage, 'readiness-renewals');
  if (!lstatSync(history, { throwIfNoEntry: false })) dir(history);
  rootMigrationDirectory(history);
  const previous = readdirSync(history);
  const latest = previous.toSorted().at(-1);
  if (
    latest &&
    (!lstatSync(join(history, latest, 'receipt.json'), { throwIfNoEntry: false }) ||
      rootJson(join(history, latest, 'receipt.json')).newReader !== hash(oldReader))
  )
    deny();
  if (
    previous.length >= 2 ||
    previous.some(
      (n) => !/^renew-[0-9]+$/.test(n) || !lstatSync(join(history, n, 'receipt.json'), { throwIfNoEntry: false }),
    )
  )
    deny();
  const attempt = dir(join(history, 'renew-' + Date.now()));
  const hold = join(root, 'readiness-renewal-hold.json');
  const holdRecord = { id, scopeHash: spec.scopeHash, previousReadySha256: hash(oldReader) };
  put(hold, holdRecord);
  syncDir(root);
  put(join(attempt, 'writer.before.json'), oldWriter, 0, 0, 0o400);
  put(join(attempt, 'reader.before.json'), oldReader, 0, 0, 0o400);
  put(join(attempt, 'intent.json'), {
    id,
    scopeHash: spec.scopeHash,
    controlVersion: e.taskServiceStateVersion,
    oldWriter: hash(oldWriter),
    oldReader: hash(oldReader),
  });
  syncDir(attempt);
  syncDir(history);
  const replace = (target, before, after) => {
    if ((lstatSync(target).mode & 0o7777) !== 0o444 || !readRootMigrationFile(target, 8192).equals(before)) deny();
    const temporary = target + '.renew-' + randomBytes(8).toString('hex');
    put(temporary, after);
    renameSync(temporary, target);
    syncDir(root);
  };
  const writerTimeout = engineeringNativeStartTimeout('ready-writer', e.admission.expiresAt);
  await manager(['start', 'ocw-engineering-ready-writer-' + id + '.service'], writerTimeout);
  const newWriter = readRootMigrationFile(join('/run/ocw-supervised', id, 'engineering-ready-writer.json'), 8192);
  if (writerRecord(newWriter, true).issuedAt <= previousWriter.issuedAt || !(await guard())) deny();
  put(join(attempt, 'writer.after.json'), newWriter, 0, 0, 0o400);
  replace(writer, oldWriter, newWriter);
  const readerTimeout = engineeringNativeStartTimeout('ready', e.admission.expiresAt);
  await manager(['start', 'ocw-engineering-ready-' + id + '.service'], readerTimeout);
  const newReader = readRootMigrationFile(join('/run/ocw-supervised', id, 'engineering-ready.json'), 8192),
    ready = JSON.parse(newReader);
  verifyEngineeringRouteManifest({ ...manifest, ready, scopeHash: spec.scopeHash, e, roles: fullRoles, pins });
  if (ready.record.issuedAt <= old.record.issuedAt || !(await guard())) deny();
  put(join(attempt, 'reader.after.json'), newReader, 0, 0, 0o400);
  put(join(attempt, 'receipt.json'), {
    id,
    scopeHash: spec.scopeHash,
    controlVersion: e.taskServiceStateVersion,
    oldWriter: hash(oldWriter),
    oldReader: hash(oldReader),
    newWriter: hash(newWriter),
    newReader: hash(newReader),
    validUntil: ready.record.validUntil,
    readOnly: true,
  });
  syncDir(attempt);
  replace(reader, oldReader, newReader);
  // Actors already serving the old binding revalidate the fresh file; an
  // inactive actor may be started only after verified local route readiness.
  await startReadyActors(id, root, roles, manifest.manifest, e.admission.expiresAt);
  if (!same(rootJson(hold), holdRecord)) deny();
  unlinkSync(hold);
  syncDir(root);
  return true;
}

/** Prepare infrastructure only, not the runner. The existing model gate
 * verifies the physical runner separately, so a ready gate never authorizes
 * an inference. CAS ready is recorded only after the actual route witness. */
export async function activateEngineeringNative({ candidate, profileSha256, client }) {
  if (process.platform !== 'linux' || process.getuid() !== 0 || candidate.admission.expiresAt <= Date.now()) deny();
  const id = candidate.admission.id;
  if (!/^[a-f0-9]{32}$/.test(id)) deny();
  const root = join('/var/lib/ocw-supervised', id),
    stage = join(staging, id);
  rootMigrationDirectory(root);
  rootMigrationDirectory(stage);
  const promotion = rootJson(join(stage, 'promotion-receipt.json')),
    e = rootJson(join(root, 'dispatch-enrollment.json')),
    spec = rootJson(join(root, 'documents.json')),
    roles = rootJson(join(root, 'launch-roles.json')),
    pins = rootJson(join(root, 'execution-pins.json')),
    manifest = rootJson(join(root, 'engineering-route.json'));
  if (
    promotion.status !== 'promoted-inactive' ||
    promotion.id !== id ||
    promotion.profileSha256 !== profileSha256 ||
    !same(promotion.stateIdentity, identity(root)) ||
    !same(candidate.request, e.request) ||
    !same(candidate.admission, e.admission) ||
    promotion.scopeHash !== dispatchScopeHash(e) ||
    promotion.scopeHash !== spec.scopeHash
  )
    deny();
  const prior = await client.read(candidate, profileSha256);
  if (!prior || prior.state === 'released') deny();
  const readyReceiptPath = join(root, 'provisioner-ready.json');
  if (lstatSync(readyReceiptPath, { throwIfNoEntry: false })) {
    const value = verifyRegistrationReceipt(rootJson(readyReceiptPath), candidate, profileSha256);
    if (value.state !== 'ready' || prior.state !== 'ready') deny();
    return value;
  }
  const runner = 'ocw-supervised-' + id + '.service';
  if (hash(await fingerprintOf(runner, id, e.unitSha256)) !== e.unitCommandSha256) deny();
  const enrollmentIntent = join(stage, 'model-enroll-intent.json'),
    enrollmentReceipt = join(stage, 'model-enroll-receipt.json');
  if (!lstatSync(enrollmentReceipt, { throwIfNoEntry: false })) {
    if (lstatSync(enrollmentIntent, { throwIfNoEntry: false })) deny(); // unknown, never repeat enrollment
    const ledger = join(root, 'model-private/calls.db');
    if (lstatSync(ledger).size !== 0) deny();
    const timeout = engineeringNativeStartTimeout('enroll', candidate.admission.expiresAt);
    put(enrollmentIntent, { id, scopeHash: spec.scopeHash });
    syncDir(stage);
    await manager(['start', 'ocw-enroll-' + id + '.service'], timeout);
    if (lstatSync(ledger).size === 0) deny();
    put(enrollmentReceipt, { id, scopeHash: spec.scopeHash, ledger: identity(ledger) });
    syncDir(stage);
  } else if (
    !same(rootJson(enrollmentReceipt), {
      id,
      scopeHash: spec.scopeHash,
      ledger: identity(join(root, 'model-private/calls.db')),
    })
  )
    deny();
  for (const role of engineeringNativeActivationOrder.prerequisite) await startNativeActor(id, role);
  await awaitEngineeringGateReady(id, candidate.admission.expiresAt);
  const file = join(root, 'engineering-ready.json'),
    writer = join(root, 'engineering-writer-ready.json');
  // One fixed route readiness refresh for this activation. A crash or stale
  // witness holds rather than replaying writes; a dedicated renewer may later
  // rotate only the signed read-only readiness proof.
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    if (!lstatSync(writer, { throwIfNoEntry: false })) {
      const intent = join(stage, 'writer-ready-intent.json');
      if (lstatSync(intent, { throwIfNoEntry: false })) deny(); // unknown; never replay a started one-shot
      const timeout = engineeringNativeStartTimeout('ready-writer', candidate.admission.expiresAt);
      put(intent, { id, scopeHash: spec.scopeHash });
      syncDir(stage);
      await manager(['start', 'ocw-engineering-ready-writer-' + id + '.service'], timeout);
      put(writer, readRootMigrationFile(join('/run/ocw-supervised', id, 'engineering-ready-writer.json'), 8192));
      syncDir(root);
    }
    const intent = join(stage, 'reader-ready-intent.json');
    if (lstatSync(intent, { throwIfNoEntry: false })) deny();
    const timeout = engineeringNativeStartTimeout('ready', candidate.admission.expiresAt);
    put(intent, { id, scopeHash: spec.scopeHash });
    syncDir(stage);
    await manager(['start', 'ocw-engineering-ready-' + id + '.service'], timeout);
    put(file, readRootMigrationFile(join('/run/ocw-supervised', id, 'engineering-ready.json'), 8192));
    syncDir(root);
  }
  readEngineeringRoute({
    root,
    scopeHash: spec.scopeHash,
    e,
    roles: { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid },
    pins,
  });
  if (
    manifest.scopeHash !== spec.scopeHash ||
    hash(await fingerprintOf(runner, id, e.unitSha256)) !== e.unitCommandSha256
  )
    deny();
  await startReadyActors(id, root, roles, manifest, candidate.admission.expiresAt);
  if (candidate.admission.expiresAt <= Date.now()) deny();
  const ready = await client.activate(candidate, profileSha256, hash(readRootMigrationFile(file, 8192)));
  if (verifyRegistrationReceipt(ready, candidate, profileSha256).state !== 'ready') deny();
  put(readyReceiptPath, ready);
  syncDir(root);
  return ready;
}
