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
} from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, X509Certificate, randomBytes } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { run } from '../../process.mjs';
import { fileURLToPath } from 'node:url';
import { readRootMigrationFile, rootMigrationDirectory, loadEngineeringMigration } from '../common/index.mjs';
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
} from './engineering-native-layout.mjs';
import { engineeringRegistrationClient } from './engineering-registration.mjs';
import { readOrdinaryBrief } from '../../ordinary-tracker-admission.mjs';
import { prepareProtectedEngineeringCandidate } from './engineering-candidate.mjs';

const deny = () => {
  throw Error('Engineering provisioner held');
};
const root = '/var/lib/ocw-supervised';
const configPath = '/etc/ocw/engineering-provisioner.json';
const policyPath = '/etc/ocw/engineering-project-policy.json';
const credentials = '/run/credentials/ocw-engineering-provisioner.service';
const decode = (b) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
function readConfig(path, limit = 1048576) {
  if ((lstatSync(path).mode & 0o7777) !== 0o444) deny();
  return decode(readRootMigrationFile(path, limit));
}
function secret(name) {
  if (!['reader-token', 'git-proxy', 'registration-token', 'registration-key'].includes(name)) deny();
  const v = readRootMigrationFile(join(credentials, name), 4096).toString('utf8').trim();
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
      'gitProxyRequired',
    ]) ||
    c.schema !== 1 ||
    !Number.isSafeInteger(c.controllerUid) ||
    c.controllerUid <= 0 ||
    !Number.isSafeInteger(c.controllerGid) ||
    c.controllerGid <= 0 ||
    typeof c.stateDir !== 'string' ||
    !c.stateDir.startsWith('/var/lib/ocworker/') ||
    realpathSync(c.stateDir) !== c.stateDir ||
    typeof c.migrationPath !== 'string' ||
    !c.migrationPath.startsWith(root + '/') ||
    c.source?.engineering !== true ||
    c.gitProxyRequired !== true
  )
    deny();
  const origin = new URL(c.source.url);
  if (origin.protocol !== 'https:' || origin.origin !== c.source.url || origin.username || origin.password) deny();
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
        if (lstatSync(out).size > 32768) deny();
        const raw = readFileSync(out),
          text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
        if (!Buffer.from(text).equals(raw)) deny();
        documents.push({ path: file, text, sha256: createHash('sha256').update(raw).digest('hex') });
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  }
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
      task.blockedReason ||
      task.trackerQueueHold ||
      !migrationGate.allows(task, row) ||
      p.allowedFiles.length > 6
    )
      continue;
    for (const choice of p.routes) {
      if (busy.has(choice.executorId)) continue;
      try {
        const route = configuredModelRoute(registry, choice.executorId, choice.modelId, now);
        if (route.networkProfile !== choice.networkProfile) continue;
        const evidence = readEvidence(route);
        if (
          evidence.registrySha256 !== registrySha256 ||
          evidence.modelId !== route.modelId ||
          evidence.gatewayId !== route.gatewayId ||
          evidence.providerId !== route.providerId ||
          evidence.networkProfile !== route.networkProfile ||
          evidence.freeOnly !== true ||
          evidence.tools !== true ||
          !Number.isSafeInteger(evidence.verifiedAt) ||
          evidence.verifiedAt > now ||
          now - evidence.verifiedAt > 60000 ||
          !Number.isSafeInteger(evidence.freeUntil) ||
          evidence.freeUntil <= now
        )
          continue;
        return { task, row, p, choice, evidence };
      } catch {
        continue;
      }
    }
  }
  return null;
}
function outstandingCandidates() {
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
    });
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
  if (local.paused) return null;
  const readEvidence = (route) => readConfig(join(root, 'route-evidence', route.modelId + '.json'), 16384);
  const outstanding = outstandingCandidates();
  for (const candidate of outstanding) {
    const id = candidate.admission.id;
    if (
      candidate.admission.expiresAt <= Date.now() ||
      lstatSync(join(root, id, 'provisioner-ready.json'), { throwIfNoEntry: false })
    )
      continue;
    if (lstatSync(join(root, 'native-plans', id + '.json'), { throwIfNoEntry: false })) {
      try {
        await finishEngineeringNativePlan(id);
        return candidate;
      } catch {
        /* exact same candidate held; other lane may progress */
      }
    }
  }
  let chosen = null;
  for (const candidate of outstanding) {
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
  chosen ??= selectEngineeringCandidate({
    policy,
    registry,
    registrySha256: sha256,
    rows,
    local,
    migrationGate: migration,
    outstanding: outstanding.map((c) => c.request.executorId),
    now: Date.now(),
    readEvidence,
  });
  if (!chosen) return null;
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
      selected = { task: t, row: q, controlVersion: currentLocal.controlVersion };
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
  return result.candidate;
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
    taskServiceStateVersion: selected.controlVersion + 1,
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
  const client = engineeringRegistrationClient({
    origin: sealed.dispatchEnrollment.taskServiceOrigin,
    token: secret('registration-token'),
    privateKey: readRootMigrationFile(join(credentials, 'registration-key'), 4096),
  });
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length === 4 && process.argv[2] === 'read-local') {
      const input = decode(Buffer.from(process.argv[3]));
      if (process.getuid() !== input.uid || process.getuid() === 0) deny();
      console.log(JSON.stringify(readEngineeringQueueSnapshot(input)));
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
