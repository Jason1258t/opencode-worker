import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ENGINEERING_PROFILE,
  canonicalEngineeringJson,
  engineeringDestination,
  engineeringDescriptor,
  engineeringArtifactHash,
  validateEngineeringEffect,
  readEngineeringCandidate,
} from '../src/common/index.mjs';
import { validateSupervisedDocuments } from '../ordinary-fixed-unit.mjs';
import { boundedUnitExecutionConfig, boundedOpenCodeEnvironment } from '../bounded-model-profile.mjs';
import { planPool } from '../supervised-plan.mjs';
import { ordinaryContract } from '../ordinary-execution.mjs';
import { terminalPacket } from '../supervised-runtime.mjs';
import { reviewScope } from '../supervised-review.mjs';
import { ordinarySourceMarker, ordinaryProjectNames } from '../ordinary-task-service.mjs';
const hash = (v) => createHash('sha256').update(v).digest('hex');
function fixture(project = 'alpha', devId = 1, executorId = 'main') {
  const sourceCommit = 'a'.repeat(40),
    repository = 'owner/' + project,
    files = ['lib/public.mjs'];
  const request = {
    queueId: randomUUID(),
    generation: 2,
    attempt: 1,
    project,
    expectedRev: 3,
    claimIdentity: randomUUID(),
    executorId,
    profileId: ENGINEERING_PROFILE,
    invocation: randomUUID(),
    note: 'approved public code',
  };
  const destinationRef = engineeringDestination({ ...request, devId });
  request.branch = destinationRef.slice(11);
  const ref = 'tfc:pack/pack:' + devId;
  const descriptor = {
    schema: 1,
    profileId: ENGINEERING_PROFILE,
    taskRef: ref,
    project,
    repository,
    sourceCommit,
    destinationRef,
    executorId,
    queueId: request.queueId,
    generation: request.generation,
    attempt: request.attempt,
    expectedRev: request.expectedRev,
    claimIdentity: request.claimIdentity,
    invocation: request.invocation,
    files,
  };
  request.engineeringScope = {
    sourceCommit,
    repository,
    destinationRef,
    scopeSha256: hash(canonicalEngineeringJson(descriptor)),
  };
  const id = '1'.repeat(32),
    expiresAt = Date.now() + 60_000;
  const e = {
    devId,
    ref,
    admission: { id, devId, expiresAt },
    controllerUid: 1001,
    runnerUid: 1002,
    witnessUid: 1003,
    request,
  };
  const text = 'export const n = 1;\n';
  const spec = {
    scopeHash: '0'.repeat(64),
    scopeDigest: 'b'.repeat(64),
    gateUid: 1004,
    descriptor: { executorId, profileId: ENGINEERING_PROFILE, model: 'nvidia/approved', transport: 'opencode' },
    documents: {
      schema: 1,
      scope: {
        id,
        queueId: request.queueId,
        project,
        devId,
        generation: request.generation,
        attempt: request.attempt,
        trackerRev: request.expectedRev,
      },
      controllerUid: e.controllerUid,
      runnerUid: e.runnerUid,
      runnerGid: 1002,
      expiresAt,
      sourceCommit,
      expectedFile: null,
      route: 'approved',
      files: files.map((path) => ({ path, text, sha256: hash(text) })),
      brief: request.note,
    },
  };
  const ordinaryEngineering = {
    dataPolicy: 'public-source-and-card',
    devId,
    expectedRev: request.expectedRev,
    files,
    generation: request.generation,
    profile: ENGINEERING_PROFILE,
    repository,
    requiredTools: ['read', 'edit'],
    route: null,
    sourceCommit,
  };
  const task = {
    id: request.queueId,
    devId,
    project,
    queueGeneration: request.generation,
    status: 'pending',
    attempts: [],
  };
  const row = {
    id: devId,
    project,
    queueGeneration: request.generation,
    rev: request.expectedRev,
    status: 'queued',
    workerMayTake: true,
    kind: 'bug',
  };
  return { e, spec, request, descriptor, ordinaryEngineering, task, row };
}

test('closed engineering descriptor and fixed unit exact model/UID/files, no legacy claim', () => {
  const f = fixture();
  assert.deepEqual(
    engineeringDescriptor({ taskRef: f.e.ref, devId: f.e.devId, request: f.request, files: f.descriptor.files }),
    f.descriptor,
  );
  assert.equal(validateSupervisedDocuments(f.spec, f.e), f.spec.documents);
  const config = boundedUnitExecutionConfig(f.spec.descriptor, 'http://127.0.0.1:1234');
  const env = boundedOpenCodeEnvironment({ home: '/tmp/fixture', config, key: 'synthetic-inference-only-key' });
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT).permission, {
    '*': 'deny',
    external_directory: 'deny',
    read: 'allow',
    edit: 'allow',
  });
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.SSH_AUTH_SOCK, undefined);
  for (const mutate of [
    (x) => (x.e.request.engineeringScope.scopeSha256 = '0'.repeat(64)),
    (x) => (x.e.request.engineeringScope.repository = 'owner/other'),
    (x) => (x.spec.documents.files[0].path = 'lib/other.mjs'),
    (x) => (x.spec.documents.files[0].text = 'bad'),
    (x) => (x.spec.documents.expectedFile = 'review.md'),
    (x) => (x.spec.descriptor.model = 'freellmapi/auto:other'),
    (x) => (x.spec.descriptor.transport = 'other'),
    (x) => x.spec.documents.scope.trackerRev++,
    (x) => (x.spec.documents.files[0].path = 'lib/private.mjs'),
  ]) {
    const altered = structuredClone(f);
    mutate(altered);
    assert.throws(() => validateSupervisedDocuments(altered.spec, altered.e));
  }
  assert.throws(() =>
    ordinaryContract({
      config: {
        ordinaryTaskService: { engineering: true },
        strictDirectPanel: true,
        nvidiaUnlimitedAdmission: { model: 'nvidia/approved', transport: 'opencode' },
        agentName: 'OCWorker',
      },
      project: { ordinaryEngineering: f.ordinaryEngineering },
      task: f.task,
      attempt: {},
      slot: 'freellmapi',
    }),
  );
});

test('two independently pinned projects direct NVIDIA, no FreeLLM fallback, no stale revision', () => {
  const a = fixture('alpha', 1, 'main'),
    b = fixture('beta', 2, 'freellmapi');
  const source = {
    engineering: true,
    projects: ['beta', 'alpha'],
    url: 'https://worker.invalid',
    refPrefix: 'tfc:pack/pack:',
  };
  const config = {
    ordinaryTaskService: source,
    strictDirectPanel: true,
    nvidiaUnlimitedAdmission: { model: 'nvidia/approved', transport: 'opencode' },
    agentName: 'OCWorker',
    projects: {
      alpha: { ordinaryEngineering: a.ordinaryEngineering },
      beta: { ordinaryEngineering: b.ordinaryEngineering },
    },
  };
  assert.deepEqual(ordinaryProjectNames(source), ['alpha', 'beta']);
  assert.notEqual(
    ordinarySourceMarker(source),
    ordinarySourceMarker({
      observeOnly: true,
      projects: source.projects,
      url: source.url,
      refPrefix: source.refPrefix,
    }),
  );
  const ready = ['main', 'freellmapi'].map((id) => ({
    id,
    model: 'nvidia/approved',
    transport: 'opencode',
    enabled: true,
    ready: true,
    busy: false,
  }));
  const now = Date.now();
  const input = {
    tasks: [a.task, b.task],
    rows: [a.row, b.row],
    config,
    ready,
    allowed: [1, 2],
    now,
    expiresAt: now + 50_000,
  };
  assert.deepEqual(
    planPool(input).map((x) => [x.grant.project, x.grant.executorId]),
    [
      ['alpha', 'main'],
      ['beta', 'freellmapi'],
    ],
  );
  assert.deepEqual(
    planPool({ ...input, rows: [{ ...a.row, rev: 4 }, b.row] }).map((x) => x.grant.project),
    ['beta'],
  );
  assert.equal(planPool({ ...input, ready: ready.map((x) => ({ ...x, model: 'freellmapi/auto:other' })) }).length, 0);
});

test('actual code candidate reconstructs edits and terminal packet requires exact signed effect', async (t) => {
  const f = fixture();
  const dir = await mkdtemp('/tmp/ocw-eng-candidate-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const work = join(dir, 'runner');
  await mkdir(join(work, 'review', 'lib'), { recursive: true, mode: 0o700 });
  const content = 'export const n = 2;\n';
  await writeFile(join(work, 'review/lib/public.mjs'), content, { mode: 0o600 });
  const artifact = {
    sourceCommit: f.descriptor.sourceCommit,
    changes: [{ file: 'lib/public.mjs', before: f.spec.documents.files[0].sha256, after: hash(content), content }],
  };
  await writeFile(join(work, 'ordinary-review.json'), JSON.stringify(artifact), { mode: 0o600 });
  const docs = { ...f.spec.documents, runnerUid: process.getuid() };
  assert.deepEqual(await readEngineeringCandidate(work, docs, f.descriptor), artifact);
  const effect = {
    kind: 'git-branch-created-v1',
    repository: f.descriptor.repository,
    destinationRef: f.descriptor.destinationRef,
    sourceCommit: f.descriptor.sourceCommit,
    resultCommit: 'b'.repeat(40),
    artifactSha256: engineeringArtifactHash(f.descriptor, artifact),
    scopeSha256: f.request.engineeringScope.scopeSha256,
  };
  assert.deepEqual(validateEngineeringEffect(f.request, f.e.devId, f.descriptor, artifact, effect), effect);
  const authority = generateKeyPairSync('ed25519'),
    controller = generateKeyPairSync('ed25519');
  const pairScope = [
    'x',
    'controller',
    'operator',
    f.e.devId,
    f.request.project,
    f.request.branch,
    f.request.queueId,
    f.request.generation,
    f.request.attempt,
    f.request.expectedRev,
    f.request.invocation,
    f.descriptor.sourceCommit,
    null,
    'criterion',
    '',
    '',
    authority.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    '',
    f.request.engineeringScope,
  ];
  const acceptedCheck = reviewScope(pairScope, f.request, artifact, 1, { descriptor: f.descriptor, effect });
  const binding = { fixture: 'terminal' };
  const issuedAt = Date.now();
  const record = {
    binding,
    invocation: f.request.invocation,
    issuedAt,
    validUntil: issuedAt + 5000,
    outcome: 'success',
    noIrreversibleEffect: false,
    requiredDelivery: 'verified',
    acceptance: 'verified',
    acceptedCheck,
    artifact,
    effect,
  };
  function witness(r) {
    const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'witness', record: r });
    return { payload, signature: sign(null, Buffer.from(payload), authority.privateKey).toString('base64') };
  }
  const params = {
    binding,
    pins: { pairScope },
    key: controller.privateKey,
    expectedInvocation: f.request.invocation,
    success: true,
    engineering: { request: f.request, devId: f.e.devId, descriptor: f.descriptor },
  };
  assert.ok(terminalPacket({ ...params, witness: witness(record) }).controller.signature);
  for (const bad of [
    { ...record, effect: undefined },
    { ...record, effect: { ...effect, resultCommit: f.descriptor.sourceCommit } },
    { ...record, acceptedCheck: { ...acceptedCheck, effect: { ...effect, scopeSha256: '0'.repeat(64) } } },
    { ...record, noIrreversibleEffect: true },
  ])
    assert.throws(() => terminalPacket({ ...params, witness: witness(bad) }));
  await writeFile(join(work, 'ordinary-review.json'), JSON.stringify({ ...artifact, changes: [] }), { mode: 0o600 });
  await assert.rejects(readEngineeringCandidate(work, docs, f.descriptor));
});
