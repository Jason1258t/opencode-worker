import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { engineeringDestination, verifyEngineeringRouteManifest, ENGINEERING_PROFILE } from '../src/common/index.mjs';
import { runEngineeringChecks } from '../src/app/engineering-test-runner.mjs';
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
  assert.match(units['ocw-engineering-semantic-' + id + '.service'], /User=0\n/);
  assert.doesNotMatch(
    units['ocw-engineering-semantic-' + id + '.service'],
    /engineering-git-token|controller-token|pair-key|inference/,
  );
  assert.match(units['ocw-engineering-attest-' + id + '.service'], /User=1006/);
  assert.doesNotMatch(units['ocw-engineering-attest-' + id + '.service'], /controller-token|engineering-writer/);
  assert.match(units['ocw-engineering-execute-' + id + '.service'], /User=1001/);
  assert.throws(() => supervisedUnits({ ...unitInput, engineeringManifest: undefined }));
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
