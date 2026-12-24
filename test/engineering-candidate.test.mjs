import test from 'node:test';
import assert from 'node:assert/strict';
import {
  engineeringCandidateInput,
  mintEngineeringCandidate,
  reusableEngineeringCandidate,
} from '../src/tasks/index.mjs';
import { engineeringDescriptor } from '../src/common/index.mjs';
const now = 1760000000000;
const fixture = () => ({
  policy: {
    schema: 1,
    revision: 1,
    registrySha256: 'a'.repeat(64),
    projects: [
      {
        id: 'sample',
        repository: 'example/repo',
        sourceRef: 'refs/heads/main',
        allowedFiles: ['src/a.mjs', 'src/b.mjs'],
        checks: [{ id: 'unit', tests: ['test/a.mjs'], expectedNames: ['works'] }],
        routes: [{ executorId: 'main', modelId: 'model-a', networkProfile: 'tunnel' }],
        leaseMs: 300000,
      },
    ],
  },
  registrySha256: 'a'.repeat(64),
  taskRef: 'tfc:example/project:42',
  now,
  task: {
    id: '00000000-0000-4000-8000-000000000001',
    devId: 42,
    project: 'sample',
    status: 'pending',
    queueGeneration: 7,
    attempts: [],
    trackerQueueHold: false,
  },
  row: {
    id: 42,
    project: 'sample',
    queueGeneration: 7,
    status: 'queued',
    workerMayTake: true,
    rev: 8,
    queuedAt: now,
    claimId: null,
    claimHolder: null,
    doneAt: null,
    result: null,
  },
  source: { repository: 'example/repo', ref: 'refs/heads/main', commit: 'b'.repeat(40), verifiedAt: now },
  files: ['src/a.mjs'],
  route: {
    executorId: 'main',
    modelId: 'model-a',
    networkProfile: 'tunnel',
    gatewayId: 'nvidia-api',
    providerId: 'nvidia',
    upstreamModel: 'nvidia/model',
    taskTokenLimit: 15000,
    freeUntil: now + 600000,
  },
  evidence: {
    registrySha256: 'a'.repeat(64),
    modelId: 'model-a',
    gatewayId: 'nvidia-api',
    providerId: 'nvidia',
    networkProfile: 'tunnel',
    verifiedAt: now,
    freeUntil: now + 600000,
    tools: true,
    freeOnly: true,
  },
  migrationAllows: () => true,
});
test('root project allowlist materializes exact scoped candidate for successive canonical incarnations', () => {
  const data = fixture();
  const input = engineeringCandidateInput(data);
  const candidate = mintEngineeringCandidate(input);
  assert.equal(candidate.profile.repository, 'example/repo');
  assert.equal(candidate.request.queueId, data.task.id);
  assert.equal(candidate.request.generation, 7);
  assert.equal(candidate.request.expectedRev, 8);
  assert.ok(engineeringDescriptor({ taskRef: data.taskRef, devId: 42, request: candidate.request, files: data.files }));
  const fresh = fixture();
  fresh.row.queueGeneration = fresh.task.queueGeneration = 8;
  fresh.row.rev = 9;
  fresh.task.id = '00000000-0000-4000-8000-000000000002';
  const next = engineeringCandidateInput(fresh);
  assert.notEqual(input.key, next.key);
  assert.notEqual(candidate.request.invocation, mintEngineeringCandidate(next).request.invocation);
  const replay = engineeringCandidateInput({ ...data, now: now + 1 });
  assert.equal(
    reusableEngineeringCandidate(candidate, replay, now + 1).request.claimIdentity,
    candidate.request.claimIdentity,
  );
  assert.throws(() => reusableEngineeringCandidate(candidate, next, now));
  assert.throws(() => reusableEngineeringCandidate(candidate, input, candidate.admission.expiresAt));
});
test('no candidate for historical holds, unknown claims, stale source/evidence, unapproved file or paid route', () => {
  for (const edit of [
    (x) => (x.migrationAllows = () => false),
    (x) => (x.task.trackerQueueHold = true),
    (x) => (x.task.attempts = [{}]),
    (x) =>
      (x.task.queueAssignment = { queueGeneration: 7, revision: 1, executorId: 'freellmapi', requiresPilot: false }),
    (x) => (x.row.rev = 0),
    (x) => (x.row.claimId = 'unknown'),
    (x) => (x.row.queueGeneration = 9),
    (x) => (x.source.verifiedAt = now - 60001),
    (x) => (x.source.repository = 'other/repo'),
    (x) => (x.files = ['src/private.mjs']),
    (x) => (x.evidence.freeOnly = false),
    (x) => (x.evidence.tools = false),
    (x) => (x.evidence.verifiedAt = now - 60001),
    (x) => (x.route.networkProfile = 'direct'),
    (x) => (x.policy.registrySha256 = 'b'.repeat(64)),
  ]) {
    const data = fixture();
    edit(data);
    assert.throws(() => engineeringCandidateInput(data));
  }
});

test('native selector respects canonical order, active/held/paused executor and fresh evidence', async () => {
  const { selectEngineeringCandidate } = await import('../src/app/engineering-provisioner.mjs');
  const data = fixture();
  const registry = {
    schema: 1,
    revision: 1,
    gateways: [
      {
        id: 'nvidia-api',
        label: 'NVIDIA',
        protocol: 'openai-chat-v1',
        baseURL: 'https://integrate.api.nvidia.com/v1',
        secretRef: 'nvidia-key',
        networkProfile: 'tunnel',
      },
    ],
    providers: [{ id: 'nvidia', label: 'NVIDIA', gatewayId: 'nvidia-api', parentProviderId: null }],
    models: [
      {
        id: 'model-a',
        label: 'Model',
        providerId: 'nvidia',
        upstreamModel: 'nvidia/model',
        tier: 'A',
        freeUntil: now + 600000,
        taskTokenLimit: 15000,
      },
    ],
    executors: [{ id: 'main', label: 'Executor A', enabled: true, modelIds: ['model-a'] }],
  };
  const input = {
    policy: data.policy,
    registry,
    registrySha256: data.registrySha256,
    rows: [data.row],
    local: { tasks: [data.task], pausedExecutors: [] },
    migrationGate: { observe: () => true, allows: () => true, records: () => [] },
    outstanding: [],
    now,
    readEvidence: () => data.evidence,
  };
  assert.equal(selectEngineeringCandidate(input).task.id, data.task.id);
  assert.equal(selectEngineeringCandidate({ ...input, outstanding: ['main'] }), null);
  assert.equal(selectEngineeringCandidate({ ...input, local: { ...input.local, pausedExecutors: ['main'] } }), null);
  assert.equal(
    selectEngineeringCandidate({ ...input, readEvidence: () => ({ ...data.evidence, freeOnly: false }) }),
    null,
  );
  assert.throws(() =>
    selectEngineeringCandidate({ ...input, migrationGate: { observe: () => false, allows: () => true } }),
  );
  const demands = [];
  const stale = {
    ...input,
    readEvidence: () => ({ ...data.evidence, verifiedAt: now - 60001 }),
    onMissingEvidence: (d) => demands.push(d),
  };
  assert.equal(selectEngineeringCandidate(stale), null);
  assert.equal(demands.length, 1);
  assert.equal(demands[0].task.id, data.task.id);
  demands.length = 0;
  for (const changed of [
    { outstanding: ['main'] },
    { local: { ...input.local, pausedExecutors: ['main'] } },
    { rows: [] },
    { local: { ...input.local, tasks: [{ ...data.task, trackerQueueHold: true }] } },
    { local: { ...input.local, tasks: [{ ...data.task, notBefore: now + 1 }] } },
    {
      local: {
        ...input.local,
        tasks: [{ ...data.task, queueAssignment: { queueGeneration: 7, executorId: 'freellmapi' } }],
      },
    },
  ]) {
    assert.equal(selectEngineeringCandidate({ ...stale, ...changed }), null);
  }
  assert.equal(demands.length, 0);
  const { demandProbeKey, freshRouteEvidence } = await import('../src/app/engineering-provisioner.mjs');
  const route = {
    executorId: 'freellmapi',
    providerId: 'sybil',
    gatewayId: 'sybil-api',
    modelId: 'sybil-1214',
    networkProfile: 'direct-sybil',
    upstreamModel: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
    freeUntil: 1798711200000,
  };
  const demand = { task: data.task, row: data.row, route, registrySha256: data.registrySha256 };
  const key = demandProbeKey(demand);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(demandProbeKey({ ...demand, row: { ...data.row, rev: 9 } }), key); // Reorder/revision cannot spend again.
  assert.notEqual(
    demandProbeKey({ ...demand, task: { ...data.task, queueGeneration: 8 }, row: { ...data.row, queueGeneration: 8 } }),
    key,
  );
  assert.equal(demandProbeKey({ ...demand, route: { ...route, providerId: 'nvidia' } }), null);
  assert.equal(demandProbeKey({ ...demand, route: { ...route, freeUntil: route.freeUntil + 1 } }), null);
  assert.equal(
    freshRouteEvidence({ ...data.evidence, freeUntil: data.route.freeUntil + 1 }, data.route, data.registrySha256, now),
    false,
  );
});

test('demand probe reservation admits only the exclusive file creator even with identical bytes', async (t) => {
  const { claimDemandProbe } = await import('../src/app/engineering-provisioner.mjs');
  const { mkdtempSync, readFileSync, rmSync, lstatSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'demand-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'stamp.json'),
    value = { schema: 1, startedAt: now };
  assert.equal(claimDemandProbe(path, value), true);
  assert.equal(claimDemandProbe(path, value), false);
  assert.equal(claimDemandProbe(path, { ...value, startedAt: now + 1 }), false);
  assert.deepEqual(JSON.parse(readFileSync(path)), value);
  assert.equal(lstatSync(path).mode & 0o777, 0o444);
});

test('native renderer produces fixed draft and validates exact manager fingerprint before seal', async () => {
  const { renderEngineeringNative } = await import('../src/app/engineering-native-layout.mjs');
  const { createHash, generateKeyPairSync } = await import('node:crypto');
  const data = fixture();
  const candidate = mintEngineeringCandidate(engineeringCandidateInput(data));
  const control = generateKeyPairSync('ed25519'),
    semantic = generateKeyPairSync('ed25519');
  const roles = {
    controllerUid: 100,
    runnerUid: 101,
    witnessUid: 102,
    admissionUid: 103,
    operatorUid: 104,
    effectUid: 105,
    gateUid: 106,
    semanticUid: 107,
    runnerGid: 110,
    witnessReadGid: 111,
    supervisorControlGid: 112,
    controlGid: 113,
    pairGid: 114,
    readyGid: 115,
    semanticGid: 116,
    testGid: 117,
    port: 18001,
    supervisorControlPublicKey: control.publicKey.export({ type: 'spki', format: 'pem' }),
    semanticPublicKey: semantic.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
  const text = 'export const a=1;\n';
  const input = {
    candidate,
    task: data.task,
    row: data.row,
    roles,
    brief: 'Fix public fixture',
    files: [{ path: 'src/a.mjs', text, sha256: createHash('sha256').update(text).digest('hex') }],
    routePolicy: { nvidiaUnlimitedAdmission: { model: candidate.input.model, transport: 'opencode' } },
    workerRevision: 'c'.repeat(40),
    adapterSha256: 'd'.repeat(64),
    taskServiceOrigin: 'https://example.invalid',
    taskServiceStateVersion: 1,
    now,
  };
  const draft = renderEngineeringNative(input);
  assert.equal(draft.sealed, false);
  assert.equal(draft.dispatchEnrollment, undefined);
  assert.ok(draft.units[draft.runnerUnit].includes('PrivateNetwork=yes'));
  const scoped = renderEngineeringNative({ ...input, canonicalHosts: true });
  const bound = Object.entries(scoped.units)
    .filter(([, text]) => text.includes('BindReadOnlyPaths=/etc/ocw-direct/hosts:/etc/hosts'))
    .map(([name]) => name);
  assert.deepEqual(
    bound.sort(),
    ['admission', 'pair', 'gate', 'engineering-prepare', 'engineering-execute']
      .map((role) => 'ocw-' + role + '-' + candidate.admission.id + '.service')
      .sort(),
  );
  assert.ok(!scoped.units[scoped.runnerUnit].includes('BindReadOnlyPaths='));
  assert.equal(scoped.units[scoped.runnerUnit], draft.units[draft.runnerUnit]);
  assert.throws(() => renderEngineeringNative({ ...input, nativeFingerprint: 'guessed' }));
  const fingerprint =
    '{ path=/usr/bin/node ; argv[]=/usr/bin/node /opt/opencode-worker/supervised-documents.mjs ' +
    candidate.admission.id +
    ' ; ignore_errors=no';
  const sealed = renderEngineeringNative({ ...input, nativeFingerprint: fingerprint });
  assert.equal(sealed.sealed, true);
  assert.equal(sealed.dispatchEnrollment.request.queueId, candidate.request.queueId);
  assert.equal(sealed.documents.scopeHash, sealed.launchRoles.scopeHash);
});

test('signed provisioner CAS reuses exact receipt after lost registration response, never issues another write', async () => {
  const { engineeringRegistrationClient } = await import('../src/app/engineering-registration.mjs');
  const { canonicalEngineeringJson } = await import('../src/common/index.mjs');
  const { generateKeyPairSync, createHash, verify } = await import('node:crypto');
  const data = fixture();
  data.now = Date.now();
  data.source.verifiedAt = data.now;
  data.route.freeUntil = data.now + 600000;
  data.evidence.verifiedAt = data.now;
  data.evidence.freeUntil = data.route.freeUntil;
  const candidate = mintEngineeringCandidate(engineeringCandidateInput(data));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519'),
    profileSha256 = 'f'.repeat(64);
  let receipt = null,
    writes = 0;
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.ok(init.headers['X-OCW-Provisioner'].startsWith('Bearer tfcv_'));
    if (url.endsWith('/read'))
      return receipt ? new Response(JSON.stringify(receipt)) : new Response('', { status: 404 });
    const { signature, ...body } = JSON.parse(init.body);
    assert.ok(verify(null, Buffer.from(canonicalEngineeringJson(body)), publicKey, Buffer.from(signature, 'base64')));
    if (url.endsWith('/register')) {
      writes++;
      receipt = {
        schema: 1,
        state: 'registered',
        admissionId: candidate.admission.id,
        taskRef: candidate.input.taskRef,
        queueId: candidate.request.queueId,
        generation: candidate.request.generation,
        attempt: candidate.request.attempt,
        executorId: candidate.request.executorId,
        claimIdentity: candidate.request.claimIdentity,
        invocation: candidate.request.invocation,
        profileSha256,
        candidateSha256: createHash('sha256').update(canonicalEngineeringJson(candidate)).digest('hex'),
        expiresAt: candidate.admission.expiresAt,
        replayed: false,
      };
      throw Error('reply lost');
    }
    if (url.endsWith('/activate')) {
      receipt = { ...receipt, state: 'ready' };
      return new Response(JSON.stringify(receipt));
    }
    if (url.endsWith('/release')) {
      assert.equal(body.kind, 'never-admitted');
      assert.equal(body.completionId, candidate.request.invocation);
      receipt = { ...receipt, state: 'released' };
      throw Error('reply lost');
    }
    throw Error('unexpected path');
  };
  const client = engineeringRegistrationClient({
    origin: 'https://example.invalid',
    token: 'tfcv_' + 'a'.repeat(43),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl,
  });
  assert.equal((await client.register(candidate, profileSha256)).state, 'registered');
  assert.equal((await client.register(candidate, profileSha256)).state, 'registered');
  assert.equal(writes, 1);
  assert.equal((await client.activate(candidate, profileSha256, 'e'.repeat(64))).state, 'ready');
  const retirement = {
    schema: 1,
    id: candidate.admission.id,
    scopeHash: 'b'.repeat(64),
    queueId: candidate.request.queueId,
    claimIdentity: candidate.request.claimIdentity,
    invocation: candidate.request.invocation,
    generation: candidate.request.generation,
    attempt: candidate.request.attempt,
    devId: candidate.input.devId,
    executorId: candidate.request.executorId,
    physical: 'released',
    kind: 'never-admitted',
    completionId: candidate.request.invocation,
    canonicalClosureSha256: 'c'.repeat(64),
    rootReleaseSha256: 'd'.repeat(64),
  };
  await assert.rejects(client.release(candidate, profileSha256, { ...retirement, physical: 'unknown' }));
  assert.equal((await client.release(candidate, profileSha256, retirement)).state, 'released');
  assert.equal((await client.release(candidate, profileSha256, retirement)).state, 'released');
});

test('automatic server stage reconciles pins and registered CAS using same native scope', async () => {
  const { engineeringRegistrationClient } = await import('../src/app/engineering-registration.mjs');
  const { canonicalEngineeringJson } = await import('../src/common/index.mjs');
  const { generateKeyPairSync, createHash, verify } = await import('node:crypto');
  const data = fixture();
  data.now = Date.now();
  data.source.verifiedAt = data.now;
  data.route.freeUntil = data.now + 600000;
  data.evidence.verifiedAt = data.now;
  data.evidence.freeUntil = data.route.freeUntil;
  const candidate = mintEngineeringCandidate(engineeringCandidateInput(data));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519'),
    profileSha256 = 'f'.repeat(64);
  const native = {
    rootScopeHash: 'b'.repeat(64),
    boot: '00000000-0000-4000-8000-000000000001',
    runnerUid: 101,
    stateVersion: 4,
  };
  let staged = false,
    writes = 0;
  const profile = {
    schema: 1,
    profileSha256,
    pins: {
      target: { admissionId: candidate.admission.id, rootScopeHash: native.rootScopeHash, boot: native.boot },
      request: candidate.request,
      stateVersion: native.stateVersion,
    },
  };
  const receipt = {
    schema: 1,
    state: 'registered',
    admissionId: candidate.admission.id,
    taskRef: candidate.input.taskRef,
    queueId: candidate.request.queueId,
    generation: candidate.request.generation,
    attempt: candidate.request.attempt,
    executorId: candidate.request.executorId,
    claimIdentity: candidate.request.claimIdentity,
    invocation: candidate.request.invocation,
    profileSha256,
    candidateSha256: createHash('sha256').update(canonicalEngineeringJson(candidate)).digest('hex'),
    expiresAt: candidate.admission.expiresAt,
    replayed: false,
  };
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/pins'))
      return staged ? new Response(JSON.stringify(profile)) : new Response('', { status: 404 });
    if (url.endsWith('/read'))
      return staged ? new Response(JSON.stringify(receipt)) : new Response('', { status: 404 });
    if (url.endsWith('/stage')) {
      const { signature, ...body } = JSON.parse(init.body);
      assert.deepEqual(body.native, native);
      assert.ok(verify(null, Buffer.from(canonicalEngineeringJson(body)), publicKey, Buffer.from(signature, 'base64')));
      writes++;
      staged = true;
      throw Error('response lost');
    }
    throw Error('unexpected path');
  };
  const client = engineeringRegistrationClient({
    origin: 'https://example.invalid',
    token: 'tfcv_' + 'a'.repeat(43),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl,
  });
  assert.equal((await client.stage(candidate, native)).receipt.admissionId, candidate.admission.id);
  assert.equal((await client.stage(candidate, native)).profile.profileSha256, profileSha256);
  assert.equal(writes, 1);
  await assert.rejects(client.stage(candidate, { ...native, rootScopeHash: 'c'.repeat(64) }));
});

test('private registration HTTPS verifies CA and actual SPKI before sending bearer', async (t) => {
  const { engineeringRegistrationClient } = await import('../src/app/engineering-registration.mjs');
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { X509Certificate, createHash, generateKeyPairSync } = await import('node:crypto');
  const { createServer } = await import('node:https');
  const { once } = await import('node:events');
  const dir = mkdtempSync(join(tmpdir(), 'ocw-registration-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
      '-days',
      '1',
      '-subj',
      '/CN=private-registration',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  const cert = readFileSync(join(dir, 'cert.pem')),
    key = readFileSync(join(dir, 'key.pem'));
  const serverSpkiSha256 = createHash('sha256')
    .update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  let requests = 0;
  const server = createServer({ cert, key }, (req, res) => {
    requests++;
    assert.equal(req.headers['x-ocw-provisioner'], 'Bearer tfcv_' + 'a'.repeat(43));
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const data = fixture();
  data.now = Date.now();
  data.source.verifiedAt = data.now;
  data.route.freeUntil = data.now + 600000;
  data.evidence.verifiedAt = data.now;
  data.evidence.freeUntil = data.route.freeUntil;
  const candidate = mintEngineeringCandidate(engineeringCandidateInput(data));
  const options = {
    origin: 'https://127.0.0.1:' + server.address().port,
    token: 'tfcv_' + 'a'.repeat(43),
    privateKey: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
    ca: cert,
    serverSpkiSha256,
  };
  await assert.rejects(
    engineeringRegistrationClient({ ...options, serverSpkiSha256: '0'.repeat(64) }).read(candidate, 'f'.repeat(64)),
  );
  assert.equal(requests, 0);
  assert.equal(await engineeringRegistrationClient(options).read(candidate, 'f'.repeat(64)), null);
  assert.equal(requests, 1);
});

test('read-only local queue snapshot binds exact migration marker and controller history without altering rows', async (t) => {
  const { readEngineeringQueueSnapshot } = await import('../src/storage/index.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync, chmodSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  if (process.getuid() === 0) return t.skip('controller reader runs as nonroot');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocw-read-queue-')));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'queue.db'));
  db.exec(
    'create table settings(key text,value text);create table tasks(id text,project text,dev_id integer,status text,data text,created integer,queue_at integer);create table control_state(id integer,version integer);create table supervised_pool_membership(version integer,digest text);',
  );
  for (const [k, v] of [
    ['ordinary-task-service', 'source'],
    ['engineering-migration-gate-v1', 'digest'],
    ['supervised-pool', 'marker'],
    ['paused', 'false'],
  ])
    db.prepare('insert into settings values(?,?)').run(k, v);
  const x = fixture().task;
  db.prepare('insert into tasks values(?,?,?,?,?,?,?)').run(
    x.id,
    x.project,
    x.devId,
    x.status,
    JSON.stringify(x),
    now,
    now,
  );
  db.exec("insert into control_state values(1,1);insert into supervised_pool_membership values(1,'history')");
  db.close();
  const options = { stateDir: dir, uid: process.getuid(), sourceMarker: 'source', migrationDigest: 'digest' };
  const snap = readEngineeringQueueSnapshot(options);
  assert.equal(snap.tasks[0].id, x.id);
  assert.equal(snap.poolMarker, 'marker');
  assert.deepEqual({ ...snap.poolHistory }, { version: 1, digest: 'history' });
  assert.throws(() => readEngineeringQueueSnapshot({ ...options, migrationDigest: 'wrong' }));
});

test('native activation waits only for an absent/listening gate and respects admission expiry and one-shot budgets', async () => {
  const { awaitEngineeringGateReady, engineeringNativeStartTimeout } =
    await import('../src/app/engineering-native-layout.mjs');
  assert.equal(engineeringNativeStartTimeout('enroll', now + 100000, now), 95000);
  assert.equal(engineeringNativeStartTimeout('ready-writer', now + 190000, now), 185000);
  assert.equal(engineeringNativeStartTimeout('ready', now + 100000, now), 95000);
  assert.throws(() => engineeringNativeStartTimeout('ready-writer', now + 185000, now));
  assert.throws(() => engineeringNativeStartTimeout('runner', now + 300000, now));
  let time = now,
    calls = 0;
  const clock = () => time,
    sleep = async (ms) => {
      time += ms;
    };
  const retry = async () => {
    calls++;
    if (calls < 3) throw Object.assign(Error('not published yet'), { code: calls === 1 ? 'ENOENT' : 'ECONNREFUSED' });
    return true;
  };
  assert.equal(await awaitEngineeringGateReady('scope', now + 20000, { check: retry, now: clock, sleep }), true);
  assert.equal(calls, 3);
  assert.equal(time, now + 400);
  calls = 0;
  await assert.rejects(
    () =>
      awaitEngineeringGateReady('scope', now + 20000, {
        check: async () => {
          calls++;
          throw Error('wrong scope');
        },
        now: clock,
        sleep,
      }),
    /wrong scope/,
  );
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(() =>
    awaitEngineeringGateReady('scope', time + 300, {
      check: async () => {
        calls++;
        throw Object.assign(Error('not listening'), { code: 'ENOENT' });
      },
      now: clock,
      sleep,
    }),
  );
  assert.equal(calls, 2);
});

test('dynamic native admission pins the already-unpaused operator version, never a speculative increment', async () => {
  const { engineeringNativeControlVersion } = await import('../src/app/engineering-provisioner.mjs');
  assert.equal(engineeringNativeControlVersion({ paused: false, controlVersion: 6 }), 6);
  assert.throws(() => engineeringNativeControlVersion({ paused: true, controlVersion: 6 }));
  assert.throws(() => engineeringNativeControlVersion({ paused: false, controlVersion: null }));
});

test('native activation starts route-dependent actors only following signed reader readiness', async () => {
  const { engineeringNativeActivationOrder } = await import('../src/app/engineering-native-layout.mjs');
  assert.deepEqual(engineeringNativeActivationOrder.prerequisite, [
    'broker',
    'observer',
    'witness',
    'pair',
    'engineering-semantic',
    'gate',
  ]);
  assert.deepEqual(engineeringNativeActivationOrder.afterReadiness, ['engineering-attest', 'admission']);
  assert.equal(
    engineeringNativeActivationOrder.prerequisite.some(
      (x) => x === 'engineering-attest' || x === 'admission' || x === 'supervised',
    ),
    false,
  );
});

test('retired retained unit is stopped only after exact independent released proof', async () => {
  const { stopVerifiedRetiredRunner } = await import('../src/app/engineering-native-layout.mjs');
  const { canonicalEngineeringJson, poolSha256 } = await import('../src/common/index.mjs');
  const id = 'a'.repeat(32),
    scopeHash = 'b'.repeat(64),
    proof = { schema: 1, id, scopeHash, released: true, boot: 'fixture', managerInvocation: 'fixture' };
  const receipt = {
    id,
    scopeHash,
    physical: 'released',
    rootReleaseSha256: poolSha256(canonicalEngineeringJson(proof)),
  };
  let active = 'active',
    sub = 'exited',
    stops = 0,
    reads = 0;
  const ctl = async (args) => {
    if (args[0] === 'stop') {
      stops++;
      active = 'inactive';
      sub = 'dead';
      return '';
    }
    if (args[3] === 'LoadState') return 'loaded';
    if (args[3] === 'ActiveState') return active;
    if (args[3] === 'SubState') return sub;
    throw Error('unexpected command');
  };
  await stopVerifiedRetiredRunner(receipt, ctl, () => {
    reads++;
    return proof;
  });
  assert.equal(stops, 1);
  assert.equal(reads, 2);
  active = 'active';
  sub = 'running';
  stops = 0;
  reads = 0;
  await assert.rejects(() =>
    stopVerifiedRetiredRunner(receipt, ctl, () => {
      reads++;
      return proof;
    }),
  );
  assert.equal(stops, 0);
  assert.equal(reads, 0);
  sub = 'exited';
  await assert.rejects(() => stopVerifiedRetiredRunner(receipt, ctl, () => ({ ...proof, scopeHash: 'c'.repeat(64) })));
  assert.equal(stops, 0);
});

test('retired dynamic scope cannot recycle roles while its lifecycle tick remains live', async () => {
  const { retiredLifecycleQuiescent } = await import('../src/app/engineering-native-layout.mjs');
  const id = 'a'.repeat(32);
  const state = { LoadState: 'loaded', ActiveState: 'activating', MainPID: '99', ControlGroup: '/system.slice/old' };
  const ctl = async (args) => {
    assert.deepEqual(args.slice(0, 3), ['show', '--value', '-p']);
    assert.equal(args[4], 'ocw-engineering-lifecycle@' + id + '.service');
    return state[args[3]];
  };
  assert.equal(await retiredLifecycleQuiescent(id, ctl), false);
  state.ActiveState = 'failed';
  assert.equal(await retiredLifecycleQuiescent(id, ctl), false);
  state.MainPID = '0';
  assert.equal(await retiredLifecycleQuiescent(id, ctl), false);
  state.ControlGroup = '';
  assert.equal(await retiredLifecycleQuiescent(id, ctl), true);
  state.ActiveState = 'inactive';
  assert.equal(await retiredLifecycleQuiescent(id, ctl), true);
  state.LoadState = 'not-found';
  assert.equal(await retiredLifecycleQuiescent(id, ctl), true);
  await assert.rejects(() => retiredLifecycleQuiescent('../other', ctl));
});

test('canonical hosts map pins only protected Tailnet hostname, never provider names', async () => {
  const { validCanonicalHostsMap } = await import('../src/app/engineering-provisioner.mjs');
  const origin = 'https://oc-worker.example.invalid:28789';
  const good =
    '127.0.0.1 localhost\n127.0.1.1 fixture-host\n::1 ip6-loopback ip6-localhost\n100.106.174.119 oc-worker.example.invalid\n';
  assert.equal(validCanonicalHostsMap(good, origin, 'fixture-host'), true);
  for (const bad of [
    good + '127.0.0.1 api.hub.sybil.com\n',
    good + '100.106.174.120 oc-worker.example.invalid\n',
    good.replace('100.106.174.119', '1.2.3.4'),
    good.replace('oc-worker.example.invalid', 'foreign.invalid'),
    good.replace('fixture-host', 'foreign.invalid'),
  ])
    assert.equal(validCanonicalHostsMap(bad, origin, 'fixture-host'), false);
});
