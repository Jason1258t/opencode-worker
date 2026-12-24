import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  engineeringDestination,
  verifyEngineeringRouteManifest,
  engineeringRecoveryPin,
  ENGINEERING_PROFILE,
} from '../src/common/index.mjs';
import { runEngineeringChecks, materializeEngineeringCandidate } from '../src/app/engineering-test-runner.mjs';
import { supervisedUnits } from '../supervised-units.mjs';
const hash = (v) => createHash('sha256').update(v).digest('hex');
const pub = (k) => k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

test('independent exact route readiness binds adapter revision, manifest, semantic key and scope; legacy units unchanged', () => {
  const id = '1'.repeat(32),
    scopeHash = '2'.repeat(64),
    now = Date.now(),
    authority = generateKeyPairSync('ed25519'),
    semantic = generateKeyPairSync('ed25519');
  const request = {
    profileId: ENGINEERING_PROFILE,
    project: 'alpha',
    generation: 1,
    attempt: 1,
    invocation: randomUUID(),
  };
  const devId = 20;
  const destinationRef = engineeringDestination({ ...request, devId });
  request.branch = destinationRef.slice(11);
  request.engineeringScope = {
    sourceCommit: 'a'.repeat(40),
    repository: 'owner/alpha',
    destinationRef,
    scopeSha256: 'b'.repeat(64),
  };
  const e = {
      devId,
      request,
      controllerUid: 1001,
      runnerUid: 1002,
      witnessUid: 1003,
      witnessReadGid: 1101,
      supervisorControlGid: 1102,
      admission: { expiresAt: now + 60000 },
    },
    roles = { scopeHash, admissionUid: 1004, operatorUid: 1005, effectUid: 1006, controlGid: 1103 },
    spec = { scopeHash, descriptor: { profileId: ENGINEERING_PROFILE }, gateUid: 1007, documents: { runnerGid: 1104 } };
  const pins = { pairScope: Array.from({ length: 19 }, () => null) };
  pins.pairScope[16] = pub(authority);
  pins.pairScope[18] = request.engineeringScope;
  const manifest = {
    schema: 1,
    scopeHash,
    engineeringScope: request.engineeringScope,
    requiredChecks: ['unit-tests'],
    adapterSha256: 'c'.repeat(64),
    workerRevision: 'd'.repeat(40),
    semanticUid: 1008,
    semanticGid: 1105,
    testGid: 1106,
    semanticPublicKey: pub(semantic),
    checks: [{ id: 'unit-tests', tests: ['test/math.test.mjs'], minTests: 1, expectedNames: ['sum'] }],
  };
  const record = {
    schema: 1,
    protocol: 'ocw-engineering-route-ready-v1',
    scopeHash,
    manifestSha256: hash(JSON.stringify(manifest)),
    issuedAt: now,
    validUntil: now + 30000,
    checks: ['reader', 'semantic', 'writer'],
  };
  const ready = {
    record,
    signature: sign(null, Buffer.from(JSON.stringify(record)), authority.privateKey).toString('base64'),
  };
  const params = {
    manifest,
    ready,
    manifestSha256: record.manifestSha256,
    scopeHash,
    e,
    roles: { ...roles, runnerGid: spec.documents.runnerGid, gateUid: spec.gateUid },
    pins,
    now,
  };
  assert.deepEqual(verifyEngineeringRouteManifest(params), manifest);
  for (const bad of [
    { ...params, manifestSha256: '0'.repeat(64) },
    { ...params, now: now + 30001 },
    {
      ...params,
      ready: {
        ...ready,
        signature: sign(null, Buffer.from(JSON.stringify(record)), semantic.privateKey).toString('base64'),
      },
    },
    { ...params, manifest: { ...manifest, semanticUid: e.runnerUid } },
    {
      ...params,
      manifest: {
        ...manifest,
        requiredChecks: ['node-syntax-only'],
        checks: [{ id: 'node-syntax-only', tests: ['test/math.test.mjs'], minTests: 1, expectedNames: ['sum'] }],
      },
    },
  ])
    assert.throws(() => verifyEngineeringRouteManifest(bad));
  const unitInput = { id, e, spec, roles, pairGid: 1107, readyGid: 1108, port: 12345, engineeringManifest: manifest };
  const units = supervisedUnits(unitInput);
  assert.match(units['ocw-supervised-' + id + '.service'], /RuntimeMaxSec=750\n/);
  assert.match(units['ocw-engineering-semantic-' + id + '.service'], /User=0\n/);
  assert.doesNotMatch(
    units['ocw-engineering-semantic-' + id + '.service'],
    /engineering-git-token|controller-token|pair-key|inference/,
  );
  assert.match(units['ocw-engineering-attest-' + id + '.service'], /User=1006/);
  assert.doesNotMatch(units['ocw-engineering-attest-' + id + '.service'], /controller-token|engineering-writer/);
  assert.match(units['ocw-engineering-execute-' + id + '.service'], /User=1001/);
  const recoveryUnit = units['ocw-engineering-no-effect-' + id + '.service'];
  assert.match(recoveryUnit, /User=1006/);
  assert.match(recoveryUnit, /engineering-attest\/pair-key/);
  assert.doesNotMatch(recoveryUnit, /controller-token|engineering-writer|engineering-git-deploy-key/);
  assert.throws(() => supervisedUnits({ ...unitInput, engineeringManifest: undefined }));
  const repository = 'Jason1258t/tfc-server';
  const gitAccess = {
    mode: 'ssh-deploy-public-read-v1',
    repository,
    deployKeyId: 173084875,
    keyFingerprint: 'o94VICt1qnWXtrRX6CSNL91e/pBH5ZNZiUOXXPB26SU',
    knownHostsSha256: hash(
      'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n',
    ),
  };
  const sshUnits = supervisedUnits({
    ...unitInput,
    e: { ...e, request: { ...request, engineeringScope: { ...request.engineeringScope, repository } } },
    engineeringManifest: { ...manifest, gitAccess },
  });
  assert.match(sshUnits['ocw-engineering-execute-' + id + '.service'], /engineering-git-deploy-key/);
  assert.match(sshUnits['ocw-engineering-execute-' + id + '.service'], /engineering-git-known-hosts/);
  for (const name of ['attest', 'ready', 'no-effect'])
    assert.doesNotMatch(sshUnits['ocw-engineering-' + name + '-' + id + '.service'], /engineering-git-/);
  assert.doesNotMatch(sshUnits['ocw-supervised-' + id + '.service'], /engineering-git-/);
  assert.doesNotMatch(sshUnits['ocw-engineering-semantic-' + id + '.service'], /engineering-git-/);
});

test('real immutable source archive and pinned Node test execute candidate, reject incorrect answer and test alteration', async (t) => {
  const dir = await realpath(await mkdtemp('/tmp/ocw-eng-tests-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tree = join(dir, 'source'),
    archive = join(dir, 'source.tar');
  await mkdir(join(tree, 'lib'), { recursive: true });
  await mkdir(join(tree, 'test'));
  const before = 'export const sum=(a,b)=>a-b;\n',
    after = 'export const sum=(a,b)=>a+b;\n';
  await writeFile(join(tree, 'lib/math.mjs'), before);
  const testBody =
    "import test from 'node:test';import assert from 'node:assert/strict';import {sum} from '../lib/math.mjs';test('sum',()=>assert.equal(sum(2,3),5));\n";
  await writeFile(join(tree, 'test/math.test.mjs'), testBody);
  execFileSync('/usr/bin/tar', ['-cf', archive, '-C', tree, 'lib', 'test']);
  const descriptor = { sourceCommit: 'a'.repeat(40), files: ['lib/math.mjs'] },
    checks = [{ id: 'unit-tests', tests: ['test/math.test.mjs'], minTests: 1, expectedNames: ['sum'] }];
  const run = async (content, policy = checks, d = descriptor) => {
    const workspace = await mkdtemp(join(dir, 'work-'));
    return runEngineeringChecks({
      workspace,
      sourceArchive: archive,
      descriptor: d,
      checks: policy,
      testHashes: { 'test/math.test.mjs': hash(testBody) },
      artifact: {
        sourceCommit: d.sourceCommit,
        changes: [{ file: 'lib/math.mjs', before: hash(before), after: hash(content), content }],
      },
    });
  };
  const results = await run(after);
  assert.equal(results[0].result, 'passed');
  assert.equal(results[0].tests, 1);
  await assert.rejects(run('export const sum=(a,b)=>0;\n'));
  // Premature exit cannot stand in for the root-pinned named test.
  await assert.rejects(run('process.exit(0); export const sum=(a,b)=>a+b;\n'));
  await assert.rejects(run(after, [{ ...checks[0], minTests: 2 }]));
  await assert.rejects(run(after, checks, { ...descriptor, files: ['lib/math.mjs', 'test/math.test.mjs'] }));
});

test('existing scoped deploy keys opt into writer SSH, independent public HTTPS anonymous reader, strict route pins', async (t) => {
  const { validateEngineeringGitAccess, GITHUB_ENGINEERING_HOST_SHA256, GITHUB_ENGINEERING_HOST_LINE } =
    await import('../src/common/index.mjs');
  const { run } = await import('../process.mjs');
  const { engineeringGitAuth, verifyEngineeringDeployKey } = await import('../src/app/engineering-git-auth.mjs');
  const access = {
    mode: 'ssh-deploy-public-read-v1',
    repository: 'Jason1258t/tfc-scripts',
    deployKeyId: 173084881,
    keyFingerprint: 'oKIl+FypBDxFsO/xJWZ8gVw6J97Ls5CXSeswqdqxetw',
    knownHostsSha256: GITHUB_ENGINEERING_HOST_SHA256,
  };
  assert.deepEqual(validateEngineeringGitAccess(access, access.repository), access);
  assert.throws(() => validateEngineeringGitAccess(access, 'Jason1258t/tfc-server'));
  assert.throws(() => validateEngineeringGitAccess({ ...access, keyFingerprint: 'x'.repeat(43) }, access.repository));
  assert.throws(() => validateEngineeringGitAccess({ ...access, knownHostsSha256: '0'.repeat(64) }, access.repository));
  assert.throws(() => validateEngineeringGitAccess({ ...access, remote: 'evil.invalid' }, access.repository));
  const noCredential = () => {
    throw Error('reader must never read credentials');
  };
  const reader = await engineeringGitAuth({
    repository: access.repository,
    access,
    readOnly: true,
    readCredential: noCredential,
    credentialPath: noCredential,
  });
  assert.equal(reader.remote, 'https://github.com/Jason1258t/tfc-scripts.git');
  assert.equal(reader.env.GIT_ALLOW_PROTOCOL, 'https');
  assert.ok(!JSON.stringify(reader).includes('Authorization:'));
  await assert.rejects(() =>
    engineeringGitAuth({ repository: access.repository, access, readOnly: false, credentialPath: () => '/tmp/key' }),
  );
  const legacy = await engineeringGitAuth({
    repository: access.repository,
    readOnly: false,
    readCredential: () => 'synthetic-only-token-long',
  });
  assert.equal(legacy.remote, reader.remote);
  assert.match(JSON.stringify(legacy), /Authorization: Basic/);
  const dir = await mkdtemp('/tmp/ocw-key-test-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = join(dir, 'key');
  execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath], { stdio: 'ignore' });
  const generated = execFileSync('/usr/bin/ssh-keygen', ['-lf', keyPath + '.pub'])
    .toString()
    .match(/SHA256:([A-Za-z0-9+/]{43})/)[1];
  await assert.doesNotReject(() => verifyEngineeringDeployKey(keyPath, generated, run));
  await assert.rejects(() => verifyEngineeringDeployKey(keyPath, access.keyFingerprint, run));
  assert.equal(hash(GITHUB_ENGINEERING_HOST_LINE), access.knownHostsSha256);
});

test('native systemd root:root 0440 credential is narrowly accepted only inside exact readonly unit tmpfs', async () => {
  const { nativeCredentialMount } = await import('../src/app/engineering-credential.mjs');
  const unit = 'ocw-engineering-ready-writer-' + 'a'.repeat(32) + '.service',
    base = '/run/credentials/' + unit;
  const dir = (mode) => ({ isDirectory: () => true, uid: 0, gid: 0, mode });
  const file = { isFile: () => true, uid: 0, gid: 0, mode: 0o440, nlink: 1 };
  const input = {
    base,
    directory: dir(0o550),
    parent: dir(0o755),
    file,
    fsType: 0x01021994,
    mountinfo:
      '45 21 0:44 / ' +
      base +
      ' ro,nosuid,nodev,noexec,relatime,nosymfollow - tmpfs none ro,size=1024k,nr_inodes=1024,mode=700,inode64,noswap\n',
    cgroup: '0::/system.slice/' + unit + '\n',
    uid: 1001,
    gid: 1001,
    groups: [1001],
  };
  assert.equal(nativeCredentialMount(input), true);
  const ghMount = input.mountinfo.replace(' - tmpfs none ro,', ' shared:345 master:316 - tmpfs tmpfs rw,');
  assert.equal(nativeCredentialMount({ ...input, mountinfo: ghMount }), true);
  assert.equal(nativeCredentialMount({ ...input, mountinfo: ghMount.replace(' ro,', ' rw,') }), false);
  for (const changed of [
    { file: { ...file, mode: 0o640 } },
    { file: { ...file, gid: 1001 } },
    { file: { ...file, nlink: 2 } },
    { directory: dir(0o750) },
    { parent: dir(0o775) },
    { fsType: 0x794c7630 },
    { groups: [0, 1001] },
    { uid: 1001, gid: 0 },
    { cgroup: '0::/system.slice/other.service' },
    { mountinfo: input.mountinfo.replace(' ro,', ' rw,') },
    { mountinfo: input.mountinfo.replace('nosymfollow', 'symfollow') },
    { mountinfo: input.mountinfo.replace(' - tmpfs', ' - ext4') },
    { mountinfo: input.mountinfo.replace(base, base + '-other') },
    { mountinfo: input.mountinfo.replace('none ro,', 'none rw,') },
    { mountinfo: input.mountinfo + input.mountinfo },
  ]) {
    assert.equal(nativeCredentialMount({ ...input, ...changed }), false);
  }
});

test('retained engineering recovery pin never re-enables an old admission and only accepts root-pinned current release', () => {
  const metadata = {
    scopeHash: 'a'.repeat(64),
    manifestSha256: 'b'.repeat(64),
    release: { adapterSha256: 'c'.repeat(64), workerRevision: 'd'.repeat(40) },
  };
  assert.throws(() => engineeringRecoveryPin(metadata));
  const recovery = engineeringRecoveryPin({ ...metadata, rootCollector: true });
  assert.deepEqual(engineeringRecoveryPin({ ...metadata, recovery }), recovery);
  assert.throws(() =>
    engineeringRecoveryPin({ ...metadata, release: { ...metadata.release, workerRevision: 'e'.repeat(40) }, recovery }),
  );
  assert.throws(() =>
    engineeringRecoveryPin({ ...metadata, recovery: { ...recovery, historicalManifestSha256: 'e'.repeat(64) } }),
  );
});

test('safe engineering archive rejects traversal, absolute, link, special and duplicate members', async (t) => {
  const dir = await realpath(await mkdtemp('/tmp/ocw-eng-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const before = 'export const x=1;\n',
    after = 'export const x=2;\n';
  const descriptor = { sourceCommit: 'a'.repeat(40), files: ['src.mjs'] };
  const artifact = {
    sourceCommit: descriptor.sourceCommit,
    changes: [{ file: 'src.mjs', before: hash(before), after: hash(after), content: after }],
  };
  const create = `import tarfile,sys,io
path,kind,before=sys.argv[1:]
with tarfile.open(path,'w') as t:
 def add_file(name):
  b=before.encode(); i=tarfile.TarInfo(name); i.size=len(b); t.addfile(i,io.BytesIO(b))
 add_file('src.mjs')
 if kind=='traversal': add_file('../escape')
 elif kind=='absolute': add_file('/absolute')
 elif kind=='duplicate': add_file('src.mjs')
 else:
  i=tarfile.TarInfo('bad'); i.type={'symlink':tarfile.SYMTYPE,'hardlink':tarfile.LNKTYPE,'fifo':tarfile.FIFOTYPE}[kind]; i.linkname='src.mjs';t.addfile(i)
`;
  for (const kind of ['traversal', 'absolute', 'duplicate', 'symlink', 'hardlink', 'fifo']) {
    const sourceArchive = join(dir, kind + '.tar'),
      workspace = await mkdtemp(join(dir, 'work-'));
    execFileSync('/usr/bin/python3', ['-I', '-c', create, sourceArchive, kind, before]);
    await assert.rejects(materializeEngineeringCandidate({ workspace, sourceArchive, artifact, descriptor }));
  }
});

test('engineering witness tracks longer bounded runner but never extends physical authorization', async () => {
  const { supervisedWitnessDeadline } = await import('../supervised-watch.mjs');
  const now = 1000000,
    auth = { validUntil: now + 90000 };
  const e = { admission: { expiresAt: now + 900000 }, request: { profileId: 'bounded-engineering-v1' } };
  assert.equal(supervisedWitnessDeadline(e, auth), now + 840000);
  assert.equal(supervisedWitnessDeadline({ ...e, admission: { expiresAt: now + 180000 } }, auth), now + 240000);
  assert.equal(
    supervisedWitnessDeadline({ ...e, request: { profileId: 'bounded-docs-review-v1' } }, auth),
    now + 270000,
  );
  assert.equal(supervisedWitnessDeadline(e, null), now + 960000);
});

test('root approved public Git registry supports another exact repository and rejects duplicate or substituted pins', async () => {
  const { matchEngineeringGitAccess, validateEngineeringGitRegistry, GITHUB_ENGINEERING_HOST_SHA256 } =
    await import('../src/common/index.mjs');
  const pin = {
    mode: 'ssh-deploy-public-read-v1',
    repository: 'Jason1258t/opencode-worker',
    deployKeyId: 174332006,
    keyFingerprint: 'sKF1nK8FBk/19Yv6GCCrBAX5kcalEIY34WW35KQlJGQ',
    knownHostsSha256: GITHUB_ENGINEERING_HOST_SHA256,
  };
  const registry = { schema: 1, revision: 1, entries: [pin] };
  assert.deepEqual(matchEngineeringGitAccess(pin, pin.repository, registry), pin);
  assert.throws(() => matchEngineeringGitAccess(pin, pin.repository));
  assert.throws(() => matchEngineeringGitAccess({ ...pin, deployKeyId: 1 }, pin.repository, registry));
  assert.throws(() => matchEngineeringGitAccess(pin, 'Jason1258t/unknown', registry));
  assert.throws(() =>
    validateEngineeringGitRegistry({ ...registry, entries: [pin, { ...pin, repository: 'Jason1258t/other' }] }),
  );
  assert.throws(() => validateEngineeringGitRegistry({ ...registry, entries: [{ ...pin, privateKey: 'no' }] }));
  assert.throws(() =>
    validateEngineeringGitRegistry({
      ...registry,
      entries: [
        pin,
        {
          ...pin,
          repository: pin.repository.toLowerCase(),
          deployKeyId: 2,
          keyFingerprint: Buffer.alloc(32, 7).toString('base64').replace(/=+$/, ''),
        },
      ],
    }),
  );
});
