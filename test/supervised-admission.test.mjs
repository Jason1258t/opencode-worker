import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { beginSupervisedAttempt, supervisedIntent } from '../supervised-admission.mjs';
for (const executorId of ['main', 'freellmapi'])
  for (const fault of ['reserve', 'start', 'consume', 'stop', 'ok']) {
    test(executorId + ' — резерв, CAS, сбой и рестарт: ' + fault, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'intent-')),
        path = join(dir, 'controller.db');
      const e = {
        devId: 17,
        admission: { id: 'b'.repeat(32) },
        request: {
          project: 'fixture',
          executorId,
          queueId: randomUUID(),
          generation: 2,
          attempt: 1,
          expectedRev: 7,
          claimIdentity: randomUUID(),
          invocation: randomUUID(),
        },
      };
      const r = e.request,
        receipt = {
          schema: 1,
          state: 'current',
          holder: 'ocworker',
          devId: 17,
          project: r.project,
          queueId: r.queueId,
          generation: 2,
          attempt: 1,
          claimIdentity: r.claimIdentity,
          committedRev: 8,
        };
      let db = new DatabaseSync(path);
      t.after(() => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      });
      const hash = '1'.repeat(64);
      let intent = supervisedIntent(db, hash, e);
      const seen = [];
      const attempt = () =>
        beginSupervisedAttempt({
          stage: async () => ({ state: 'staged' }),
          intent,
          stillReady: () => true,
          reserve: async () => {
            assert.equal(intent.read().phase, 'start-intent');
            seen.push('reserve');
            if (fault === 'reserve') throw Error('unknown');
            return { state: 'reserved' };
          },
          publish: async () => () => true,
          launch: async (save) => {
            assert.equal(intent.read().phase, 'start-intent');
            seen.push('start');
            if (fault === 'start') throw Error('unknown');
            if (fault === 'stop') intent.stop();
            assert.equal(save(receipt), true);
            assert.deepEqual(intent.receipt(), receipt);
            assert.equal(intent.read().phase, 'consume-intent');
            seen.push('consume');
            if (fault === 'consume') throw Error('unknown');
            return { state: 'started', receipt };
          },
        });
      if (fault === 'ok') {
        assert.equal((await attempt()).state, 'consumed');
        intent.beforeDispatch();
        assert.throws(() => intent.beforeDispatch());
        intent.registered();
      } else await assert.rejects(attempt());
      db.close();
      db = new DatabaseSync(path);
      intent = supervisedIntent(db, hash, e);
      await assert.rejects(attempt());
      assert.deepEqual(seen, ['reserve', 'start', 'consume'].slice(0, { reserve: 1, start: 2, stop: 2 }[fault] ?? 3));
      assert.throws(() => intent.beforeDispatch());
      if (fault === 'start' || fault === 'stop') {
        intent.stop();
        assert.throws(() =>
          intent.recoverForStop({ recoveryOnly: true, startReceipt: { ...receipt, committedRev: 9 } }),
        );
        intent.recoverForStop({ recoveryOnly: true, startReceipt: receipt });
        assert.deepEqual(intent.receipt(), receipt);
        assert.throws(() => intent.beforeConsume(receipt));
      }
      const other = supervisedIntent(db, '2'.repeat(64), {
        ...e,
        admission: { id: 'c'.repeat(32) },
        request: { ...r, claimIdentity: randomUUID(), invocation: randomUUID() },
      });
      assert.throws(() => other.claim());
    });
  }

import { createTerminalReconciliation } from '../terminal-reconciliation.mjs';
test('Остановка требует отдельной возможности и точного запуска, не использует обычную публикацию', async () => {
  const start = {
    schema: 1,
    state: 'current',
    devId: 17,
    queueId: randomUUID(),
    generation: 2,
    attempt: 1,
    project: 'fixture',
    claimIdentity: randomUUID(),
    holder: 'ocworker',
    committedRev: 8,
  };
  const binding = { start, completionId: randomUUID() },
    invocation = randomUUID();
  const envelope = {
    payload: JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'controller', record: { binding, invocation } }),
    signature: 'a'.repeat(88),
  };
  const reconciliation = {
    version: 3,
    controlFence: 'server-cas-v1',
    launchFence: 'consume-once-v1',
    exactStartReceipt: true,
    terminalReceipt: true,
    revokeOutcome: 'terminal-launch-v1',
    evidence: 'signed-pair-v1',
  };
  let posts = 0;
  const stop = { state: 'evidence-pending', claimIdentity: start.claimIdentity, invocation };
  const client = createTerminalReconciliation({
    enabled: true,
    orderedControl: true,
    exclusiveLaunch: true,
    signedEvidence: true,
    send: async (method, path, body) => {
      if (method === 'GET') return { status: 200, body: { reconciliation } };
      assert.equal(path, 'tasks/17/reconciliation-stop-evidence');
      assert.deepEqual(body, { ...envelope, source: 'controller', claimIdentity: start.claimIdentity });
      posts++;
      return { status: 200, body: { stop } };
    },
  });
  const publish = () => client.publishStopEvidence(binding, 'controller', envelope, invocation);
  await assert.rejects(publish());
  reconciliation.stopEvidence = 'revoked-pair-v1';
  await assert.rejects(client.publishStopEvidence(binding, 'controller', envelope, randomUUID()));
  assert.equal(posts, 0);
  assert.equal((await publish()).state, 'evidence-pending');
  stop.state = 'stopped';
  stop.invocation = randomUUID();
  await assert.rejects(publish());
  assert.equal(posts, 2);
});
import { Store } from '../store.mjs';
import { Worker } from '../worker.mjs';
import { publishSupervisedSlot } from '../supervised-admission.mjs';

test('Одна общая очередь — два слота, конкуренция, потеря ACK и восстановление без legacy', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slots-'));
  const store = new Store(join(dir, 'queue.db'));
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const worker = Object.assign(Object.create(Worker.prototype), {
    store,
    config: { freellmapiEnabled: true },
    directChannel: { control: { version: () => 7 } },
  });
  let ack = true,
    sends = 0;
  worker.publishSnapshot = async () => {
    sends++;
    return ack;
  };
  const publish = (id, task) =>
    publishSupervisedSlot(
      worker,
      task,
      {
        admission: { id: randomUUID().replaceAll('-', '') },
        taskServiceStateVersion: 7,
        devId: task.devId,
        request: {
          project: task.project,
          executorId: id,
          queueId: task.id,
          generation: 1,
          branch: 'review',
          expectedRev: 3,
          claimIdentity: randomUUID(),
          profileId: 'bounded-docs-review-v1',
        },
      },
      { executorId: id, model: 'nvidia/fixture', scopeDigest: 'e'.repeat(64) },
      () => true,
    );
  const tasks = [17, 18, 19].map((id) => store.add('fixture', 'Dev-задача #' + id, 1, 1));
  const current = await publish('main', tasks[0]);
  assert.equal(current(), true);
  await assert.rejects(publish('main', tasks[1]));
  assert.deepEqual(store.get(tasks[1].id), tasks[1]);
  ack = false;
  await assert.rejects(publish('freellmapi', tasks[1]));
  assert.equal(store.runningTasks().length, 2);
  await assert.rejects(publish('freellmapi', tasks[2]));
  assert.equal(sends, 2);
  await assert.rejects(worker.reconcile(store.get(tasks[0].id)), /supervisor/);
  await assert.rejects(worker.cancelTask(tasks[0].id), /supervisor/);
  assert.equal(current(), false);
});
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { exchangeLaunch, requestLaunch, checkLaunchRoles } from '../supervised-launcher.mjs';

test('Раздельные ключи — launcher ждёт сохранения квитанции до consume', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'launch-'));
  const path = join(dir, 'l');
  const context = {
    scopeHash: 'a'.repeat(64),
    documentsHash: 'b'.repeat(64),
    e: {
      ref: 'fixture',
      devId: 17,
      request: { a: 1 },
      controllerUid: 2,
      witnessUid: 3,
      runnerUid: 4,
      supervisorControlGid: 10,
      witnessReadGid: 11,
    },
    spec: { gateUid: 5, documents: { runnerGid: 12 } },
  };
  const roles = { scopeHash: context.scopeHash, admissionUid: 6, operatorUid: 7, effectUid: 8, controlGid: 13 };
  checkLaunchRoles(roles, context);
  for (const uid of [0, 2, 3, 4, 5, 7, 8])
    assert.throws(() => checkLaunchRoles({ ...roles, admissionUid: uid }, context));
  const events = [];
  const receipt = { claimIdentity: randomUUID() };
  const launch = async (ref, id, r, save) => {
    assert.deepEqual([ref, id, r], ['fixture', 17, { a: 1 }]);
    events.push('start');
    if (!(await save(receipt))) throw Error();
    events.push('consume');
    return { state: 'started', receipt };
  };
  const validate = () => {};
  const server = createServer(
    (socket) =>
      void exchangeLaunch(socket, context, launch, () => events.push('intent'), validate).catch(() => socket.destroy()),
  );
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(path);
  await once(server, 'listening');
  const result = await requestLaunch(
    createConnection(path),
    context,
    (r) => {
      assert.deepEqual(r, receipt);
      events.push('saved');
      return true;
    },
    validate,
  );
  assert.deepEqual(result, { state: 'started', receipt });
  assert.deepEqual(events, ['intent', 'start', 'saved', 'consume']);
  await assert.rejects(requestLaunch(createConnection(path), context, () => false, validate));
  assert.equal(events.at(-1), 'start');
});
import { pairRequest } from '../supervised-pair.mjs';
test('Мост проверяет точную область, фазу и квитанцию отдельно от handshake', () => {
  const r = {
    project: 'fixture',
    queueId: randomUUID(),
    generation: 2,
    attempt: 1,
    expectedRev: 7,
    claimIdentity: randomUUID(),
    invocation: randomUUID(),
  };
  const e = { devId: 17, request: r, taskServiceStateVersion: 5 };
  const p = {
    pairScope: ['admission:x', 'controller:x'],
    target: { admissionId: 'a'.repeat(32) },
    digest: 'b'.repeat(64),
  };
  const req = {
    operation: 'handshake',
    protocol: 'ocw-paired-authority/v1',
    target: p.target,
    nonce: randomUUID(),
    data: {},
  };
  assert.equal(pairRequest(req, p, e).operation, 'handshake');
  const start = {
    schema: 1,
    state: 'current',
    holder: 'ocworker',
    devId: 17,
    project: r.project,
    queueId: r.queueId,
    generation: 2,
    attempt: 1,
    claimIdentity: r.claimIdentity,
    committedRev: 8,
  };
  for (const phase of ['start', 'consume', 'terminal']) {
    const binding = {
      principal: 'controller:x',
      start,
      admissionDigest: p.digest,
      stateVersion: 5,
      ...(phase === 'terminal'
        ? { completionId: randomUUID(), fence: 'e'.repeat(64) }
        : { phase, invocation: r.invocation }),
    };
    const message = JSON.stringify(['ocw-admission-pair-v1', p.pairScope, phase, binding, Date.now(), randomUUID()]);
    for (const request of [
      { ...req, operation: 'attest', data: { message } },
      { ...req, operation: 'exclude', data: { binding } },
    ]) {
      assert.equal(pairRequest(request, p, e).phase, phase);
      assert.throws(() => pairRequest(request, p, { ...e, taskServiceStateVersion: 6 }));
      assert.throws(() => pairRequest(request, p, { ...e, request: { ...r, claimIdentity: randomUUID() } }));
      assert.throws(() => pairRequest({ ...request, target: {} }, p, e));
    }
  }
});

import { selectSupervisedWork, publishTerminalPair, engineeringConsumedContinuation } from '../supervised-runtime.mjs';
test('Динамический выбор по очереди и доступным исполнителям без повторного назначения', () => {
  const lanes = ['main', 'freellmapi'].map((executorId) => ({
    executorId,
    provider: 'nvidia',
    accepts: (t) => t.allow.includes(executorId),
  }));
  const tasks = [3, 1, 2].map((devId) => ({ devId, status: 'pending', attempts: [], allow: ['main', 'freellmapi'] }));
  const assignments = () => selectSupervisedWork(tasks, lanes).map(({ lane, task }) => [lane.executorId, task.devId]);
  assert.deepEqual(assignments(), [
    ['main', 3],
    ['freellmapi', 1],
  ]);
  tasks[0].allow = ['freellmapi'];
  assert.deepEqual(assignments(), [
    ['freellmapi', 3],
    ['main', 1],
  ]);
  tasks[1].status = 'running';
  tasks[1].attempts.push({ supervisedId: 'active', executorId: 'main' });
  assert.deepEqual(assignments(), [['freellmapi', 3]]);
  tasks[0].cancelRequested = true;
  assert.deepEqual(assignments(), [['freellmapi', 2]]);
});
test('Историческая квитанция останавливает отправку, смена режима прерывает вторую подпись', async () => {
  const intent = { claimIdentity: randomUUID(), completionId: randomUUID(), fence: 'a'.repeat(64) };
  const binding = { ...intent, start: { claimIdentity: intent.claimIdentity } };
  const sent = [];
  let committed = true;
  const protocol = { readReceipt: async () => committed, publishEvidence: async (_, role) => sent.push(role) };
  const run = () => publishTerminalPair({ protocol, intent, binding, active: () => !sent.length });
  assert.equal(await run(), true);
  assert.equal(sent.length, 0);
  committed = false;
  await assert.rejects(run());
  assert.deepEqual(sent, ['controller']);
});

test('После arm используется сохранённое подтверждение пары, даже при потере ответа доставки', async () => {
  const intent = { claimIdentity: randomUUID(), completionId: randomUUID(), fence: 'b'.repeat(64) };
  const binding = {
    start: { claimIdentity: intent.claimIdentity },
    completionId: intent.completionId,
    fence: intent.fence,
  };
  let count = 0,
    saved = null;
  const protocol = {
    readReceipt: async () => null,
    publishEvidence: async () => {
      count++;
      return { proof: { safeTerminal: true, noCompetingClaim: true }, validUntil: Date.now() + 10000 };
    },
  };
  const args = {
    protocol,
    intent,
    binding,
    controller: { payload: 'a' },
    witness: { payload: 'b' },
    active: () => true,
    saveAck: (value) => (saved = JSON.stringify(value)),
    readAck: () => JSON.parse(saved),
  };
  assert.equal(await publishTerminalPair(args), true);
  assert.equal(await publishTerminalPair(args), true);
  await assert.rejects(publishTerminalPair({ ...args, witness: { payload: 'x' } }));
  await assert.rejects(publishTerminalPair({ ...args, readAck: () => ({ ...JSON.parse(saved), validUntil: 0 }) }));
  assert.equal(count, 2);
});
test('Без ACK WSS локальный резерв не превращается в право начала', async () => {
  const steps = [];
  await assert.rejects(
    beginSupervisedAttempt({
      intent: { claim: () => steps.push('claim'), beforeStart: () => steps.push('beforeStart') },
      stage: async () => ({ state: 'staged' }),
      stillReady: () => true,
      publish: async () => () => false,
      reserve: async () => steps.push('reserve'),
      launch: async () => steps.push('launch'),
    }),
  );
  assert.deepEqual(steps, ['claim']);
});

import { supervisedControllerUnit, supervisedUnits } from '../supervised-units.mjs';
test('Фиксированные службы отделяют UID и сокеты, независимое наблюдение не запускает исполнителя', () => {
  const id = 'a'.repeat(32),
    scopeHash = 'b'.repeat(64);
  const e = { controllerUid: 201, witnessUid: 202, runnerUid: 203, supervisorControlGid: 500, witnessReadGid: 501 };
  const roles = { scopeHash, admissionUid: 204, operatorUid: 205, effectUid: 206, controlGid: 502 };
  const setup = {
    id,
    e,
    roles,
    spec: { scopeHash, gateUid: 207, documents: { runnerGid: 503 } },
    readyGid: 504,
    pairGid: 505,
    port: 8901,
  };
  const other = { ...setup, id: 'c'.repeat(32), port: 8902, e: { ...e, runnerUid: 208, supervisorControlGid: 506 } };
  const service = supervisedControllerUnit([setup, other]);
  assert.match(service, /User=201\nSupplementaryGroups=500 501 502 504 505 506\n/);
  assert.match(service, /LoadCredential=controller-token:/);
  assert.match(service, /LoadCredential=pair-key:/);
  assert.doesNotMatch(service, /upstream|inference|admission-token/);
  assert.throws(() => supervisedControllerUnit([setup, setup]));
  assert.throws(() => supervisedControllerUnit([setup, { ...other, e: { ...other.e, runnerUid: 201 } }]));
  const units = supervisedUnits(setup);
  const get = (role) => units['ocw-' + role + '-' + id + '.service'];
  const runner = get('supervised');
  assert.match(runner, /User=203\nGroup=503/);
  assert.match(runner, /PrivateNetwork=yes/);
  assert.match(runner, /RemainAfterExit=yes/);
  assert.match(runner, /RuntimeMaxSec=180\n/);
  assert.match(runner, /LoadCredential=inference:/);
  assert.doesNotMatch(runner, /ExecStartPre|upstream|pair-key|admission-token|SupplementaryGroups|controller-token/);
  assert.match(get('gate'), /User=207/);
  assert.match(get('witness'), /supervised-watch.mjs/);
  assert.match(get('pair'), /127\.0\.0\.1 8901/);
  for (const unit of Object.values(units)) assert.equal(unit.match(/^ExecStart=/gm).length, 1);
  for (const change of [{ port: 80 }, { pairGid: 503 }, { id: id + '\n' }, { roles: { ...roles, effectUid: 202 } }])
    assert.throws(() => supervisedUnits({ ...setup, ...change }));
});

import { fenceUnsentStart } from '../supervised-broker.mjs';
import { reviewPrefix } from '../supervised-review.mjs';
test('Отзыв резерва возможен только до записи launcher с проверкой обеих сторон отмены', () => {
  for (const at of [0, 1, 2]) {
    let calls = 0,
      cancelled = false;
    assert.equal(
      fenceUnsentStart(
        () => calls++ === at,
        () => {
          cancelled = true;
        },
      ),
      at === 2,
    );
    assert.equal(cancelled, at !== 0);
  }
  assert.throws(() =>
    fenceUnsentStart(
      () => false,
      () => {
        throw Error();
      },
    ),
  );
});
test('Остановка после сбора сохраняет артефакт, после completion требует тот же binding', () => {
  assert.equal(reviewPrefix(true, false, 'approve'), 'operator/stop-');
  assert.equal(
    reviewPrefix(true, true, 'witness', () => ({ completionId: 'same' })),
    'operator/',
  );
  assert.throws(() => reviewPrefix(true, true, 'witness', (name) => ({ completionId: name })));
  assert.throws(() => reviewPrefix(true, true, 'effect', () => ({ completionId: 'same' })));
});

import { stopReviewRoute } from '../supervised-review.mjs';
test('После отправки check до completion остановка сохраняет успех и ждёт исходный fence без повторного check', () => {
  const files = new Set();
  const route = () => stopReviewRoute('/lane', (path) => files.has(path));
  assert.equal(route(), 'remainder');
  files.add('/lane/operator/check.json');
  assert.equal(route(), 'checked');
  for (const action of ['approve', 'check']) assert.throws(() => reviewPrefix(true, false, action, null, true));
  for (const action of ['effect', 'witness']) assert.equal(reviewPrefix(true, false, action, null, true), 'operator/');
  files.add('/lane/activation/stop-completion.json');
  assert.equal(route(), 'checked');
  files.add('/lane/activation/completion.json');
  assert.equal(route(), 'sealed');
});

test('sole queued origin can disappear after consume without stranding exact authorized continuation', () => {
  const now = 100000,
    scopeHash = 'a'.repeat(64),
    boot = randomUUID(),
    receiptSha256 = 'c'.repeat(64);
  const e = {
    devId: 1186,
    admission: { id: 'b'.repeat(32), expiresAt: now + 900000 },
    request: {
      project: 'fixture',
      executorId: 'freellmapi',
      queueId: randomUUID(),
      generation: 3,
      attempt: 1,
      expectedRev: 6,
      claimIdentity: randomUUID(),
      invocation: randomUUID(),
    },
  };
  const r = e.request;
  const receipt = {
    schema: 1,
    state: 'current',
    holder: 'ocworker',
    devId: e.devId,
    project: r.project,
    queueId: r.queueId,
    generation: r.generation,
    attempt: r.attempt,
    claimIdentity: r.claimIdentity,
    committedRev: 7,
  };
  const permit = {
    schema: 1,
    scopeHash,
    boot,
    managerInvocation: null,
    receiptSha256,
    source: 'taskservice-authority',
    purpose: 'consume',
    launchAuthorization: { issuedAt: now, validUntil: now + 120000, receiptSha256 },
  };
  const db = new DatabaseSync(':memory:');
  try {
    const intent = supervisedIntent(db, scopeHash, e);
    const queued = [r.queueId];
    const input = () => ({ baseActive: true, row: intent.read(), e, scopeHash, boot, receipt, permit, now });
    assert.equal(engineeringConsumedContinuation(input()), false);
    intent.claim();
    assert.equal(engineeringConsumedContinuation(input()), false);
    intent.beforeStart();
    intent.beforeConsume(receipt);
    intent.consumed(receipt);
    queued.pop(); // normal canonical queue snapshot after consuming its only origin
    assert.equal(queued.length, 0);
    assert.deepEqual(intent.receipt(), receipt);
    assert.equal(engineeringConsumedContinuation(input()), true);
    for (const patch of [
      { baseActive: false },
      { now: now + 120000 },
      { boot: randomUUID() },
      { receipt: { ...receipt, claimIdentity: randomUUID() } },
      { row: { ...intent.read(), generation: 4 } },
      { permit: { ...permit, scopeHash: 'd'.repeat(64) } },
      { permit: null },
    ])
      assert.equal(engineeringConsumedContinuation({ ...input(), ...patch }), false);
    intent.beforeDispatch();
    assert.equal(engineeringConsumedContinuation(input()), true);
    intent.stop();
    assert.equal(engineeringConsumedContinuation(input()), false);
  } finally {
    db.close();
  }
});

import { generateKeyPairSync, sign } from 'node:crypto';
import { canonicalEngineeringJson } from '../src/common/index.mjs';
import { acceptedRecoveryPair } from '../supervised-pair.mjs';
test('stopped engineering terminal pair accepts only fresh original accepted effect dual proof', () => {
  const keys = [14, 16].map(() => generateKeyPairSync('ed25519')),
    p = { pairScope: [] };
  p.pairScope[14] = keys[0].publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  p.pairScope[16] = keys[1].publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const invocation = randomUUID(),
    claimIdentity = randomUUID(),
    binding = {
      principal: 'controller:fixture',
      start: { claimIdentity },
      completionId: randomUUID(),
      fence: 'a'.repeat(64),
      reportId: 3,
    };
  const e = { request: { profileId: 'bounded-engineering-v1', invocation, claimIdentity } },
    effect = { artifactSha256: 'b'.repeat(64), resultCommit: 'c'.repeat(40) },
    record = {
      binding,
      invocation,
      issuedAt: 1000,
      outcome: 'success',
      acceptance: 'verified',
      requiredDelivery: 'verified',
      noIrreversibleEffect: false,
      effect,
    };
  const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'witness', record }),
    witness = { payload, signature: sign(null, Buffer.from(payload), keys[1].privateKey).toString('base64') };
  const scope = {
    schema: 1,
    kind: 'engineering-accepted-recovery-v1',
    binding,
    invocation,
    artifactSha256: effect.artifactSha256,
    effect,
    issuedAt: 2000,
    validUntil: 92000,
  };
  const proof = {
    scope,
    operatorSignature: sign(null, Buffer.from(canonicalEngineeringJson(scope)), keys[0].privateKey).toString('base64'),
    effectSignature: sign(null, Buffer.from(canonicalEngineeringJson(scope)), keys[1].privateKey).toString('base64'),
  };
  const v = { proof, witness, p, e, binding, now: 3000 };
  assert.equal(acceptedRecoveryPair(v), true);
  assert.throws(() => acceptedRecoveryPair({ ...v, now: 92000 }));
  assert.throws(() => acceptedRecoveryPair({ ...v, binding: { ...binding, fence: 'd'.repeat(64) } }));
  assert.throws(() => acceptedRecoveryPair({ ...v, proof: { ...proof, effectSignature: proof.operatorSignature } }));
  assert.throws(() =>
    acceptedRecoveryPair({
      ...v,
      proof: { ...proof, scope: { ...scope, effect: { ...effect, resultCommit: 'e'.repeat(40) } } },
    }),
  );
});
