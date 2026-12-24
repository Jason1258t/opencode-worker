import {
  lstatSync,
  realpathSync,
  readdirSync,
  openSync,
  closeSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  constants,
  writeFileSync,
  fsyncSync,
  fchmodSync,
  linkSync,
  unlinkSync,
  renameSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { hostname as localHostname } from 'node:os';
import { createHash, createPrivateKey, X509Certificate, randomBytes } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { run } from '../../process.mjs';
import { fileURLToPath } from 'node:url';
import {
  canonicalEngineeringJson,
  ENGINEERING_FILE_BYTES,
  ENGINEERING_TOTAL_BYTES,
  ENGINEERING_DOCUMENT_BYTES,
  readRootMigrationFile,
  rootMigrationDirectory,
  loadEngineeringMigration,
  releasedRegistrationCandidate,
  validatePreRegistrationRetirement,
  remainingOriginBudget,
  validEngineeringRetryBudget,
} from '../common/index.mjs';
import { ordinaryTaskService, ordinarySourceMarker } from '../../ordinary-task-service.mjs';
import { readEngineeringQueueSnapshot } from '../storage/index.mjs';
import { validateEngineeringProjectPolicy } from '../tasks/index.mjs';
import { readProtectedGatewayRegistry } from './gateway-registry.mjs';
import { configuredModelRoute } from '../providers/index.mjs';
import {
  renderEngineeringNative,
  installEngineeringDraftUnit,
  stageEngineeringNativeRoles,
  promoteEngineeringNative,
  activateEngineeringNative,
  renewEngineeringNativeReadiness,
  stopVerifiedRetiredRunner,
  retiredLifecycleQuiescent,
} from './engineering-native-layout.mjs';
import { engineeringRegistrationClient, verifyRegistrationReceipt } from './engineering-registration.mjs';
import { readOrdinaryBrief } from '../../ordinary-tracker-admission.mjs';
import { prepareProtectedEngineeringCandidate } from './engineering-candidate.mjs';

const deny = () => {
  throw Error('Engineering provisioner held');
};
const root = '/var/lib/ocw-supervised';
const configPath = '/etc/ocw/engineering-provisioner.json';
const policyPath = '/etc/ocw/engineering-project-policy.json';
const credentials = process.env.CREDENTIALS_DIRECTORY;
function credentialDirectory() {
  if (
    ![
      '/run/credentials/ocw-engineering-provisioner.service',
      '/run/credentials/ocw-engineering-provisioner-preflight.service',
    ].includes(credentials)
  )
    deny();
  rootMigrationDirectory(credentials);
  return credentials;
}
const decode = (b) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
function readConfig(path, limit = 1048576) {
  if ((lstatSync(path).mode & 0o7777) !== 0o444) deny();
  return decode(readRootMigrationFile(path, limit));
}
function secret(name) {
  if (!['reader-token', 'git-proxy', 'registration-token', 'registration-key'].includes(name)) deny();
  const v = readRootMigrationFile(join(credentialDirectory(), name), 4096).toString('utf8').trim();
  if (!v || /[\r\n\0]/.test(v)) deny();
  return v;
}
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
export function validateProvisionerConfig(c) {
  if (
    !exact(c, [
      'schema',
      'stateDir',
      'controllerUid',
      'controllerGid',
      'migrationPath',
      'source',
      'registrationOrigin',
      'registrationServerSpkiSha256',
      'registrationCaSha256',
      'gitProxyRequired',
    ]) ||
    c.schema !== 1 ||
    !Number.isSafeInteger(c.controllerUid) ||
    c.controllerUid <= 0 ||
    !Number.isSafeInteger(c.controllerGid) ||
    c.controllerGid <= 0 ||
    typeof c.stateDir !== 'string' ||
    !(c.stateDir.startsWith('/var/lib/ocworker/') || c.stateDir.startsWith('/var/lib/ocw-migrations/')) ||
    realpathSync(c.stateDir) !== c.stateDir ||
    typeof c.migrationPath !== 'string' ||
    !(c.migrationPath.startsWith(root + '/') || c.migrationPath.startsWith('/etc/ocw-migrations/')) ||
    c.source?.engineering !== true ||
    typeof c.gitProxyRequired !== 'boolean'
  )
    deny();
  const origin = new URL(c.source.url);
  if (origin.protocol !== 'https:' || origin.origin !== c.source.url || origin.username || origin.password) deny();
  const registration = new URL(c.registrationOrigin);
  if (
    registration.protocol !== 'https:' ||
    registration.origin !== c.registrationOrigin ||
    registration.username ||
    registration.password ||
    c.registrationOrigin === c.source.url ||
    typeof c.registrationServerSpkiSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(c.registrationServerSpkiSha256) ||
    (c.registrationCaSha256 !== null &&
      (typeof c.registrationCaSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(c.registrationCaSha256)))
  )
    deny();
  ordinarySourceMarker(c.source);
  return c;
}
async function readLocal(c, migration) {
  const payload = {
    stateDir: c.stateDir,
    uid: c.controllerUid,
    migrationDigest: migration.digest,
    sourceMarker: ordinarySourceMarker(c.source),
  };
  const result = await run(
    '/usr/bin/setpriv',
    [
      '--reuid=' + c.controllerUid,
      '--regid=' + c.controllerGid,
      '--clear-groups',
      '--no-new-privs',
      '--',
      '/usr/bin/node',
      '/opt/opencode-worker/src/app/engineering-provisioner.mjs',
      'read-local',
      JSON.stringify(payload),
    ],
    { env: { PATH: '/usr/bin:/bin', LANG: 'C', HOME: '/nonexistent' }, timeout: 5000, allowFailure: true },
  );
  if (result.code !== 0 || result.timedOut) deny();
  return decode(Buffer.from(result.stdout));
}

/** Root-maintained mirror plus independently resolved exact public main ref.
 * No git settings, shell fragments or paths from cards are executed. */
async function verifySource(p, proxy) {
  const mirror = join(root, 'mirrors', p.id + '.git');
  rootMigrationDirectory(mirror);
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: '/nonexistent',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    ...(proxy && { https_proxy: proxy }),
  };
  const git = async (args) => {
    const result = await run(
      '/usr/bin/git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'credential.helper=',
        '--no-replace-objects',
        '--literal-pathspecs',
        ...args,
      ],
      { env, timeout: 15000, allowFailure: true },
    );
    if (result.code !== 0 || result.timedOut) deny();
    return result.stdout;
  };
  const found = (
    await git([
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      'ls-remote',
      '--exit-code',
      '--',
      'https://github.com/' + p.repository + '.git',
      p.sourceRef,
    ])
  ).trim();
  const match = /^([a-f0-9]{40})\trefs\/heads\/main$/.exec(found);
  if (!match) deny();
  const commit = match[1];
  if ((await git(['--git-dir=' + mirror, 'rev-parse', '--verify', p.sourceRef])).trim() !== commit) {
    await git([
      '--git-dir=' + mirror,
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      '-c',
      'fetch.fsckobjects=true',
      '-c',
      'transfer.fsckobjects=true',
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--',
      'https://github.com/' + p.repository + '.git',
      p.sourceRef + ':' + p.sourceRef,
    ]);
    if ((await git(['--git-dir=' + mirror, 'rev-parse', '--verify', p.sourceRef])).trim() !== commit) deny();
  }
  const files = [...p.allowedFiles, ...p.checks.flatMap((c) => c.tests)];
  const documents = [];
  rootMigrationDirectory(join(root, 'native-plans'));
  if (p.allowedFiles.length > 6 || new Set(files).size !== files.length) deny();
  for (const file of files) {
    const listing = await git(['--git-dir=' + mirror, 'ls-tree', '-z', commit, '--', file]);
    if (!/^100644 blob [a-f0-9]{40}\t/.test(listing) || listing.split('\t')[1] !== file + '\0') deny();
    if (p.allowedFiles.includes(file)) {
      const oid = listing.slice(12, 52);
      const scratch = mkdtempSync(join(root, 'native-plans', '.source-'));
      try {
        const out = join(scratch, 'blob'),
          fd = openSync(out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try {
          const result = await run(
            '/usr/bin/git',
            ['--git-dir=' + mirror, '--no-replace-objects', 'cat-file', 'blob', oid],
            { env, timeout: 10000, allowFailure: true, stdio: ['ignore', fd, 'pipe'] },
          );
          if (result.code !== 0 || result.timedOut) deny();
        } finally {
          closeSync(fd);
        }
        if (lstatSync(out).size > ENGINEERING_FILE_BYTES) deny();
        const raw = readFileSync(out),
          text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
        if (!Buffer.from(text).equals(raw)) deny();
        documents.push({ path: file, text, sha256: createHash('sha256').update(raw).digest('hex') });
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }
  if (
    documents.reduce((n, f) => n + Buffer.byteLength(f.text), 0) > ENGINEERING_TOTAL_BYTES ||
    Buffer.byteLength(JSON.stringify(documents)) > ENGINEERING_DOCUMENT_BYTES - 16384
  )
    deny();
  return { source: { repository: p.repository, ref: p.sourceRef, commit, verifiedAt: Date.now() }, documents };
}

/** Pure selection from canonical order, exact audited local rows and idle allowed slots. */
export function selectEngineeringCandidate({
  policy,
  registry,
  registrySha256,
  rows,
  local,
  migrationGate,
  outstanding,
  now,
  readEvidence,
  onMissingEvidence = () => {},
}) {
  if (policy.registrySha256 !== registrySha256 || !migrationGate.observe(rows, local.tasks)) deny();
  const busy = new Set([
    ...local.pausedExecutors,
    ...outstanding,
    ...local.tasks.filter((t) => t.status === 'running').map((t) => t.attempts.at(-1)?.executorId),
  ]);
  for (const row of rows) {
    const task = local.tasks.find(
      (t) => t.devId === row.id && t.project === row.project && t.queueGeneration === row.queueGeneration,
    );
    const p = policy.projects.find((p) => p.id === row.project);
    if (
      !p ||
      !task ||
      task.status !== 'pending' ||
      task.recovery ||
      task.cancelRequested ||
      task.waitNetwork ||
      !Array.isArray(task.attempts) ||
      task.attempts.length ||
      (task.notBefore !== undefined && (!Number.isSafeInteger(task.notBefore) || task.notBefore > now)) ||
      row.status !== 'queued' ||
      row.workerMayTake !== true ||
      row.claimId !== null ||
      row.claimHolder !== null ||
      task.blockedReason ||
      task.trackerQueueHold ||
      !migrationGate.allows(task, row) ||
      p.allowedFiles.length > 6
    )
      continue;
    const retryBudget = remainingOriginBudget(migrationGate.records(), task.id);
    if (retryBudget !== null && !validEngineeringRetryBudget(retryBudget, task.queueGeneration, task.id)) continue;
    for (const choice of p.routes) {
      if (busy.has(choice.executorId)) continue;
      let route;
      try {
        route = configuredModelRoute(registry, choice.executorId, choice.modelId, now);
        if (route.networkProfile !== choice.networkProfile) continue;
      } catch {
        continue;
      }
      const assignment = task.queueAssignment;
      if (
        assignment?.queueGeneration === task.queueGeneration &&
        (assignment.requiresPilot || !['shared', route.executorId].includes(assignment.executorId))
      )
        continue;
      try {
        const evidence = readEvidence(route);
        if (freshRouteEvidence(evidence, route, registrySha256, now)) return { task, row, p, choice, evidence };
      } catch {
        /* no proof is not a valid route */
      }
      onMissingEvidence({ task, row, p, choice, route });
    }
  }
  return null;
}

export function freshRouteEvidence(evidence, route, registrySha256, now) {
  return (
    exact(evidence, [
      'registrySha256',
      'gatewayId',
      'providerId',
      'modelId',
      'networkProfile',
      'verifiedAt',
      'freeUntil',
      'tools',
      'freeOnly',
    ]) &&
    evidence.registrySha256 === registrySha256 &&
    evidence.modelId === route.modelId &&
    evidence.gatewayId === route.gatewayId &&
    evidence.providerId === route.providerId &&
    evidence.networkProfile === route.networkProfile &&
    evidence.freeOnly === true &&
    evidence.tools === true &&
    Number.isSafeInteger(evidence.verifiedAt) &&
    evidence.verifiedAt <= now &&
    now - evidence.verifiedAt <= 60000 &&
    Number.isSafeInteger(evidence.freeUntil) &&
    evidence.freeUntil <= route.freeUntil &&
    evidence.freeUntil > now
  );
}

// Only the already owner-approved independent synthetic tool probes are
// eligible. No generic arbitrary command, secret scope, or provider fallback.
function approvedProbeRoute(route) {
  if (route.freeUntil !== 1798711200000) return null;
  if (
    route.executorId === 'freellmapi' &&
    route.providerId === 'sybil' &&
    route.gatewayId === 'sybil-api' &&
    route.modelId === 'sybil-1214' &&
    route.networkProfile === 'direct-sybil' &&
    route.upstreamModel === 'deepseek-ai/DeepSeek-V4.1-Flash-1214'
  )
    return 'sybil';
  if (
    route.executorId === 'main' &&
    route.providerId === 'nvidia' &&
    route.gatewayId === 'nvidia-api' &&
    route.modelId === 'nvidia-nemotron-super' &&
    route.networkProfile === 'nvidia-tunnel' &&
    route.upstreamModel === 'nvidia/nemotron-3.5-super-vl-120b-a12b'
  )
    return 'nvidia';
  return null;
}
export function demandProbeKey({ task, row, route, registrySha256 }) {
  if (
    !approvedProbeRoute(route) ||
    !/^[a-f0-9]{64}$/.test(registrySha256) ||
    task.id === undefined ||
    row.id !== task.devId ||
    row.queueGeneration !== task.queueGeneration
  )
    return null;
  return createHash('sha256')
    .update(canonicalEngineeringJson([task.id, row.id, row.queueGeneration, route.modelId, registrySha256]))
    .digest('hex');
}

// A reservation is a single winner even when two root invocations have
// byte-identical timestamps. A partial write is permanently held; the caller
// may start the unit only after the new directory entry is durable.
export function claimDemandProbe(path, value) {
  let fd;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify(value));
    fchmodSync(fd, 0o444);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
  return true;
}

async function refreshDemandedRoute(demand, registrySha256, guard) {
  const key = demandProbeKey({ ...demand, registrySha256 });
  if (!key || Date.now() >= demand.route.freeUntil || !(await guard())) return false;
  const dir = join(root, 'route-evidence');
  rootMigrationDirectory(dir);
  const stamp = join(dir, '.demand-' + key + '.json');
  if (lstatSync(stamp, { throwIfNoEntry: false })) return false;
  const provider = approvedProbeRoute(demand.route),
    unit = 'ocw-' + provider + '-route-probe.service';
  const probeUnit = '/etc/systemd/system/' + unit;
  if (provider === 'sybil') {
    const probeProgram = '/opt/ocw-route-probe/sybil-probe.mjs';
    for (const [path, expected] of [
      [probeUnit, '5129b41e4b6f61b11041b9656dd6d454f58c442594511769751fcdad56aea84f'],
      [probeProgram, 'e806c642a7fd31a0a955e4d38ef40244a4cbf7c1ee28d337f92dfa592d614e51'],
    ]) {
      if (createHash('sha256').update(readRootMigrationFile(path, 65536)).digest('hex') !== expected) deny();
    }
  } else if (provider === 'nvidia') {
    if (
      !readRootMigrationFile(probeUnit, 65536).equals(
        readRootMigrationFile('/opt/opencode-worker/deploy/engineering-provisioner/' + unit, 65536),
      )
    )
      deny();
    readRootMigrationFile('/opt/opencode-worker/tools/nvidia-route-probe.mjs', 65536);
  } else deny();
  const systemctl = async (args, timeout = 10000) => {
    const r = await run('/usr/bin/systemctl', args, {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      timeout,
      allowFailure: true,
    });
    if (r.code !== 0 || r.timedOut) deny();
    return r.stdout.trim();
  };
  if (
    (await systemctl(['show', '--value', '-p', 'FragmentPath', unit])) !== probeUnit ||
    (await systemctl(['show', '--value', '-p', 'DropInPaths', unit])) !== '' ||
    (await systemctl(['show', '--value', '-p', 'ActiveState', unit])) !== 'inactive'
  )
    return false;
  if (!(await guard())) return false;
  // Persist the attempt BEFORE any paid/free network side effect. A crash or
  // unknown response holds this exact queue generation instead of repeating.
  const startedAt = Date.now();
  if (
    !claimDemandProbe(stamp, {
      schema: 1,
      key,
      queueId: demand.task.id,
      devId: demand.row.id,
      generation: demand.row.queueGeneration,
      registrySha256,
      modelId: demand.route.modelId,
      startedAt,
    })
  )
    return false;
  await systemctl(['start', unit], 55000);
  if ((await systemctl(['show', '--value', '-p', 'Result', unit])) !== 'success') return false;
  const output = '/run/ocw-' + provider + '-route-probe.json',
    st = lstatSync(output);
  if (st.uid !== 0 || (st.mode & 0o7777) !== 0o600) return false;
  const evidence = decode(readRootMigrationFile(output, 16384));
  if (!freshRouteEvidence(evidence, demand.route, registrySha256, Date.now()) || evidence.verifiedAt < startedAt)
    return false;
  const path = join(dir, demand.route.modelId + '.json');
  if (lstatSync(path, { throwIfNoEntry: false })) readConfig(path, 16384);
  const temp = path + '.' + randomBytes(8).toString('hex');
  immutableWrite(temp, evidence);
  try {
    renameSync(temp, path);
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
  const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
  return true;
}

function preRegistrationTombstoned(migration, c) {
  const path = join(root, 'pre-registration-retirements', c.admission.id + '.signed.json');
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  rootMigrationDirectory(join(root, 'pre-registration-retirements'));
  if ((lstatSync(path).mode & 0o7777) !== 0o400) deny();
  const envelope = decode(readRootMigrationFile(path, 1048576)),
    old = migration.records().find((p) => p.seed.queueId === c.request.queueId)?.seed;
  if (!old || !same(envelope.record?.candidate, c)) deny();
  validatePreRegistrationRetirement(
    {
      schema: 1,
      kind: 'pre-registration-cancelled-v1',
      priorTaskSha256: old.taskSha256,
      finalEnvelope: envelope,
      poolPublicKey: readRootMigrationFile('/etc/ocw-supervised/pool-signing.pub', 8192).toString('utf8'),
    },
    old,
    c.input.taskRef.slice(0, c.input.taskRef.lastIndexOf(':') + 1),
  );
  return true;
}
function outstandingCandidates(migration) {
  const registeredRetirements = migration.records();
  const dir = join(root, 'candidates');
  rootMigrationDirectory(dir);
  return readdirSync(dir)
    .filter((n) => /^[a-f0-9]{64}\.json$/.test(n))
    .map((n) => {
      const c = readConfig(join(dir, n));
      // Expiry is not proof of no effect. Until server-issued release/terminal
      // receipts are integrated, every issued candidate continues to hold its slot.
      if (c.schema !== 1 || !['main', 'freellmapi'].includes(c.request?.executorId)) deny();
      return c;
    })
    .filter((c) => {
      const id = c.admission.id;
      if (releasedRegistrationCandidate(registeredRetirements, c)) return false;
      const state = join(root, id),
        releasePath = join(state, 'provisioner-released.json'),
        actorsPath = join(root, 'pool-retirements', id + '.actors-stopped.json');
      if (!lstatSync(releasePath, { throwIfNoEntry: false }) || !lstatSync(actorsPath, { throwIfNoEntry: false }))
        return true;
      const registration = readConfig(join(state, 'provisioner-registration.json'), 16384);
      const release = verifyRegistrationReceipt(readConfig(releasePath, 16384), c, registration.profileSha256);
      const actors = readConfig(actorsPath, 16384),
        spec = readConfig(join(state, 'documents.json'), ENGINEERING_DOCUMENT_BYTES);
      if (
        release.state !== 'released' ||
        actors.id !== id ||
        actors.scopeHash !== spec.scopeHash ||
        actors.physical !== 'released' ||
        actors.actors !== 'stopped'
      )
        deny();
      return false;
    });
}

function poolState(local) {
  const value = readConfig(join(root, 'pool.json'), 65536);
  const legacy = Array.isArray(value);
  const ids = legacy ? value : value?.record?.slots?.map((s) => s.id);
  if (
    !Array.isArray(ids) ||
    ids.some((id) => !/^[a-f0-9]{32}$/.test(id)) ||
    new Set(ids).size !== ids.length ||
    ids.length > 2
  )
    deny();
  const marker = legacy ? JSON.stringify(value) : canonicalEngineeringJson(value);
  const applied =
    local.poolMarker === marker &&
    (legacy ||
      (local.poolHistory?.version === value.record.version &&
        local.poolHistory?.digest === createHash('sha256').update(marker).digest('hex')));
  return { legacy, ids, applied, marker };
}
async function rootPoolTool(args) {
  const result = await run('/usr/bin/node', ['/opt/opencode-worker/tools/engineering-pool-transition.mjs', ...args], {
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' },
    timeout: 30000,
    allowFailure: true,
  });
  if (result.code !== 0 || result.timedOut) deny();
  return decode(Buffer.from(result.stdout));
}
const poolConfig = '/etc/ocw-direct/config.json';
async function publishPool(ids) {
  if (ids.length > 2 || new Set(ids).size !== ids.length) deny();
  return rootPoolTool(['publish', poolConfig, ...(ids.length ? ['--slots', ...ids] : ['--empty'])]);
}
function registeredClient(cfg) {
  let ca;
  if (cfg.registrationCaSha256 !== null) {
    ca = readRootMigrationFile('/etc/ocw/provisioner/registration-ca.pem', 65536);
    if (createHash('sha256').update(ca).digest('hex') !== cfg.registrationCaSha256) deny();
  }
  return engineeringRegistrationClient({
    origin: cfg.registrationOrigin,
    token: secret('registration-token'),
    privateKey: readRootMigrationFile(join(credentialDirectory(), 'registration-key'), 4096),
    serverSpkiSha256: cfg.registrationServerSpkiSha256,
    ca,
  });
}
async function releaseRetiredCandidate(id, retirement) {
  const state = join(root, id);
  const candidatePath = join(state, 'candidate.json');
  if (!lstatSync(candidatePath, { throwIfNoEntry: false })) return; // verified legacy scope, not dynamic registry
  const candidate = readConfig(candidatePath, 1048576),
    reg = readConfig(join(state, 'provisioner-registration.json'), 16384);
  const e = readConfig(join(state, 'dispatch-enrollment.json'), 65536);
  if (
    !same(e.request, candidate.request) ||
    retirement.id !== id ||
    retirement.scopeHash !== readConfig(join(state, 'documents.json'), ENGINEERING_DOCUMENT_BYTES).scopeHash
  )
    deny();
  const cfg = validateProvisionerConfig(readConfig(configPath));
  if (e.taskServiceOrigin !== cfg.source.url) deny();
  const client = registeredClient(cfg);
  const released = await client.release(candidate, reg.profileSha256, retirement);
  const releasedPath = join(state, 'provisioner-released.json');
  if (!lstatSync(releasedPath, { throwIfNoEntry: false })) immutableWrite(releasedPath, released);
  else if (!same({ ...readConfig(releasedPath, 16384), replayed: released.replayed }, released)) deny();
}
async function retirePoolMembers(local, pool) {
  if (!pool.applied) return false;
  const retired = [];
  for (const id of pool.ids) {
    const active = local.tasks.some((t) => t.status === 'running' && t.attempts.at(-1)?.supervisedId === id);
    const terminal = local.tasks.some(
      (t) => ['completed', 'failed', 'cancelled'].includes(t.status) && t.attempts.some((a) => a.supervisedId === id),
    );
    if (active || (!terminal && !pool.legacy)) continue;
    try {
      await rootPoolTool(['retirement', poolConfig, id]);
      const retirement = readConfig(join(root, 'pool-retirements', id + '.json'), 16384);
      await releaseRetiredCandidate(id, retirement);
      retired.push(id);
    } catch {
      /* Unknown physical/canonical effect remains held. */
    }
  }
  if (!retired.length) return false;
  // Initial legacy conversion is intentionally all-or-nothing. The owner
  // can retain legacy active lanes under the old marker; cannot reinterpret them.
  if (pool.legacy && retired.length !== pool.ids.length) return false;
  await publishPool(pool.ids.filter((id) => !retired.includes(id)));
  return true; // wait independently for controller applied marker on next tick
}
async function stopRetiredActors(pool) {
  if (pool.legacy || !pool.applied) return false;
  const dir = join(root, 'pool-retirements');
  rootMigrationDirectory(dir);
  for (const name of readdirSync(dir).filter((n) => /^[a-f0-9]{32}\.json$/.test(n))) {
    const id = name.slice(0, 32),
      receipt = readConfig(join(dir, name), 16384);
    if (pool.ids.includes(id) || receipt.id !== id || receipt.physical !== 'released') continue;
    const marker = join(dir, id + '.actors-stopped.json');
    if (lstatSync(marker, { throwIfNoEntry: false })) continue;
    const state = join(root, id);
    if (
      lstatSync(join(state, 'candidate.json'), { throwIfNoEntry: false }) &&
      !lstatSync(join(state, 'provisioner-released.json'), { throwIfNoEntry: false })
    )
      deny();
    const systemctl = async (args) => {
      const r = await run('/usr/bin/systemctl', args, {
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        timeout: 15000,
        allowFailure: true,
      });
      if (r.code !== 0 || r.timedOut) deny();
      return r.stdout.trim();
    };
    if (!(await retiredLifecycleQuiescent(id, systemctl))) return false;
    await stopVerifiedRetiredRunner(receipt, systemctl);
    for (const role of [
      'gate',
      'engineering-attest',
      'engineering-semantic',
      'admission',
      'pair',
      'witness',
      'observer',
      'broker',
    ]) {
      const unit = 'ocw-' + role + '-' + id + '.service';
      if ((await systemctl(['show', '--value', '-p', 'LoadState', unit])) === 'not-found') continue;
      if ((await systemctl(['show', '--value', '-p', 'ActiveState', unit])) !== 'inactive')
        await systemctl(['stop', unit]);
      // systemd stop leaves a previously failed, already-dead actor in failed
      // state. Normalize only the exact independently retired unit after
      // checking there is no tracked process or cgroup; never touch a runner.
      if ((await systemctl(['show', '--value', '-p', 'ActiveState', unit])) === 'failed') {
        if (
          (await systemctl(['show', '--value', '-p', 'MainPID', unit])) !== '0' ||
          (await systemctl(['show', '--value', '-p', 'ControlGroup', unit])) !== ''
        )
          deny();
        await systemctl(['reset-failed', unit]);
      }
      if ((await systemctl(['show', '--value', '-p', 'ActiveState', unit])) !== 'inactive') deny();
    }
    immutableWrite(marker, { schema: 1, id, scopeHash: receipt.scopeHash, physical: 'released', actors: 'stopped' });
  }
  return true;
}
/** Dynamic native scopes are minted only after authenticated unpause.
 * Pool membership changes do not mutate the operator control version. */
export function engineeringNativeControlVersion(local) {
  if (local?.paused !== false || !Number.isSafeInteger(local.controlVersion) || local.controlVersion < 1) deny();
  return local.controlVersion;
}
async function publishReady(candidate, pool, c, migration) {
  const id = candidate.admission.id;
  if (pool.ids.includes(id)) return true;
  const local = await readLocal(c, migration);
  const plan = readConfig(join(root, 'native-plans', id + '.json'), 2 * 1024 * 1024);
  if (!same(plan.candidate, candidate)) deny();
  if (local.paused || engineeringNativeControlVersion(local) !== plan.publicScope.scope.stateVersion) return false;
  const currentPool = poolState(local);
  if (!currentPool.applied || currentPool.marker !== pool.marker || !same(currentPool.ids, pool.ids)) return false;
  if (pool.legacy || !pool.applied || pool.ids.length >= 2) return false;
  for (const other of pool.ids) {
    const e = readConfig(join(root, other, 'dispatch-enrollment.json'), 65536);
    if (e.request.executorId === candidate.request.executorId) return false;
  }
  await publishPool([...pool.ids, id]);
  return true;
}

/** One isolated, idempotent preparation tick. May install and ready fixed infrastructure units, never the runner or pool. */
export async function provisionEngineeringCandidate() {
  if (process.platform !== 'linux' || process.getuid() !== 0) deny();
  const c = validateProvisionerConfig(readConfig(configPath));
  const policy = validateEngineeringProjectPolicy(readConfig(policyPath));
  const { registry, sha256 } = readProtectedGatewayRegistry();
  const migration = loadEngineeringMigration(c.migrationPath, {
    stateDir: c.stateDir,
    uid: c.controllerUid,
    sourceMarker: ordinarySourceMarker(c.source),
  });
  const tracker = ordinaryTaskService({ ordinaryTaskService: c.source }, { OCW_TASK_TOKEN: secret('reader-token') });
  const rows = await tracker.queued();
  const local = await readLocal(c, migration);
  const pool = poolState(local);
  if (!pool.applied) return null;
  if (await retirePoolMembers(local, pool)) return null;
  if (pool.legacy || !(await stopRetiredActors(pool)) || local.paused) return null;
  const readEvidence = (route) => readConfig(join(root, 'route-evidence', route.modelId + '.json'), 16384);
  const outstanding = outstandingCandidates(migration);
  for (const candidate of outstanding) {
    if (preRegistrationTombstoned(migration, candidate)) continue;
    const id = candidate.admission.id;
    if (candidate.admission.expiresAt <= Date.now()) continue;
    if (lstatSync(join(root, id, 'provisioner-ready.json'), { throwIfNoEntry: false })) {
      if (!pool.ids.includes(id) && (await publishReady(candidate, pool, c, migration))) return candidate;
      if (pool.ids.includes(id)) {
        const ready = readConfig(join(root, id, 'engineering-ready.json'), 8192);
        // Running tasks are intentionally not renewed: their independent
        // delivery/reconciliation uses historical signed route evidence.
        if (ready.record.validUntil <= Date.now()) {
          const plan = readConfig(join(root, 'native-plans', id + '.json'), 2 * 1024 * 1024);
          if (!same(plan.candidate, candidate)) deny();
          const guard = async () => {
            const current = await readLocal(c, migration),
              currentPool = poolState(current),
              rows = await tracker.queued();
            const t = current.tasks.find((t) => t.id === candidate.request.queueId);
            const row = rows.find((r) => r.id === candidate.input.devId);
            return (
              !current.paused &&
              current.controlVersion === plan.publicScope.scope.stateVersion &&
              currentPool.applied &&
              currentPool.marker === pool.marker &&
              Array.isArray(current.intentIds) &&
              !current.intentIds.includes(id) &&
              t?.status === 'pending' &&
              t.attempts.length === 0 &&
              !current.pausedExecutors.includes(candidate.request.executorId) &&
              !!row &&
              migration.observe(rows, current.tasks) &&
              migration.allows(t, row)
            );
          };
          try {
            if (
              (await guard()) &&
              (await renewEngineeringNativeReadiness({
                candidate,
                profileSha256: readConfig(join(root, id, 'provisioner-ready.json'), 16384).profileSha256,
                client: registeredClient(c),
                guard,
              }))
            )
              return candidate;
          } catch {
            /* preserved old/partial proof is held; never recreate a scope */
          }
        }
      }
      continue;
    }
    if (lstatSync(join(root, 'native-plans', id + '.json'), { throwIfNoEntry: false })) {
      try {
        await finishEngineeringNativePlan(id);
        if (await publishReady(candidate, pool, c, migration)) return candidate;
      } catch {
        /* exact same candidate held; other lane may progress */
      }
    }
  }
  let chosen = null;
  for (const candidate of outstanding) {
    if (preRegistrationTombstoned(migration, candidate)) continue;
    if (
      candidate.admission.expiresAt <= Date.now() ||
      lstatSync(join(root, 'native-plans', candidate.admission.id + '.json'), { throwIfNoEntry: false })
    )
      continue;
    const exactRow = rows.find(
      (r) =>
        r.id === candidate.input.devId &&
        r.rev === candidate.input.expectedRev &&
        r.queueGeneration === candidate.input.generation,
    );
    const task = local.tasks.find((t) => t.id === candidate.input.queueId);
    const p = policy.projects.find((p) => p.id === candidate.input.project);
    const choice = p?.routes.find(
      (r) => r.executorId === candidate.input.executorId && r.modelId === candidate.input.modelId,
    );
    if (
      !exactRow ||
      !task ||
      !p ||
      !choice ||
      local.pausedExecutors.includes(choice.executorId) ||
      !migration.observe(rows, local.tasks) ||
      !migration.allows(task, exactRow)
    )
      continue;
    try {
      const evidence = readEvidence(choice);
      chosen = { task, row: exactRow, p, choice, evidence };
      break;
    } catch {
      /* preserve existing intent */
    }
  }
  const demands = [];
  chosen ??= selectEngineeringCandidate({
    policy,
    registry,
    registrySha256: sha256,
    rows,
    local,
    migrationGate: migration,
    outstanding: [
      ...outstanding.map((c) => c.request.executorId),
      ...pool.ids.map((id) => readConfig(join(root, id, 'dispatch-enrollment.json'), 65536).request.executorId),
    ],
    now: Date.now(),
    readEvidence,
    onMissingEvidence: (demand) => demands.push(demand),
  });
  if (!chosen) {
    for (const demand of demands) {
      if (
        await refreshDemandedRoute(demand, sha256, async () => {
          const current = await readLocal(c, migration),
            currentPool = poolState(current),
            currentRows = await tracker.queued();
          if (
            current.paused ||
            !currentPool.applied ||
            currentPool.marker !== pool.marker ||
            current.pausedExecutors.includes(demand.choice.executorId) ||
            !migration.observe(currentRows, current.tasks)
          )
            return false;
          const task = current.tasks.find((t) => t.id === demand.task.id),
            row = currentRows.find((r) => r.id === demand.row.id);
          return (
            !!task &&
            !!row &&
            row.rev === demand.row.rev &&
            row.queueGeneration === demand.row.queueGeneration &&
            task.status === 'pending' &&
            task.attempts.length === 0 &&
            !task.trackerQueueHold &&
            migration.allows(task, row)
          );
        })
      )
        break;
    }
    return null;
  }
  const { task, row, p, choice } = chosen;
  const { source, documents } = await verifySource(p, c.gitProxyRequired ? secret('git-proxy') : undefined);
  let selected;
  const candidate = await prepareProtectedEngineeringCandidate({
    migrationGate: migration,
    readVerified: async () => {
      // Re-read both authorities after git verification; a change, not just missing
      // queue data, invalidates the first view. Exact CAS registration is later.
      const currentRows = await tracker.queued(),
        currentLocal = await readLocal(c, migration);
      if (
        currentLocal.paused ||
        currentLocal.pausedExecutors.includes(choice.executorId) ||
        !migration.observe(currentRows, currentLocal.tasks)
      )
        deny();
      const q = currentRows.find((r) => r.id === row.id),
        t = currentLocal.tasks.find((t) => t.id === task.id);
      if (!q || !t || q.rev !== row.rev || q.queueGeneration !== row.queueGeneration || !migration.allows(t, q)) deny();
      selected = { task: t, row: q, controlVersion: engineeringNativeControlVersion(currentLocal) };
      return {
        taskRef: tracker.ref(q.id),
        task: t,
        row: q,
        source,
        files: p.allowedFiles,
        executorId: choice.executorId,
        modelId: choice.modelId,
        evidence: readEvidence({ modelId: choice.modelId }),
      };
    },
  });
  const result = await prepareEngineeringNativePlan({ candidate, selected, documents, tracker, origin: c.source.url });
  await finishEngineeringNativePlan(result.candidate.admission.id);
  return (await publishReady(result.candidate, pool, c, migration)) ? result.candidate : null;
}

function immutableWrite(path, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (lstatSync(path, { throwIfNoEntry: false })) {
    if (!readRootMigrationFile(path, 2 * 1024 * 1024).equals(bytes)) deny();
    return;
  }
  const temp = path + '.' + randomBytes(8).toString('hex');
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fchmodSync(fd, 0o444);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  } finally {
    unlinkSync(temp);
  }
  if (!readRootMigrationFile(path, 2 * 1024 * 1024).equals(bytes)) deny();
  const parent = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

// Reuse only the root controller's existing scoped hosts bind. Never route a
// model/runner or an arbitrary task-supplied hostname through this override.
export function validCanonicalHostsMap(bytes, origin, machine = localHostname()) {
  const hostname = new URL(origin).hostname;
  if (new URL(origin).protocol !== 'https:' || typeof bytes !== 'string') return false;
  const local = new Map([
    ['127.0.0.1', ['localhost']],
    ['127.0.1.1', [machine]],
    ['::1', ['ip6-localhost', 'ip6-loopback']],
    ['fe00::0', ['ip6-localnet']],
    ['ff00::0', ['ip6-mcastprefix']],
    ['ff02::1', ['ip6-allnodes']],
    ['ff02::2', ['ip6-allrouters']],
  ]);
  let canonical = 0;
  for (const line of bytes.split(/\r?\n/)) {
    const words = line.split('#')[0].trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const [ip, ...names] = words;
    if (!names.length) return false;
    if (names.includes(hostname)) {
      const parts = ip.split('.').map(Number);
      if (
        names.length !== 1 ||
        !/^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip) ||
        parts[1] < 64 ||
        parts[1] > 127 ||
        parts.some((x) => !Number.isInteger(x) || x < 0 || x > 255)
      )
        return false;
      canonical++;
    } else if (!local.has(ip) || !names.every((name) => local.get(ip).includes(name))) return false;
  }
  return canonical === 1;
}
async function canonicalControllerHosts(origin) {
  const result = await run(
    '/usr/bin/systemctl',
    ['show', '--value', '-p', 'BindReadOnlyPaths', 'ocw-controller.service'],
    {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      timeout: 5000,
      allowFailure: true,
    },
  );
  if (result.code !== 0 || result.timedOut) deny();
  const value = result.stdout.trim();
  if (!value) return false;
  if (!['/etc/ocw-direct/hosts:/etc/hosts', '/etc/ocw-direct/hosts:/etc/hosts:rbind'].includes(value)) deny();
  const path = '/etc/ocw-direct/hosts';
  if (
    (lstatSync(path).mode & 0o7777) !== 0o644 ||
    !validCanonicalHostsMap(readRootMigrationFile(path, 16384).toString('utf8'), origin)
  )
    deny();
  return true;
}

/** Native draft and public scope prepared automatically with root-preapproved template.
 * Server-side profile builder consumes only publicScope, never local plan/credentials. */
async function prepareEngineeringNativePlan({ candidate, selected, documents, tracker, origin }) {
  if (process.getuid() !== 0 || !selected) deny();
  const id = candidate.admission.id,
    base = join(root, 'native-plans');
  rootMigrationDirectory(base);
  if ((lstatSync(base).mode & 0o7777) !== 0o700) deny();
  const path = join(base, id + '.json');
  if (lstatSync(path, { throwIfNoEntry: false })) {
    const plan = readConfig(path, 2 * 1024 * 1024);
    if (!same(plan.candidate, candidate)) deny();
    return plan;
  }
  const templateDir = join('/etc/ocw/provisioner/native', candidate.request.executorId, candidate.request.project);
  const t = readConfig(join(templateDir, 'native.json'));
  if (
    !exact(t, ['roles', 'primaryGids', 'gitAccess', 'routePolicy', 'workerRevision', 'adapterSha256', 'criterion']) ||
    typeof t.criterion !== 'string' ||
    !t.criterion.trim() ||
    t.criterion.length > 1024
  )
    deny();
  const { brief } = await readOrdinaryBrief({
    tracker,
    task: selected.task,
    profile: candidate.profile,
    attempt: { ordinaryAdmission: { trackerRev: candidate.request.expectedRev } },
  });
  const input = {
    candidate,
    task: selected.task,
    row: selected.row,
    roles: t.roles,
    files: documents,
    brief,
    routePolicy: t.routePolicy,
    gitAccess: t.gitAccess,
    workerRevision: t.workerRevision,
    adapterSha256: t.adapterSha256,
    taskServiceOrigin: origin,
    taskServiceStateVersion: selected.controlVersion,
    canonicalHosts: await canonicalControllerHosts(origin),
    now: Date.now(),
  };
  const draft = renderEngineeringNative(input),
    nativeFingerprint = await installEngineeringDraftUnit(draft);
  const sealed = renderEngineeringNative({ ...input, nativeFingerprint });
  const cert = new X509Certificate(readRootMigrationFile(join(templateDir, 'bridge-cert'), 65536));
  const publicScope = {
    schema: 1,
    admissionId: id,
    scope: { taskId: candidate.input.devId, stateVersion: input.taskServiceStateVersion, request: candidate.request },
    policy: { commit: candidate.input.sourceCommit, artifact: null, criterion: t.criterion },
    bridge: {
      origin: 'https://127.0.0.1:' + t.roles.port,
      admissionId: id,
      rootScopeHash: sealed.documents.scopeHash,
      runnerUid: t.roles.runnerUid,
      boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
      serverSpkiSha256: createHash('sha256')
        .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
        .digest('hex'),
    },
  };
  const plan = { schema: 1, candidate, sealed, primaryGids: t.primaryGids, publicScope };
  immutableWrite(path, plan);
  return plan;
}

/** After the protected server profile builder returns exact pins, continue the
 * same candidate without manual per-task layout. No pool update or runner start.
 */
export async function finishEngineeringNativePlan(id) {
  if (process.platform !== 'linux' || process.getuid() !== 0 || !/^[a-f0-9]{32}$/.test(id)) deny();
  const plan = readConfig(join(root, 'native-plans', id + '.json'), 2 * 1024 * 1024);
  const { candidate, sealed, primaryGids } = plan;
  if (candidate.admission.id !== id || sealed.id !== id || candidate.admission.expiresAt <= Date.now()) deny();
  const cfg = validateProvisionerConfig(readConfig(configPath));
  if (sealed.dispatchEnrollment.taskServiceOrigin !== cfg.source.url) deny();
  const client = registeredClient(cfg);
  const serverProfiles = join(root, 'server-profiles');
  rootMigrationDirectory(serverProfiles);
  const profilePath = join(serverProfiles, id + '.json');
  const native = {
    rootScopeHash: plan.publicScope.bridge.rootScopeHash,
    boot: plan.publicScope.bridge.boot,
    runnerUid: plan.publicScope.bridge.runnerUid,
    stateVersion: plan.publicScope.scope.stateVersion,
  };
  const { profile, receipt: registration } = await client.stage(candidate, native);
  immutableWrite(profilePath, profile);
  if (registration.state === 'released') deny();
  const target = join(root, 'native-staging', id);
  if (!lstatSync(target, { throwIfNoEntry: false })) {
    if (registration.state !== 'registered') deny();
    let sybilAccount;
    if (candidate.request.engineeringScope.providerRoute) {
      const p = join('/etc/ocw/provisioner/native', candidate.request.executorId, candidate.request.project);
      const upstream = readRootMigrationFile(join(p, 'upstream'), 4096).toString('utf8').trim();
      const d = lstatSync(join(root, 'sybil-account')),
        f = lstatSync(join(root, 'sybil-account/account.db'));
      sybilAccount = {
        scopeHash: sealed.documents.scopeHash,
        accountIdentity: createHash('sha256').update(upstream).digest('hex'),
        directory: [d.dev, d.ino],
        file: [f.dev, f.ino],
        initialize: false,
      };
    }
    await stageEngineeringNativeRoles({
      sealed,
      pins: profile.pins,
      primaryGids,
      sybilAccount,
      candidate,
      registration,
    });
  }
  if (registration.state === 'registered')
    await promoteEngineeringNative({ candidate, profileSha256: profile.profileSha256, client });
  return activateEngineeringNative({ candidate, profileSha256: profile.profileSha256, client });
}

/** Read-only protected installation preflight; does not mint or install. */
export async function preflightEngineeringProvisioner() {
  if (process.platform !== 'linux' || process.getuid() !== 0) deny();
  const c = validateProvisionerConfig(readConfig(configPath));
  const policy = validateEngineeringProjectPolicy(readConfig(policyPath));
  const { registry, sha256 } = readProtectedGatewayRegistry();
  if (
    policy.registrySha256 !== sha256 ||
    !/^tfcv_[A-Za-z0-9_-]{43}$/.test(secret('registration-token')) ||
    createPrivateKey(readRootMigrationFile(join(credentialDirectory(), 'registration-key'), 4096)).asymmetricKeyType !==
      'ed25519'
  )
    deny();
  secret('reader-token');
  if (c.gitProxyRequired) secret('git-proxy');
  registeredClient(c);
  for (const name of [
    'candidates',
    'native-plans',
    'native-staging',
    'server-profiles',
    'mirrors',
    'route-evidence',
    'pool-retirements',
  ])
    rootMigrationDirectory(join(root, name));
  if ((lstatSync(join(root, 'native-plans')).mode & 0o7777) !== 0o700) deny();
  for (const parent of ['/etc/ocw-supervised', '/run/ocw-supervised', '/run/systemd/system'])
    rootMigrationDirectory(parent);
  const routes = [];
  for (const p of policy.projects) {
    rootMigrationDirectory(join(root, 'mirrors', p.id + '.git'));
    for (const choice of p.routes) {
      const route = configuredModelRoute(registry, choice.executorId, choice.modelId, Date.now());
      const template = join('/etc/ocw/provisioner/native', choice.executorId, p.id);
      rootMigrationDirectory(template);
      if ((lstatSync(template).mode & 0o7777) !== 0o700 || route.networkProfile !== choice.networkProfile) deny();
      readConfig(join(template, 'native.json'));
      for (const name of [
        'upstream',
        'proxy.env',
        'bridge-key',
        'bridge-cert',
        'bridge-ca',
        'process-witness-key',
        'admission-token',
        'operator-key',
        'effect-key',
        'semantic-key',
        'controller-key',
        'git-deploy-key',
        'git-known-hosts',
        'controller-token',
        'authority-token',
      ]) {
        const st = lstatSync(join(template, name));
        if (
          !st.isFile() ||
          st.uid !== 0 ||
          st.nlink !== 1 ||
          (st.mode & 0o077) !== 0 ||
          (st.size < 1 && name !== 'proxy.env')
        )
          deny();
      }
      const evidence = readConfig(join(root, 'route-evidence', route.modelId + '.json'), 16384);
      routes.push({
        project: p.id,
        executorId: choice.executorId,
        modelId: choice.modelId,
        freeEvidenceFresh:
          evidence.registrySha256 === sha256 &&
          evidence.modelId === route.modelId &&
          evidence.freeOnly === true &&
          evidence.tools === true &&
          Number.isSafeInteger(evidence.verifiedAt) &&
          Date.now() - evidence.verifiedAt <= 60000 &&
          evidence.verifiedAt <= Date.now() &&
          evidence.freeUntil > Date.now(),
      });
    }
  }
  const migration = loadEngineeringMigration(c.migrationPath, {
    stateDir: c.stateDir,
    uid: c.controllerUid,
    sourceMarker: ordinarySourceMarker(c.source),
  });
  const tracker = ordinaryTaskService({ ordinaryTaskService: c.source }, { OCW_TASK_TOKEN: secret('reader-token') });
  const rows = await tracker.queued(),
    local = await readLocal(c, migration);
  return {
    schema: 1,
    registrySha256: sha256,
    policyRevision: policy.revision,
    canonicalQueued: rows.length,
    localTasks: local.tasks.length,
    paused: local.paused,
    migrationReady: migration.observe(rows, local.tasks),
    routes,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length === 4 && process.argv[2] === 'read-local') {
      const input = decode(Buffer.from(process.argv[3]));
      if (process.getuid() !== input.uid || process.getuid() === 0) deny();
      console.log(JSON.stringify(readEngineeringQueueSnapshot(input)));
    } else if (process.argv.length === 3 && process.argv[2] === 'preflight') {
      console.log(JSON.stringify(await preflightEngineeringProvisioner()));
    } else if (process.argv.length === 4 && process.argv[2] === 'finish') {
      const ready = await finishEngineeringNativePlan(process.argv[3]);
      console.log(JSON.stringify({ state: ready.state, admissionId: ready.admissionId, executorId: ready.executorId }));
    } else if (process.argv.length === 2) {
      const c = await provisionEngineeringCandidate();
      console.log(
        JSON.stringify(
          c
            ? {
                state: 'candidate-staged',
                admissionId: c.admission.id,
                devId: c.admission.devId,
                executorId: c.request.executorId,
              }
            : { state: 'held-or-empty' },
        ),
      );
    } else deny();
  } catch {
    console.error('Engineering provisioner held');
    process.exitCode = 78;
  }
}
