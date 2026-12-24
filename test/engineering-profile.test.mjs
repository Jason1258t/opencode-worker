import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ENGINEERING_PROFILE,
  validDispatchedEngineeringFailure,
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
import { terminalPacket, engineeringStopRequested } from '../supervised-runtime.mjs';
import { createTerminalReconciliation } from '../terminal-reconciliation.mjs';
import {
  reviewScope,
  neverDispatchedArtifact,
  engineeringStopRemainder,
  counterData,
  envelope,
  checkCounter,
} from '../supervised-review.mjs';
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

test('engineering native source and retained artifact accept a 52 KiB code file, reject over 64 KiB', async (t) => {
  const f = fixture(),
    dir = await mkdtemp('/tmp/ocw-eng-sized-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = 'lib/public.mjs',
    content = '//' + 'x'.repeat(52 * 1024 - 2),
    before = '// old';
  f.spec.documents.files = [{ path: file, text: content, sha256: hash(content) }];
  const validated = validateSupervisedDocuments(f.spec, f.e);
  assert.equal(validated.files[0].text.length, 52 * 1024);
  const work = join(dir, 'runner');
  await mkdir(join(work, 'review', 'lib'), { recursive: true, mode: 0o700 });
  await writeFile(join(work, 'review', file), content, { mode: 0o600 });
  const artifact = {
    sourceCommit: f.descriptor.sourceCommit,
    changes: [{ file, before: hash(before), after: hash(content), content }],
  };
  await writeFile(join(work, 'ordinary-review.json'), JSON.stringify(artifact), { mode: 0o600 });
  const docs = {
    ...f.spec.documents,
    runnerUid: process.getuid(),
    files: [{ path: file, text: before, sha256: hash(before) }],
  };
  assert.deepEqual(await readEngineeringCandidate(work, docs, f.descriptor), artifact);
  const oversize = 'x'.repeat(64 * 1024 + 1);
  f.spec.documents.files = [{ path: file, text: oversize, sha256: hash(oversize) }];
  assert.throws(() => validateSupervisedDocuments(f.spec, f.e));
  assert.throws(() =>
    engineeringArtifactHash(f.descriptor, {
      ...artifact,
      changes: [{ ...artifact.changes[0], content: oversize, after: hash(oversize) }],
    }),
  );
});

test('actual code candidate reconstructs edits and terminal packet requires exact signed effect', async (t) => {
  const f = fixture();
  const dir = await mkdtemp('/tmp/ocw-eng-candidate-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const work = join(dir, 'runner');
  await mkdir(join(work, 'review', 'lib'), { recursive: true, mode: 0o700 });
  const content = 'export const n = 2;\n//' + 'x'.repeat(52 * 1024);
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
  const binding = {
    fixture: 'terminal',
    start: {
      schema: 1,
      state: 'current',
      devId: f.e.devId,
      queueId: f.request.queueId,
      generation: f.request.generation,
      attempt: f.request.attempt,
      project: f.request.project,
      claimIdentity: f.request.claimIdentity,
      holder: 'ocworker',
      committedRev: 4,
    },
  };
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
  const large = witness(record),
    calls = [];
  assert.ok(Buffer.byteLength(large.payload) > 52 * 1024);
  const send = async (method, path, body) => {
    calls.push({ method, path });
    if (method === 'GET')
      return {
        status: 200,
        body: {
          reconciliation: {
            version: 3,
            controlFence: 'server-cas-v1',
            launchFence: 'consume-once-v1',
            exactStartReceipt: true,
            terminalReceipt: true,
            evidence: 'signed-pair-v1',
          },
        },
      };
    assert.equal(body.payload, large.payload);
    return { status: 200, body: { binding } };
  };
  const transport = { enabled: true, orderedControl: true, exclusiveLaunch: true, signedEvidence: true, send };
  await assert.rejects(createTerminalReconciliation(transport).publishEvidence(binding, 'witness', large));
  assert.equal(calls.length, 0);
  const eng = createTerminalReconciliation({ ...transport, engineeringEvidence: true });
  assert.deepEqual(await eng.publishEvidence(binding, 'witness', large), { binding });
  assert.equal(calls.length, 2);
  await assert.rejects(eng.publishEvidence(binding, 'controller', large));
  assert.equal(calls.length, 2);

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

test('mixed NVIDIA / Sybil pool pins provider route to exact second task, no expired/held admissions', () => {
  const a = fixture('alpha', 1, 'main'),
    b = fixture('beta', 2, 'freellmapi');
  const model = 'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1214';
  const now = Date.parse('2026-12-24T00:00:00Z'),
    freeUntil = Date.parse('2026-12-31T10:00:00Z');
  const route = { provider: 'sybil', model, transport: 'opencode', freeUntil };
  b.descriptor.providerRoute = route;
  b.request.engineeringScope = {
    ...b.request.engineeringScope,
    scopeSha256: hash(canonicalEngineeringJson(b.descriptor)),
    providerRoute: route,
  };
  b.ordinaryEngineering.providerRoute = route;
  b.spec.descriptor.model = model;
  b.spec.documents.route = model.slice('sybil/'.length);
  assert.deepEqual(
    engineeringDescriptor({ taskRef: b.e.ref, devId: b.e.devId, request: b.request, files: b.descriptor.files }),
    b.descriptor,
  );
  assert.equal(validateSupervisedDocuments(b.spec, b.e), b.spec.documents);
  const conf = boundedUnitExecutionConfig(b.spec.descriptor, 'http://127.0.0.1:1234');
  const env = boundedOpenCodeEnvironment({ home: '/tmp/fixture', config: conf, key: 'synthetic-local-only' });
  assert.equal(env.SYBIL_API_KEY, 'synthetic-local-only');
  assert.equal(env.NVIDIA_API_KEY, undefined);
  assert.equal(env.FREELLMAPI_API_KEY, undefined);
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT).enabled_providers, ['sybil']);
  assert.throws(() =>
    boundedUnitExecutionConfig({ ...b.spec.descriptor, executorId: 'main' }, 'http://127.0.0.1:1234'),
  );
  const config = {
    ordinaryTaskService: { engineering: true },
    strictDirectPanel: true,
    agentName: 'OCWorker',
    nvidiaUnlimitedAdmission: { model: 'nvidia/approved', transport: 'opencode' },
    sybilFreeAdmission: { model, transport: 'opencode', freeUntil },
    projects: {
      alpha: { ordinaryEngineering: a.ordinaryEngineering },
      beta: { ordinaryEngineering: b.ordinaryEngineering },
    },
  };
  const input = {
    tasks: [a.task, b.task],
    rows: [a.row, b.row],
    config,
    ready: [
      { id: 'main', model: 'nvidia/approved', transport: 'opencode', enabled: true, ready: true, busy: false },
      { id: 'freellmapi', model, transport: 'opencode', enabled: true, ready: true, busy: false },
    ],
    allowed: [1, 2],
    now,
    expiresAt: now + 60000,
  };
  const plans = planPool(input);
  assert.equal(plans.length, 2);
  assert.equal(plans.find((x) => x.grant.devId === 1).policy.budgetBasis, 'owner-unlimited');
  assert.equal(plans.find((x) => x.grant.devId === 2).policy.budgetBasis, 'owner-sybil-free');
  assert.deepEqual(plans.find((x) => x.grant.devId === 2).policy.providerRoute, route);
  assert.equal(plans.find((x) => x.grant.devId === 1).policy.taskBudget.timeMs, 720000);
  const custom = planPool({ ...input, config: { ...config, engineeringRequestTimeoutMs: 60000 } });
  assert.equal(custom.length, 2);
  assert.ok(custom.every((x) => x.policy.requestTimeoutMs === 60000));
  assert.equal(planPool({ ...input, config: { ...config, engineeringRequestTimeoutMs: 120001 } }).length, 0);

  for (const changed of [
    { ...input, now: freeUntil, expiresAt: freeUntil + 60000 },
    { ...input, ready: [input.ready[0], { ...input.ready[1], model: 'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1017' }] },
    { ...input, rows: [a.row, { ...b.row, workerMayTake: false }] },
    { ...input, config: { ...config, sybilFreeAdmission: { ...config.sybilFreeAdmission, freeUntil: freeUntil + 1 } } },
  ]) {
    assert.ok(!planPool(changed).some((x) => x.grant.devId === 2));
  }
  const changed = structuredClone(b.request);
  changed.engineeringScope.providerRoute.freeUntil--;
  assert.throws(() =>
    engineeringDescriptor({ taskRef: b.e.ref, devId: b.e.devId, request: changed, files: b.descriptor.files }),
  );
});

test('engineering consumed never-dispatched stop binds exact empty artifact and two role signatures', () => {
  const f = fixture();
  const authority = generateKeyPairSync('ed25519'),
    operator = generateKeyPairSync('ed25519'),
    controller = generateKeyPairSync('ed25519');
  const publicDer = (k) => k.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const r = f.request,
    e = f.e,
    scopeHash = f.spec.scopeHash;
  const p = [
    'x',
    'controller',
    'operator',
    e.devId,
    r.project,
    r.branch,
    r.queueId,
    r.generation,
    r.attempt,
    r.expectedRev,
    r.invocation,
    r.engineeringScope.sourceCommit,
    null,
    'criterion',
    publicDer(operator),
    publicDer(controller),
    publicDer(authority),
    '',
    r.engineeringScope,
  ];
  const observation = {
    scopeHash,
    purpose: 'unused-revocation',
    managerInvocation: null,
    boot: randomUUID(),
    saved: { state: 'reserved', manager: null, pid: null, stop_ack: 0 },
  };
  const candidate = neverDispatchedArtifact(observation, scopeHash, r.engineeringScope.sourceCommit);
  assert.throws(() =>
    neverDispatchedArtifact(
      { ...observation, managerInvocation: 'b'.repeat(32) },
      scopeHash,
      r.engineeringScope.sourceCommit,
    ),
  );
  const decision = {
    scopeHash,
    approvedDigest: hash(JSON.stringify(candidate.artifact)),
    reportId: 1,
    deliveryVerified: true,
    noIrreversibleEffect: true,
    safeRemainder: true,
  };
  const fence = { scopeHash, reportId: 1, fence: 'b'.repeat(64) };
  const binding = {
    principal: p[1],
    start: {
      schema: 1,
      state: 'current',
      holder: 'ocworker',
      devId: e.devId,
      project: r.project,
      queueId: r.queueId,
      generation: r.generation,
      attempt: r.attempt,
      claimIdentity: r.claimIdentity,
      committedRev: r.expectedRev + 1,
    },
    reportId: 1,
    fence: fence.fence,
    completionId: randomUUID(),
  };
  const args = { e, p, candidate, decision, fence, binding };
  const expected = engineeringStopRemainder(args);
  assert.equal(expected.protocol, 'ordinary-remainder-v1');
  assert.deepEqual(expected.engineeringScope, r.engineeringScope);
  assert.throws(() =>
    engineeringStopRemainder({
      ...args,
      candidate: { ...candidate, artifact: { ...candidate.artifact, changes: [{ file: 'public.mjs' }] } },
    }),
  );
  assert.throws(() =>
    engineeringStopRemainder({
      ...args,
      binding: { ...binding, start: { ...binding.start, claimIdentity: randomUUID() } },
    }),
  );
  const issuedAt = Date.now(),
    ticket = { ...expected, issuedAt, validUntil: issuedAt + 45000 };
  const approval = {
    scope: ticket,
    operatorSignature: sign(null, counterData(p, ticket), operator.privateKey).toString('base64'),
  };
  checkCounter(p, expected, approval);
  const record = {
    binding,
    invocation: r.invocation,
    issuedAt,
    validUntil: ticket.validUntil,
    outcome: 'failed',
    noIrreversibleEffect: true,
    safeRemainder: true,
    requiredDelivery: 'none-pending',
    acceptance: 'incomplete',
    artifact: candidate.artifact,
    remainder: expected.remainder,
    remainderSignature: approval.operatorSignature,
  };
  const params = {
    binding,
    pins: { pairScope: p },
    key: controller.privateKey,
    expectedInvocation: r.invocation,
    success: false,
    engineering: { request: r, devId: e.devId, descriptor: f.descriptor },
  };
  assert.ok(terminalPacket({ ...params, witness: envelope(record, authority.privateKey) }).controller.signature);
  // Retain genuine nonempty generated artifact only for explicit root dispatched-no-effect recovery.
  const file = f.spec.documents.files[0],
    content = 'export const n = 2;\n';
  const artifact = {
    sourceCommit: candidate.artifact.sourceCommit,
    changes: [{ file: file.path, before: file.sha256, after: hash(content), content }],
  };
  const dispatched = { ...candidate, dispatchedNoEffect: true, invocation: 'c'.repeat(32), pid: '123', artifact };
  const dispatchedExpected = engineeringStopRemainder({
    ...args,
    descriptor: f.descriptor,
    candidate: dispatched,
    decision: { ...decision, approvedDigest: hash(JSON.stringify(artifact)) },
  });
  const dispatchedTicket = { ...dispatchedExpected, issuedAt, validUntil: ticket.validUntil };
  const dispatchedSignature = sign(null, counterData(p, dispatchedTicket), operator.privateKey).toString('base64');
  const retained = {
    ...record,
    artifact,
    remainder: dispatchedExpected.remainder,
    remainderSignature: dispatchedSignature,
  };
  assert.throws(() => terminalPacket({ ...params, witness: envelope(retained, authority.privateKey) }));
  assert.ok(
    terminalPacket({
      ...params,
      engineering: { ...params.engineering, dispatchedNoEffect: true },
      witness: envelope(retained, authority.privateKey),
    }).controller.signature,
  );
  assert.throws(() =>
    engineeringStopRemainder({
      ...args,
      descriptor: f.descriptor,
      candidate: { ...dispatched, pid: null },
      decision: { ...decision, approvedDigest: hash(JSON.stringify(artifact)) },
    }),
  );
  assert.throws(() => engineeringStopRemainder({ ...args, descriptor: f.descriptor, candidate: dispatched }));

  // A real historical failed runner is not an unused reservation. Its empty
  // no-result artifact is authorized only by the exact failed observation.
  const noResult = {
    ...candidate,
    invocation: 'd'.repeat(32),
    pid: '456',
    dispatchedNoEffect: true,
    dispatchedFailureNoResult: true,
  };
  noResult.failureEvidence = {
    admission: e.admission,
    invocation: noResult.invocation,
    boot: noResult.boot,
    cgroup: '/system.slice/ocw-supervised-' + e.admission.id + '.service',
    phase: 'definitive-process-failure',
    exit: 78,
  };
  assert.equal(validDispatchedEngineeringFailure(noResult, e), true);
  assert.deepEqual(engineeringStopRemainder({ ...args, descriptor: f.descriptor, candidate: noResult }), expected);
  const failureParams = {
    ...params,
    engineering: { ...params.engineering, dispatchedNoEffect: true, dispatchedFailureNoResult: true },
  };
  assert.ok(terminalPacket({ ...failureParams, witness: envelope(record, authority.privateKey) }).controller.signature);
  assert.throws(() => terminalPacket({ ...failureParams, witness: envelope(retained, authority.privateKey) }));
  const cancelled = { schema: 1, scopeHash, boot: noResult.boot, managerInvocation: noResult.invocation };
  assert.equal(
    engineeringStopRequested({
      candidate: { ...noResult, recovery: { scopeHash } },
      cancellation: cancelled,
      e,
      scopeHash,
      currentBoot: noResult.boot,
      descriptor: f.descriptor,
    }),
    true,
  );
  for (const changed of [
    { ...noResult, failureEvidence: { ...noResult.failureEvidence, exit: 0 } },
    { ...noResult, failureEvidence: { ...noResult.failureEvidence, invocation: 'e'.repeat(32) } },
    {
      ...noResult,
      failureEvidence: {
        ...noResult.failureEvidence,
        admission: { ...e.admission, generation: e.admission.generation + 1 },
      },
    },
    { ...noResult, pid: null },
    { ...noResult, artifact },
    { ...noResult, dispatchedNoEffect: false },
  ]) {
    assert.equal(validDispatchedEngineeringFailure(changed, e), false);
    assert.throws(() => engineeringStopRemainder({ ...args, descriptor: f.descriptor, candidate: changed }));
  }

  assert.throws(() =>
    terminalPacket({ ...params, witness: envelope({ ...record, safeRemainder: false }, authority.privateKey) }),
  );
  assert.throws(() =>
    terminalPacket({
      ...params,
      witness: envelope({ ...record, effect: { kind: 'git-branch-created-v1' } }, authority.privateKey),
    }),
  );
});

test('root collected no-dispatch artifact is the only engineering stop request in strict direct mode', () => {
  const f = fixture(),
    e = f.e,
    scopeHash = f.spec.scopeHash,
    currentBoot = randomUUID();
  const candidate = {
    action: 'collect-stop',
    scopeHash,
    boot: currentBoot,
    invocation: null,
    pid: null,
    artifact: { sourceCommit: e.request.engineeringScope.sourceCommit, changes: [] },
    recovery: { scopeHash },
  };
  const cancellation = { schema: 1, scopeHash, boot: currentBoot, managerInvocation: null };
  const args = { candidate, cancellation, e, scopeHash, currentBoot };
  assert.equal(engineeringStopRequested(args), true);
  const file = f.spec.documents.files[0],
    content = 'export const n=2;\n',
    artifact = {
      sourceCommit: e.request.engineeringScope.sourceCommit,
      changes: [{ file: file.path, before: file.sha256, after: hash(content), content }],
    };
  const dispatched = { ...candidate, dispatchedNoEffect: true, invocation: 'f'.repeat(32), pid: '123', artifact };
  const dispatchedArgs = {
    ...args,
    descriptor: f.descriptor,
    candidate: dispatched,
    cancellation: { ...cancellation, managerInvocation: dispatched.invocation },
  };
  assert.equal(engineeringStopRequested(dispatchedArgs), true);
  assert.throws(() => engineeringStopRequested({ ...dispatchedArgs, cancellation }));
  assert.throws(() =>
    engineeringStopRequested({
      ...dispatchedArgs,
      candidate: { ...dispatched, artifact: { ...artifact, changes: [] } },
    }),
  );
  for (const bad of [
    { ...args, candidate: { ...candidate, scopeHash: 'f'.repeat(64) } },
    { ...args, candidate: { ...candidate, pid: '123' } },
    { ...args, candidate: { ...candidate, recovery: undefined } },
    { ...args, cancellation: { ...cancellation, managerInvocation: 'f'.repeat(32) } },
    { ...args, currentBoot: randomUUID() },
    { ...args, e: { ...e, request: { ...e.request, profileId: 'bounded-docs-review-v1' } } },
  ])
    assert.throws(() => engineeringStopRequested(bad));
});
