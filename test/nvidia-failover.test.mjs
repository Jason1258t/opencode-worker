import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planNvidiaSameTierRetry,
  sameTierRetryOverride,
  observeNvidiaNativeTransient,
  nvidiaRouteFault,
  planNvidiaUntouchedAdmission,
} from '../nvidia-failover.mjs';
import { modelTiers } from '../model-tiers.mjs';
import { providerModel } from '../model.mjs';
const now = 1760000000000;
const [superId, kimiId, glmId] = modelTiers.S;
const aId = modelTiers.A[0];
const previous = { model: providerModel(superId), provider: 'nvidia', executorId: 'main', number: 1 };
const task = { id: 'fixture', attempts: [previous], retryCount: 0 };
const result = {
  ok: false,
  retryable: true,
  resumeable: false,
  agentStarted: false,
  toolUsed: false,
  finishedAt: now,
  provenance: { queueId: task.id, attemptNumber: 1, rootSessionId: null },
  network: { operation: 'model', status: 503 },
};
const probe = (id, patch = {}) => ({
  id,
  provider: 'nvidia',
  tier: modelTiers.S.includes(id) ? 'S' : 'A',
  offered: ['nvidia'],
  status: 'available',
  checkedAt: now - 1000,
  ...patch,
});
const options = {
  task,
  attempt: previous,
  result,
  disposition: 'fresh-retry',
  modelSource: 'auto',
  requestedTier: 'S',
  availability: [probe(glmId), probe(kimiId), probe(superId)],
  now,
  random: () => 0,
  retryConfig: { retryBaseMs: 30000, retryMaxMs: 300000, maxAttempts: 4 },
};
const plan = (patch = {}) => planNvidiaSameTierRetry({ ...options, ...patch });

test('static policy order, same NVIDIA tier, and absolute wait; no existing session mutation', () => {
  const selected = plan();
  assert.equal(selected.action, 'retry');
  assert.equal(selected.model, providerModel(kimiId));
  assert.equal(selected.fromModel, previous.model);
  assert.equal(selected.notBefore, now + 30000);
  assert.equal(sameTierRetryOverride(selected, { task, provider: 'nvidia', now }), null);
  assert.equal(sameTierRetryOverride(selected, { task, provider: 'nvidia', now: now + 30000 }), selected.model);
  assert.equal(sameTierRetryOverride(selected, { task, provider: 'freellmapi', now: now + 30000 }), null);
  assert.equal(
    sameTierRetryOverride(selected, {
      task: { ...task, recovery: { sessionId: 'old' } },
      provider: 'nvidia',
      now: now + 30000,
    }),
    null,
  );
  assert.equal(
    sameTierRetryOverride({ ...selected, model: providerModel(aId) }, { task, provider: 'nvidia', now: now + 30000 }),
    null,
  );
  assert.equal(sameTierRetryOverride(selected, { task, provider: 'nvidia', now: selected.validUntil }), null);
});

test('does not turn a listed, out-of-date, timed-out, different-provider or lower-tier model into backup', () => {
  const noReserve = [
    probe(kimiId, { status: 'unavailable' }),
    probe(glmId, { status: 'unavailable' }),
    probe(aId),
    probe(kimiId, { provider: 'freellmapi', offered: ['freellmapi'] }),
  ];
  assert.deepEqual(plan({ availability: noReserve }), {
    action: 'hold',
    reason: 'no-fresh-same-tier-reserve',
    notBefore: now + 30000,
  });
  assert.equal(
    plan({ availability: [probe(kimiId, { checkedAt: now - 60_000 })], evidenceAgeMs: 60_000 }).action,
    'hold',
  );
  assert.equal(plan({ availability: [probe(kimiId, { checkedAt: now + 1 })] }).action, 'hold');
  assert.equal(plan({ availability: [probe(kimiId, { offered: [] })] }).action, 'hold');
  assert.equal(
    plan({ availability: [probe(kimiId), probe(kimiId, { checkedAt: now, status: 'unavailable' })] }).action,
    'hold',
  );
  assert.equal(plan({ availability: [probe(kimiId, { status: 'unverified' })] }).action, 'hold');
});

test('does not rerun an already tried model, or a candidate still cooling; may use independently ready GLM', () => {
  const prior = { ...previous, number: 0, model: providerModel(kimiId) };
  assert.equal(plan({ task: { ...task, attempts: [prior, previous] } }).model, providerModel(glmId));
  assert.equal(plan({ cooldownByModel: { [providerModel(kimiId)]: now + 60000 } }).model, providerModel(glmId));
  assert.equal(
    plan({ cooldownByModel: { [providerModel(kimiId)]: now + 60000, [providerModel(glmId)]: now + 60000 } }).action,
    'hold',
  );
});

test('Retry-After takes precedence; a provider-wide or unattributed 429 does not hop models', () => {
  const ratelimit = { ...result, network: { operation: 'model', status: 429 }, retryAfterMs: 240000 };
  assert.deepEqual(plan({ result: ratelimit }), {
    action: 'hold',
    reason: 'provider-rate-limit',
    notBefore: now + 240000,
  });
  const scoped = plan({ result: ratelimit, rateLimitScope: 'model' });
  assert.equal(scoped.action, 'retry');
  assert.equal(scoped.notBefore, now + 240000);
  assert.equal(plan({ result: { ...ratelimit, retryAfterMs: 3600000 }, rateLimitScope: 'model' }).action, 'hold');
  assert.equal(plan({ task: { ...task, notBefore: now + 300000 } }).notBefore, now + 300000);
});

test('fail closed on any existing/resumable session, actions, unknown provenance, team scope or pin', () => {
  for (const patch of [
    { toolUsed: true },
    { toolUsed: undefined },
    { agentStarted: true },
    { agentStarted: undefined },
    { sessionId: 'session' },
    { resumeable: true },
    { retryable: false },
    { setupBlocked: true },
    { provenance: { queueId: 'another', attemptNumber: 1, rootSessionId: null } },
    { provenance: { queueId: task.id, attemptNumber: 2, rootSessionId: null } },
    { provenance: { queueId: task.id, attemptNumber: 1, rootSessionId: 'existing' } },
  ])
    assert.equal(plan({ result: { ...result, ...patch } }).action, 'unchanged', JSON.stringify(patch));
  for (const patch of [
    { modelSource: 'manual' },
    { requestedTier: 'A' },
    { disposition: 'resume' },
    { task: { ...task, recovery: { sessionId: 'same' } } },
    { task: { ...task, retryCount: 3 } },
    { task: { ...task, cancelRequested: true } },
    { attempt: { ...previous, pilot: true } },
    { attempt: { ...previous, provider: 'freellmapi' } },
  ])
    assert.equal(plan(patch).action, 'unchanged');
});

test('only structured transient model failures accepted; repository/transport/auth errors do not switch', () => {
  for (const network of [
    { operation: 'git', status: 503 },
    { operation: 'model', status: 401 },
    { operation: 'model', status: 403 },
    { operation: 'model', status: 404 },
    { operation: 'model', status: 400 },
    { operation: 'catalog', status: 503 },
    { operation: 'model', status: null, cause: { code: 'ENOTFOUND' } },
    { operation: 'model', status: null, cause: { message: 'timed out' } },
  ])
    assert.equal(plan({ result: { ...result, network } }).action, 'unchanged');
  assert.equal(
    plan({
      result: { ...result, network: { operation: 'model', status: null, cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } } },
    }).action,
    'retry',
  );
});

test('actual Worker reconcile, SQLite and Instance start use fresh same-tier reserve; no reserve holds and note delivered', async (t) => {
  const { Worker } = await import('../worker.mjs');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { tmpdir } = await import('node:os');
  const temp = await fs.mkdtemp(path.join(tmpdir(), 'ocw-nvidia-live-path-'));
  const starts = [];
  const notices = [];
  const config = {
    stateDir: temp,
    agentHome: temp,
    agentName: 'fixture',
    projects: { demo: { repo: temp } },
    modelSource: 'auto',
    modelTier: 'S',
    model: previous.model,
    modelChatUrl: 'http://127.0.0.1:9/v1/chat/completions',
    maxAttempts: 4,
    retryBaseMs: 0,
    retryMaxMs: 0,
    pollMs: 25,
  };
  const worker = new Worker(
    config,
    {
      async inspect() {
        return { LoadState: 'loaded', ActiveState: 'failed', SubState: 'failed', MainPID: 0, Result: 'exit-code' };
      },
      async start(row, attempt) {
        starts.push({
          row,
          attempt,
          input: JSON.parse(await fs.readFile(path.join(attempt.dir, 'input.json'), 'utf8')),
        });
      },
    },
    null,
    {
      async note(devId, message) {
        notices.push([devId, message]);
      },
    },
  );
  t.after(async () => {
    worker.store.close();
    await fs.rm(temp, { recursive: true, force: true });
  });
  worker.workspaceHygiene = async () => null;
  worker.networkUp = async () => true;
  const row = worker.store.add('demo', 'Dev-задача #42');
  const dir = path.join(temp, 'native-failed-attempt');
  await fs.mkdir(dir);
  const startedAt = Date.now() - 4000;
  const attempt = { ...previous, dir, unit: 'fixture.service', startedAt, activeMs: 0 };
  await fs.writeFile(
    path.join(dir, 'result.json'),
    JSON.stringify({
      ...result,
      finishedAt: Date.now() - 1000,
      provenance: { queueId: row.id, attemptNumber: 1, rootSessionId: null },
    }),
  );
  const running = worker.store.update(row.id, { status: 'running', slot: 0, queueGeneration: 7, attempts: [attempt] });
  const read = () => worker.store.get(row.id);
  const currentProbe = (model, status) => probe(model, { status, checkedAt: Date.now() - 20 });
  worker.availability.records = [currentProbe(kimiId, 'unavailable'), currentProbe(glmId, 'unavailable')];
  await worker.reconcile(running);
  assert.equal(read().status, 'blocked');
  assert.match(read().error, /Ожидание свежей проверки резерва NVIDIA/);
  assert.equal(read().nvidiaFailover?.attempt, 1);
  assert.equal(worker.store.attemptResult(row.id, 1).outcome, 'failed');
  await worker.launch(read());
  assert.equal(read().status, 'blocked');
  assert.equal(read().attempts.length, 1);
  assert.equal(starts.length, 0);
  assert.equal(notices.filter(([, body]) => body.includes('Резерв NVIDIA')).length, 0);
  worker.availability.records = [currentProbe(kimiId, 'available'), currentProbe(glmId, 'unavailable')];
  await worker.launch(read(), 'freellmapi');
  assert.equal(starts.length, 0);
  await worker.launch(read(), 'nvidia');
  assert.equal(read().status, 'running');
  assert.equal(read().attempts.length, 2);
  assert.equal(read().nvidiaFailover, null);
  assert.equal(read().recovery, null);
  assert.equal(starts[0].attempt.model, providerModel(kimiId));
  assert.equal(starts[0].attempt.number, 2);
  assert.equal(starts[0].input.config.model, providerModel(kimiId));
  assert.equal(starts[0].input.config.modelDelegation.S.fullModel, providerModel(kimiId));
  assert.deepEqual(Object.keys(starts[0].input.config.modelDelegation), ['S']);
  assert.ok(
    notices.some(
      ([id, body]) => id === 42 && body.includes('Резерв NVIDIA того же тира S') && body.includes('kimi-k3.1-pro'),
    ),
  );
  assert.equal(config.model, previous.model);
  assert.match(await fs.readFile(path.join(dir, 'journal.jsonl'), 'utf8'), /same-tier-retry/);
});

test('native SSE must bind exact root/model/provider, durable step and typed failure, not subagent or 429', () => {
  const root = 'ses_fixture_root';
  const base = (type, seq, data = {}, sessionID = root) => ({
    type,
    created: now + seq,
    durable: { version: 1, aggregateID: sessionID, seq },
    data: { sessionID, assistantMessageID: 'msg_1', ...data },
  });
  const start = (id = superId, providerID = 'nvidia') => base('session.step.started', 1, { model: { id, providerID } });
  const error = (status = 503) => ({ error: { status, type: 'provider.internal' } });
  const retry = (status, sessionID) => base('session.retry.scheduled', 2, error(status), sessionID);
  const observe = () => observeNvidiaNativeTransient({ sessionId: root, model: previous.model });
  for (const first of [
    null,
    start(undefined, 'freellmapi'),
    start(kimiId),
    start('unknown'),
    { ...start(), durable: undefined },
  ]) {
    const observer = observe();
    if (first) observer.accept(first);
    observer.accept(retry(503));
    assert.equal(observer.read(), null);
  }
  const observer = observe();
  observer.accept(start());
  observer.accept(retry(503, 'ses_fixture_child'));
  observer.accept(retry(429));
  observer.accept(base('session.retry.scheduled', 2, { ...error(503), assistantMessageID: 'msg_other' }));
  assert.equal(observer.read(), null);
  observer.accept(retry(503));
  const evidence = observer.read();
  assert.equal(evidence.model, previous.model);
  const nTask = { ...task, queueGeneration: 7 };
  const started = { ...previous, startedAt: now };
  const native = {
    ...result,
    agentStarted: true,
    sessionId: root,
    finishedAt: now + 3,
    network: { operation: 'model', status: 400 },
    provenance: { rootSessionId: root, attemptNumber: 1, queueId: task.id, queueGeneration: 7 },
    nvidiaNativeTransient: evidence,
  };
  const fault = (value = native, current = nTask) =>
    nvidiaRouteFault({ task: current, attempt: started, result: value, now: now + 4 });
  assert.equal(fault().model, previous.model);
  assert.equal(fault({ ...native, nvidiaNativeTransient: null, network: { operation: 'model', status: 503 } }), null);
  assert.equal(fault(native, { ...nTask, queueGeneration: 8 }), null);
  assert.equal(fault({ ...native, nvidiaNativeTransient: { ...evidence, status: 429 } }), null);
  assert.equal(fault({ ...native, network: { operation: 'model', status: 429 } }), null);
  assert.equal(fault({ ...native, nvidiaNativeTransient: { ...evidence, model: providerModel(kimiId) } }), null);
});

test('future fault applies only to first untouched NVIDIA admission, expires, and cannot use stale or down-tier proof', () => {
  const future = { id: 'fixture-next', attempts: [], queueGeneration: 4 };
  const fault = { model: previous.model, tier: 'S', observedAt: now - 1000, notBefore: now + 60000 };
  const args = {
    task: future,
    modelSource: 'auto',
    requestedTier: 'S',
    selectedModel: previous.model,
    faults: [fault],
    now,
  };
  assert.equal(planNvidiaUntouchedAdmission({ ...args, availability: [probe(aId)] }).action, 'hold');
  const available = [probe(kimiId)];
  assert.equal(planNvidiaUntouchedAdmission({ ...args, availability: available }).model, providerModel(kimiId));
  assert.equal(planNvidiaUntouchedAdmission({ ...args, task, result, availability: available }), null);
  assert.equal(
    planNvidiaUntouchedAdmission({
      ...args,
      task: { ...future, recovery: { sessionId: 'old' } },
      availability: available,
    }),
    null,
  );
  assert.equal(planNvidiaUntouchedAdmission({ ...args, modelSource: 'manual', availability: available }), null);
  assert.equal(planNvidiaUntouchedAdmission({ ...args, now: now + 16 * 60_000, availability: available }), null);
});
