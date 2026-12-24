import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { run } from '../../process.mjs';
import { engineeringGitAuth } from './engineering-git-auth.mjs';
import { readEngineeringCredential } from './engineering-credential.mjs';
import * as fs from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { registrationArchive, readRegistrationFile } from '../../supervised-registration.mjs';
import { checkLaunchRoles } from '../../supervised-launcher.mjs';
import { engineeringStopRemainder, checkCounter, envelope } from '../../supervised-review.mjs';
import { pairSigningKey, acceptedRecoveryScope } from '../../supervised-pair.mjs';
import { brokerCommand } from '../../supervised-broker-cli.mjs';
import { readSupervisedReleaseObservation } from '../../supervised-broker.mjs';
import { createTaskServiceClient } from '../../task-service-client.mjs';
import { publishProtectedSocket } from '../../protected-socket-publication.mjs';
import {
  ENGINEERING_PROFILE,
  canonicalEngineeringJson,
  ENGINEERING_EVIDENCE_BYTES,
  engineeringDescriptor,
  engineeringArtifactHash,
  readEngineeringManifest,
  readEngineeringRecoveryManifest,
  readEngineeringRoute,
} from '../common/index.mjs';
import {
  createTrustedEngineeringGit,
  assertEngineeringBranchAbsent,
  prepareTrustedEngineering,
  executeTrustedEngineering,
  attestTrustedEngineeringEffect,
  readHistoricalEngineeringEffect,
  verifyTrustedEngineeringReceipt,
} from '../delivery/index.mjs';
const deny = () => {
  throw Error('Engineering delivery held');
};
const hash = (v) => createHash('sha256').update(v).digest('hex'),
  bytes = (v) => Buffer.from(JSON.stringify(v));
const key = (v) => createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(v, 'base64') });
function signed(record, privateKey) {
  return { record, signature: sign(null, bytes(record), privateKey).toString('base64') };
}
function verifySigned(value, publicKey) {
  const sig = Buffer.from(value?.signature ?? '', 'base64');
  if (
    sig.length !== 64 ||
    sig.toString('base64') !== value.signature ||
    !verify(null, bytes(value.record), publicKey, sig)
  )
    deny();
  return value.record;
}
async function exec(command, args, { maxBuffer = 1024 * 1024, ...options } = {}) {
  const result = await run(command, args, { ...options, allowFailure: true });
  if (result.code !== 0 || result.timedOut || Buffer.byteLength(result.stdout) > maxBuffer) deny();
  return result;
}
const credentialPath = (name) => readEngineeringCredential(name, true);
const readCredential = (name) => readEngineeringCredential(name);
function context(id, recovering = false) {
  const ctx = registrationArchive(id),
    { root, e, spec, scopeHash } = ctx;
  if (e.request.profileId !== ENGINEERING_PROFILE) deny();
  const read = (name) =>
    readRegistrationFile(
      join(root, name + '.json'),
      0,
      ['operator/artifact', 'operator/stop-artifact', 'operator/witness'].includes(name)
        ? ENGINEERING_EVIDENCE_BYTES
        : 65536,
    ).data;
  const pins = read('execution-pins'),
    roles = checkLaunchRoles(read('launch-roles'), ctx);
  const fullRoles = { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid };
  const descriptor = engineeringDescriptor({
    taskRef: e.ref,
    devId: e.devId,
    request: e.request,
    files: spec.documents.files.map((f) => f.path),
  });
  const candidate = recovering
    ? read(recovering === 'accepted' ? 'operator/accepted-recovery-request' : 'operator/stop-artifact')
    : undefined;
  if (recovering && !candidate.recovery) deny();
  const { manifest, manifestSha256 } = recovering
    ? readEngineeringRecoveryManifest({ root, scopeHash, e, roles: fullRoles, pins, recovery: candidate.recovery })
    : readEngineeringManifest({ root, scopeHash, e, roles: fullRoles, pins });
  if (manifest.checks.some((c) => c.tests.some((f) => descriptor.files.includes(f)))) deny();
  return { ...ctx, read, pins, roles: fullRoles, manifest, manifestSha256, descriptor };
}
function resultContext(ctx) {
  const { root, e, pins, scopeHash, descriptor, manifest, read } = ctx;
  if (fs.existsSync(join(root, 'cancelled'))) deny();
  const candidate = read('operator/artifact'),
    decision = read('operator/decision');
  if (
    candidate.action !== 'collect' ||
    candidate.scopeHash !== scopeHash ||
    decision.scopeHash !== scopeHash ||
    !Number.isSafeInteger(decision.reportId) ||
    decision.reportId < 1 ||
    decision.approvedDigest !== engineeringArtifactHash(descriptor, candidate.artifact)
  )
    deny();
  return {
    candidate,
    artifact: candidate.artifact,
    context: {
      request: e.request,
      devId: e.devId,
      taskRef: e.ref,
      files: descriptor.files,
      scopeHash,
      pairScope: pins.pairScope,
      reportId: decision.reportId,
      requiredChecks: manifest.requiredChecks,
    },
  };
}
// Fixed Git argv, isolated env, no credential in argv/logs, no shell. The root
// operator provisions separate private bare clones and role-specific credentials.
function runGit(authEnv) {
  return async (args, { cwd, stdin, indexPath } = {}) => {
    const env = {
      PATH: '/usr/bin:/bin',
      HOME: cwd,
      LANG: 'C',
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      ...authEnv,
      ...(indexPath && { GIT_INDEX_FILE: indexPath }),
    };
    let fd, name;
    try {
      if (stdin !== undefined) {
        name = join(cwd, 'ocw-stdin-' + randomUUID());
        fs.writeFileSync(name, stdin, { flag: 'wx', mode: 0o600 });
        fd = fs.openSync(name, 'r');
      }
      return Buffer.from(
        (
          await exec('/usr/bin/git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
            cwd,
            env,
            timeout: 15000,
            ...(fd !== undefined && { stdio: [fd, 'pipe', 'pipe'] }),
          })
        ).stdout,
      );
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (name !== undefined) fs.unlinkSync(name);
    }
  };
}
async function route(ctx, readOnly) {
  const { root, descriptor } = ctx,
    dir = join(root, readOnly ? 'engineering-reader' : 'engineering-writer');
  const checkout = join(dir, 'objects.git'),
    scratch = join(dir, 'scratch');
  const { remote, env } = await engineeringGitAuth({
    repository: descriptor.repository,
    access: ctx.manifest.gitAccess,
    readOnly,
    readCredential,
    credentialPath,
    run,
  });
  const git = runGit(env);
  return {
    adapter: createTrustedEngineeringGit({
      route: { repository: descriptor.repository, remote, checkout, scratch },
      runGit: git,
      readOnly,
    }),
    git,
    checkout,
  };
}
async function verifySource(ctx, readOnly) {
  const { adapter, git, checkout } = await route(ctx, readOnly),
    d = ctx.descriptor;
  const current = await adapter.inspectRepository(d);
  if (current.baseCommit !== d.sourceCommit || current.destinationTip !== null) deny();
  await git(['fetch', '--no-tags', '--no-recurse-submodules', 'origin', 'refs/heads/main'], { cwd: checkout });
  if (
    (await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], { cwd: checkout })).toString().trim() !==
    d.sourceCommit
  )
    deny();
  for (const f of ctx.spec.documents.files) {
    const row = (await git(['ls-tree', '-z', d.sourceCommit, '--', f.path], { cwd: checkout })).toString();
    const m = /^100644 blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(row);
    if (!m || m[2] !== f.path || hash(await git(['cat-file', 'blob', m[1]], { cwd: checkout })) !== f.sha256) deny();
  }
  return true;
}
function socketPath(ctx, kind) {
  return join(ctx.root, 'engineering-' + kind, kind + '.sock');
}
function socketStat(ctx, kind) {
  const path = socketPath(ctx, kind),
    st = fs.lstatSync(path);
  if (
    !st.isSocket() ||
    st.nlink !== 1 ||
    st.uid !== (kind === 'semantic' ? 0 : ctx.roles.effectUid) ||
    st.gid !== ctx.manifest.semanticGid ||
    (st.mode & 0o7777) !== 0o660
  )
    deny();
  return st;
}
async function rpc(ctx, kind, payload) {
  const path = socketPath(ctx, kind),
    before = socketStat(ctx, kind);
  const data = await new Promise((resolve, reject) => {
    const s = createConnection(path);
    const chunks = [];
    let n = 0;
    s.setTimeout(150000, () => s.destroy(Error()));
    s.on('error', reject);
    s.on('connect', () => s.end(JSON.stringify(payload) + '\n'));
    s.on('data', (b) => {
      n += b.length;
      if (n > 131072) s.destroy(Error());
      else chunks.push(b);
    });
    s.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Error());
      }
    });
  });
  const after = socketStat(ctx, kind);
  if (before.dev !== after.dev || before.ino !== after.ino) deny();
  return data;
}
function serve(ctx, kind, handler) {
  const dir = join(ctx.root, 'engineering-' + kind),
    uid = kind === 'semantic' ? 0 : ctx.roles.effectUid,
    gid = ctx.manifest.semanticGid;
  const validate = () => {
    const fresh = context(ctx.e.admission.id);
    if (fresh.scopeHash !== ctx.scopeHash || fresh.manifestSha256 !== ctx.manifestSha256) deny();
    const d = fs.lstatSync(dir);
    if (!d.isDirectory() || d.uid !== uid || d.gid !== gid || (d.mode & 0o7777) !== 0o750) deny();
  };
  validate();
  const server = createServer({ allowHalfOpen: true }, (s) => {
    const chunks = [];
    let n = 0;
    s.on('error', () => s.destroy());
    s.setTimeout(150000, () => s.destroy());
    s.on('data', (b) => {
      n += b.length;
      if (n > 131072) s.destroy();
      else chunks.push(b);
    });
    s.on('end', () => {
      void Promise.resolve()
        .then(() => {
          validate();
          return handler(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        })
        .then((v) => {
          validate();
          s.end(JSON.stringify(v));
        })
        .catch(() => s.end('{"error":"held"}'));
    });
  });
  server.maxConnections = 1;
  return publishProtectedSocket(server, socketPath(ctx, kind), { uid, gid, validateDirectory: validate }).then(
    () => server,
  );
}
function semantic(ctx) {
  const pub = key(ctx.manifest.semanticPublicKey);
  const verifyProof = (p) => {
    const r = verifySigned(p, pub);
    if (r.scopeHash !== ctx.scopeHash || r.protocol !== 'ocw-engineering-semantic-v1') deny();
    return r;
  };
  return {
    async ready() {
      const nonce = randomUUID(),
        r = verifyProof(await rpc(ctx, 'semantic', { operation: 'ready', nonce }));
      if (r.operation !== 'ready' || r.nonce !== nonce || r.ready !== true) deny();
    },
    async run({ descriptor, artifact, expected }) {
      const nonce = randomUUID(),
        proof = await rpc(ctx, 'semantic', { operation: 'run', nonce, descriptor, artifact, expected });
      const r = verifyProof(proof);
      if (r.operation !== 'run' || r.nonce !== nonce || !same(r.binding, expected)) deny();
      return { binding: expected, proof };
    },
    async verify(receipt) {
      const r = verifyProof(receipt.proof);
      return (
        r.operation === 'run' &&
        same(r.binding, receipt.binding) &&
        Array.isArray(r.results) &&
        same(
          r.results.map((x) => ({ id: x.id, result: x.result })),
          receipt.binding.checks,
        )
      );
    },
  };
}
async function prepareCurrent(ctx, candidate) {
  if (fs.existsSync(join(ctx.root, 'cancelled'))) return false;
  const before = await brokerCommand(ctx.e.admission.id, 'inspect'),
    r = ctx.e.request;
  if (
    before.state !== 'drained-held' ||
    before.drained !== true ||
    before.boot !== candidate.boot ||
    before.managerInvocation !== candidate.invocation ||
    before.pid !== candidate.pid
  )
    return false;
  const token = readCredential('controller-token');
  const client = createTaskServiceClient({
    url: ctx.e.taskServiceOrigin,
    token,
    project: r.project,
    instanceId: r.executorId,
  });
  const result = await client.inspectStart(ctx.e.ref, ctx.e.devId, r);
  const expected = {
    schema: 1,
    state: 'current',
    holder: 'ocworker',
    devId: ctx.e.devId,
    project: r.project,
    queueId: r.queueId,
    generation: r.generation,
    attempt: r.attempt,
    claimIdentity: r.claimIdentity,
    committedRev: r.expectedRev + 1,
  };
  return (
    same(result, { recoveryOnly: true, startReceipt: expected }) &&
    same(before, await brokerCommand(ctx.e.admission.id, 'inspect')) &&
    !fs.existsSync(join(ctx.root, 'cancelled'))
  );
}
function rootDir(p, mode) {
  const st = fs.lstatSync(p);
  if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o7777) !== mode) deny();
}
async function semanticServer(ctx) {
  if (process.getuid() !== 0) deny();
  const { root, descriptor, manifest } = ctx,
    mirror = join(root, 'engineering-semantic', 'mirror.git'),
    jobs = join(root, 'engineering-test-jobs');
  rootDir(mirror, 0o700);
  rootDir(jobs, 0o755);
  const privateKey = createPrivateKey(readCredential('semantic-key'));
  if (!createPublicKey(privateKey).equals(key(manifest.semanticPublicKey))) deny();
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: mirror,
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = (args, maxBuffer = 1024 * 1024) =>
    exec(
      '/usr/bin/git',
      ['--no-replace-objects', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '--git-dir=' + mirror, ...args],
      { env, timeout: 15000, maxBuffer },
    ).then((x) => x.stdout);
  function noActors() {
    for (const pid of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      try {
        const line = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(fs.readFileSync('/proc/' + pid + '/status', 'utf8'));
        if (line && line.slice(1).map(Number).includes(manifest.semanticUid)) deny();
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ESRCH') throw err;
      }
    }
  }
  async function ready() {
    noActors();
    const group = (await exec('/usr/bin/id', ['-G', String(manifest.semanticUid)], { env })).stdout
      .trim()
      .split(/\s+/)
      .map(Number);
    if (
      [
        manifest.semanticGid,
        ctx.e.supervisorControlGid,
        ctx.e.witnessReadGid,
        ctx.roles.controlGid,
        ctx.roles.runnerGid,
      ].some((g) => group.includes(g)) ||
      !group.includes(manifest.testGid)
    )
      deny();
    if (
      (await git(['rev-parse', '--verify', descriptor.sourceCommit + '^{commit}'])).toString().trim() !==
      descriptor.sourceCommit
    )
      deny();
    const entries = (await git(['ls-tree', '-r', '-l', '-z', '--full-tree', descriptor.sourceCommit]))
      .split('\0')
      .filter(Boolean);
    if (entries.length < 1 || entries.length > 1000) deny();
    let total = 0;
    for (const entry of entries) {
      const m = /^100(?:644|755) blob [a-f0-9]{40} +([0-9]+)\t[^\0]+$/.exec(entry);
      if (!m || !Number.isSafeInteger(Number(m[1]))) deny();
      total += Number(m[1]);
      if (total > 16 * 1024 * 1024) deny();
    }
    const testHashes = {};
    for (const f of new Set([...descriptor.files, ...manifest.checks.flatMap((c) => c.tests)])) {
      const row = (await git(['ls-tree', '-z', descriptor.sourceCommit, '--', f])).toString();
      const m = /^100644 blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(row);
      if (!m || m[2] !== f) deny();
      const expected = ctx.spec.documents.files.find((x) => x.path === f);
      const digest = hash(await git(['cat-file', 'blob', m[1]]));
      if (expected && digest !== expected.sha256) deny();
      if (!expected) testHashes[f] = digest;
    }
    return testHashes;
  }
  const ledger = join(root, 'engineering-semantic');
  function writeOnce(name, value) {
    const fd = fs.openSync(join(ledger, name), 'wx', 0o400);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fchmodSync(fd, 0o444);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const d = fs.openSync(ledger, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(d);
    } finally {
      fs.closeSync(d);
    }
  }
  return serve(ctx, 'semantic', async (req) => {
    if (typeof req?.nonce !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(req.nonce)) deny();
    const testHashes = await ready();
    const base = {
      protocol: 'ocw-engineering-semantic-v1',
      scopeHash: ctx.scopeHash,
      operation: req.operation,
      nonce: req.nonce,
    };
    if (req.operation === 'ready' && Object.keys(req).length === 2) return signed({ ...base, ready: true }, privateKey);
    if (req.operation !== 'run' || Object.keys(req).length !== 5 || !same(req.descriptor, descriptor)) deny();
    const rc = resultContext(ctx);
    if (!same(req.artifact, rc.artifact)) deny();
    const expected = {
      profileId: ENGINEERING_PROFILE,
      scopeSha256: ctx.e.request.engineeringScope.scopeSha256,
      artifactSha256: engineeringArtifactHash(descriptor, rc.artifact),
      resultCommit: req.expected?.resultCommit,
      checks: manifest.requiredChecks.map((id) => ({ id, result: 'passed' })),
    };
    if (
      !/^[a-f0-9]{40}$/.test(expected.resultCommit ?? '') ||
      expected.resultCommit === descriptor.sourceCommit ||
      !same(req.expected, expected)
    )
      deny();
    const before = readSupervisedReleaseObservation(ctx.e.admission.id);
    if (
      before.managerInvocation !== rc.candidate.invocation ||
      before.boot !== rc.candidate.boot ||
      before.saved.pid !== rc.candidate.pid ||
      before.purpose !== 'terminal-or-revocation'
    )
      deny();
    const intent = { scopeHash: ctx.scopeHash, binding: expected };
    const intentFile = join(ledger, 'semantic-intent.json');
    if (fs.existsSync(intentFile)) {
      if (!same(readRegistrationFile(intentFile, 0, 8192).data, intent)) deny();
      const stored = verifySigned(
        readRegistrationFile(join(ledger, 'semantic-result.json'), 0, 16384).data,
        createPublicKey(privateKey),
      );
      if (!same(stored.binding, expected) || stored.scopeHash !== ctx.scopeHash) deny();
      return signed({ ...base, binding: expected, results: stored.results }, privateKey);
    }
    writeOnce('semantic-intent.json', intent); // one durable exact candidate, unknown never allocates again
    const job = join(jobs, req.nonce);
    fs.mkdirSync(job, { mode: 0o755 });
    fs.chmodSync(job, 0o755);
    const work = join(job, 'work');
    fs.mkdirSync(work, { mode: 0o700 });
    fs.chownSync(work, manifest.semanticUid, manifest.testGid);
    const units = [];
    async function drain(unit) {
      await run('/usr/bin/systemctl', ['stop', unit], { env, allowFailure: true, timeout: 15000 });
      const state = await run('/usr/bin/systemctl', ['show', unit, '--property=LoadState,ActiveState'], {
        env,
        allowFailure: true,
        timeout: 5000,
      });
      if (
        state.timedOut ||
        !(/LoadState=not-found/.test(state.stdout) || /ActiveState=(inactive|failed)/.test(state.stdout))
      )
        deny();
      const events = '/sys/fs/cgroup/system.slice/' + unit + '/cgroup.events';
      if (fs.existsSync(events) && !/^populated 0$/m.test(fs.readFileSync(events, 'utf8'))) deny();
    }
    try {
      const archive = join(job, 'source.tar');
      await git(['archive', '--format=tar', '--output=' + archive, descriptor.sourceCommit]);
      const st = fs.lstatSync(archive);
      if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || st.size > 32 * 1024 * 1024) deny();
      fs.chmodSync(archive, 0o444);
      fs.writeFileSync(
        join(job, 'input.json'),
        JSON.stringify({ descriptor, artifact: rc.artifact, checks: manifest.checks, testHashes }),
        { flag: 'wx', mode: 0o444 },
      );
      fs.chmodSync(join(job, 'input.json'), 0o444);
      async function phase(name) {
        noActors();
        const unit =
          'ocw-engineering-test-' + ctx.e.admission.id + '-' + req.nonce.slice(0, 12) + '-' + name + '.service';
        units.push(unit);
        const args = [
          '--wait',
          '--pipe',
          '--collect',
          '--quiet',
          '--unit=' + unit,
          '--uid=' + manifest.semanticUid,
          '--gid=' + manifest.testGid,
          '--property=NoNewPrivileges=yes',
          '--property=UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH GH_TOKEN GITHUB_TOKEN NVIDIA_API_KEY FREELLMAPI_API_KEY OCW_TASK_TOKEN TFC_PACK_TOKEN TFC_PACK_URL SSH_AUTH_SOCK',
          '--property=PrivateNetwork=yes',
          '--property=PrivateDevices=yes',
          '--property=PrivateTmp=yes',
          '--property=ProtectSystem=strict',
          '--property=ProtectHome=yes',
          '--property=ProtectProc=invisible',
          '--property=ProtectKernelModules=yes',
          '--property=ProtectKernelTunables=yes',
          '--property=ProtectControlGroups=yes',
          '--property=RestrictNamespaces=yes',
          '--property=CapabilityBoundingSet=',
          '--property=RestrictSUIDSGID=yes',
          '--property=KillMode=control-group',
          '--property=MemoryMax=512M',
          '--property=TasksMax=64',
          '--property=RuntimeMaxSec=65',
          '--property=BindReadOnlyPaths=' + job + ':/run/ocw-engineering-job',
          ...(name === 'materialize'
            ? [
                '--property=BindPaths=' + work + ':/run/ocw-engineering-job/work',
                '--property=ReadWritePaths=/run/ocw-engineering-job/work',
              ]
            : []),
          '--property=InaccessiblePaths=-/run/credentials -/etc/ocw-supervised -/var/lib/ocworker -/var/lib/ocw-supervised -/run/user -/run/docker.sock -/run/dbus',
          '/usr/bin/node',
          '/opt/opencode-worker/src/app/engineering-test-runner.mjs',
          name,
          '/run/ocw-engineering-job',
        ];
        const { stdout } = await exec('/usr/bin/systemd-run', args, { env, timeout: 70000, maxBuffer: 16384 });
        await drain(unit);
        noActors();
        return JSON.parse(stdout);
      }
      if (!same(await phase('materialize'), { state: 'materialized' })) deny();
      // Candidate code is first executed only under a new read-only job mount.
      const { results } = await phase('check');
      if (
        !Array.isArray(results) ||
        !same(
          results.map((x) => ({ id: x.id, result: x.result })),
          expected.checks,
        ) ||
        !results.every(
          (x, i) =>
            Number.isSafeInteger(x.tests) &&
            x.tests >= manifest.checks[i].minTests &&
            /^[a-f0-9]{64}$/.test(x.outputSha256),
        ) ||
        !same(before, readSupervisedReleaseObservation(ctx.e.admission.id))
      )
        deny();
      for (const unit of units) await drain(unit);
      rootDir(job, 0o755);
      fs.rmSync(job, { recursive: true });
      writeOnce('semantic-result.json', signed({ scopeHash: ctx.scopeHash, binding: expected, results }, privateKey));
      return signed({ ...base, binding: expected, results }, privateKey);
    } finally {
      // No deletion under a live/unknown cgroup. The durable intent bounds even
      // an uncertain run to one retained job; verified terminal runs leave only the receipt.
      if (fs.existsSync(job)) {
        for (const unit of units) await drain(unit);
        rootDir(job, 0o755);
        fs.rmSync(job, { recursive: true });
      }
    }
  });
}
async function main(action, id) {
  const accepted = ['accepted-recovery-operator', 'accepted-recovery-reader'].includes(action);
  const ctx = context(id, accepted ? 'accepted' : action === 'no-effect'),
    { root, e, roles, pins, manifestSha256 } = ctx,
    uid = process.getuid();
  const readiness = () => readEngineeringRoute({ root, scopeHash: ctx.scopeHash, e, roles, pins, fresh: false });
  if (accepted) {
    const operator = action === 'accepted-recovery-operator';
    if (uid !== (operator ? roles.operatorUid : roles.effectUid)) deny();
    const request = ctx.read('operator/accepted-recovery-request'),
      scope = acceptedRecoveryScope({
        scope: ctx.read('operator/accepted-recovery-scope'),
        witness: ctx.read('operator/witness'),
        p: pins,
        e,
      }),
      candidate = ctx.read('operator/artifact'),
      decision = ctx.read('operator/decision'),
      prepared = ctx.read('operator/engineering-prepared'),
      approval = ctx.read('operator/approval'),
      receipt = ctx.read('operator/engineering-receipt');
    if (
      request.scopeHash !== ctx.scopeHash ||
      request.reportId !== scope.binding.reportId ||
      request.completionId !== scope.binding.completionId ||
      request.artifactSha256 !== scope.artifactSha256 ||
      candidate.scopeHash !== ctx.scopeHash ||
      decision.reportId !== scope.binding.reportId ||
      decision.completionId !== scope.binding.completionId ||
      !same(scope.binding, readRegistrationFile(join(root, 'activation/completion.json'), e.controllerUid, 16384).data)
    )
      deny();
    const c = {
      request: e.request,
      devId: e.devId,
      taskRef: e.ref,
      files: ctx.descriptor.files,
      scopeHash: ctx.scopeHash,
      pairScope: pins.pairScope,
      reportId: decision.reportId,
      requiredChecks: ctx.manifest.requiredChecks,
    };
    const params = { context: c, artifact: candidate.artifact, prepared, approval, receipt };
    const effect = operator
      ? verifyTrustedEngineeringReceipt(params)
      : await readHistoricalEngineeringEffect({ ...params, readOnly: (await route(ctx, true)).adapter });
    if (
      !same(effect, scope.effect) ||
      !same(request, ctx.read('operator/accepted-recovery-request')) ||
      !same(scope, ctx.read('operator/accepted-recovery-scope'))
    )
      deny();
    acceptedRecoveryScope({ scope, witness: ctx.read('operator/witness'), p: pins, e });
    return {
      scope,
      signature: sign(
        null,
        Buffer.from(canonicalEngineeringJson(scope)),
        pairSigningKey(pins, operator ? 14 : 16),
      ).toString('base64'),
    };
  }
  if (action === 'serve-semantic') return semanticServer(ctx);
  if (action === 'no-effect') {
    // Separate effect-authority identity, read-only canonical Git route. No
    // writer credential or write API is present in this unit. The trusted
    // root collector verified physical absence and absence of writer intent.
    if (uid !== roles.effectUid) deny();
    const candidate = ctx.read('operator/stop-artifact');
    const readMarker = () => readRegistrationFile(join(root, 'cancelled'), 0, 4096).data;
    const expectedMarker = {
      schema: 1,
      scopeHash: ctx.scopeHash,
      boot: candidate.boot,
      managerInvocation: candidate.dispatchedNoEffect === true ? candidate.invocation : null,
    };
    const boot = () => fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (candidate.scopeHash !== ctx.scopeHash || !same(readMarker(), expectedMarker) || boot() !== candidate.boot)
      deny();
    const expected = engineeringStopRemainder({
      e,
      p: pins.pairScope,
      candidate,
      decision: ctx.read('operator/stop-decision'),
      fence: ctx.read('operator/stop-fence'),
      binding: readRegistrationFile(join(root, 'activation/stop-completion.json'), e.controllerUid, 8192).data,
      descriptor: ctx.descriptor,
    });
    const approval = ctx.read('operator/stop-approval');
    const reader = (await route(ctx, true)).adapter;
    await assertEngineeringBranchAbsent(reader, ctx.descriptor);
    if (
      !same(readMarker(), expectedMarker) ||
      !same(ctx.read('operator/stop-artifact'), candidate) ||
      boot() !== candidate.boot
    )
      deny();
    readEngineeringRecoveryManifest({
      root,
      scopeHash: ctx.scopeHash,
      e,
      roles,
      pins,
      recovery: candidate.recovery,
    });
    const { issuedAt, validUntil, outcome, remainder, invocation, binding } = checkCounter(
      pins.pairScope,
      expected,
      approval,
    );
    return envelope(
      {
        binding,
        invocation,
        issuedAt,
        validUntil,
        outcome,
        noIrreversibleEffect: true,
        safeRemainder: true,
        requiredDelivery: 'none-pending',
        acceptance: 'incomplete',
        artifact: candidate.artifact,
        remainder,
        remainderSignature: approval.operatorSignature,
      },
      pairSigningKey(pins, 16),
    );
  }
  if (action === 'ready-writer') {
    if (uid !== e.controllerUid || !(await verifySource(ctx, false))) deny();
    const issuedAt = Date.now();
    return signed(
      { protocol: 'ocw-engineering-writer-ready-v1', scopeHash: ctx.scopeHash, manifestSha256, issuedAt },
      pairSigningKey(pins, 15),
    );
  }
  if (action === 'ready') {
    if (uid !== roles.effectUid) deny();
    const writer = verifySigned(ctx.read('engineering-writer-ready'), key(pins.pairScope[15]));
    if (
      writer.protocol !== 'ocw-engineering-writer-ready-v1' ||
      writer.scopeHash !== ctx.scopeHash ||
      writer.manifestSha256 !== manifestSha256 ||
      !Number.isSafeInteger(writer.issuedAt) ||
      writer.issuedAt > Date.now() ||
      Date.now() - writer.issuedAt > 60000 ||
      !(await verifySource(ctx, true))
    )
      deny();
    await semantic(ctx).ready();
    const issuedAt = Date.now(),
      validUntil = Math.min(issuedAt + 60000, e.admission.expiresAt);
    if (validUntil <= issuedAt) deny();
    return signed(
      {
        schema: 1,
        protocol: 'ocw-engineering-route-ready-v1',
        scopeHash: ctx.scopeHash,
        manifestSha256,
        issuedAt,
        validUntil,
        checks: ['reader', 'semantic', 'writer'],
      },
      pairSigningKey(pins, 16),
    );
  }
  readiness();
  if (action === 'serve-attest') {
    if (uid !== roles.effectUid) deny();
    const readOnly = (await route(ctx, true)).adapter,
      authorityKey = pairSigningKey(pins, 16);
    return serve(ctx, 'attest', async (req) => {
      const rc = resultContext(ctx);
      return attestTrustedEngineeringEffect({
        context: rc.context,
        artifact: rc.artifact,
        prepared: ctx.read('operator/engineering-prepared'),
        approval: ctx.read('operator/approval'),
        readOnly,
        authorityKey,
        intent: req.intent,
      });
    });
  }
  if (!['prepare', 'execute'].includes(action) || uid !== e.controllerUid) deny();
  const rc = resultContext(ctx),
    writer = (await route(ctx, false)).adapter,
    semanticCheck = semantic(ctx),
    current = () => prepareCurrent(ctx, rc.candidate);
  if (action === 'prepare')
    return prepareTrustedEngineering({ context: rc.context, artifact: rc.artifact, writer, semanticCheck, current });
  return executeTrustedEngineering({
    context: rc.context,
    artifact: rc.artifact,
    prepared: ctx.read('operator/engineering-prepared'),
    approval: ctx.read('operator/approval'),
    writer,
    semanticCheck,
    current,
    intentDirectory: join(root, 'engineering-writer', 'intents'),
    controllerKey: pairSigningKey(pins, 15),
    readAndAttest: ({ intent }) => rpc(ctx, 'attest', { intent }),
  });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [action, id] = process.argv.slice(2);
    if (process.platform !== 'linux' || process.argv.length !== 4 || !/^[a-f0-9]{32}$/.test(id ?? '')) deny();
    const result = await main(action, id);
    if (action.startsWith('serve-')) {
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => result.close());
    } else console.log(JSON.stringify(result));
  } catch {
    console.error('Engineering delivery held');
    process.exitCode = 78;
  }
}
