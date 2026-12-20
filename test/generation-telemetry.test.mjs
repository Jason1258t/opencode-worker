import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Worker } from '../worker.mjs';
import { createApi } from '../api.mjs';
import { attemptContext } from '../collector.mjs';
import { collectExecutorMetrics, assessExecutor } from '../executor-assessment.mjs';
import { emitTelemetry } from '../providers.mjs';

test('два слота: реальный reconcile → SQLite/outbox и HTTP /stats без ложной приёмки', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw985-telemetry-'));
  const stopped = { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', MainPID: 0, Result: 'success' };
  const secret = 'fixture-auth-token-not-production';
  const worker = new Worker(
    {
      token: secret,
      stateDir: root,
      host: '127.0.0.1',
      port: 0,
      agentName: 'fixture',
      projects: {},
      ocwAnalyticsUrl: '',
      ocwAnalyticsServiceRoleKey: '',
      maxAttempts: 1,
      pollMs: 25,
    },
    {
      async inspect() {
        return stopped;
      },
    },
  );
  const api = createApi(worker).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const get = async () => {
    const response = await fetch('http://127.0.0.1:' + api.address().port + '/stats', {
      headers: { Authorization: 'Bearer ' + secret },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    assert.deepEqual(await get(), []);
    const now = 1797601000000;
    async function add(devId, provider, executorId, withUsage, ok) {
      const row = worker.store.add('fixture', 'Dev-задача #' + devId);
      const dir = path.join(root, 'attempt-' + devId);
      await fs.mkdir(dir);
      const attempt = {
        dir,
        number: 1,
        unit: 'fixture-' + devId,
        provider,
        executorId,
        model: 'configured/not-actual',
        startedAt: now,
        activeMs: 100,
      };
      worker.store.update(row.id, { status: 'running', attempts: [attempt] });
      if (withUsage)
        await fs.writeFile(
          path.join(dir, 'usage.json'),
          JSON.stringify([
            {
              sessionId: 'session-shared-text',
              parentSessionId: null,
              model: 'actual/' + devId,
              status: ok ? 'completed' : 'failed',
              startedAt: now,
              finishedAt: now + 100,
              tokens: { input: 5, output: 2 },
            },
            ...(ok
              ? [
                  {
                    sessionId: 'child',
                    parentSessionId: 'session-shared-text',
                    model: 'actual/child',
                    status: 'running',
                    startedAt: now,
                    finishedAt: now + 110,
                    tokens: { input: 1, output: 3 },
                  },
                ]
              : []),
          ]),
        );
      await fs.writeFile(
        path.join(dir, 'progress.json'),
        JSON.stringify({ model: 'must/not/store', tokens: { input: 2000 } }),
      );
      await fs.writeFile(
        path.join(dir, 'result.json'),
        JSON.stringify({ ok, retryable: false, ...(ok && { completionKind: 'warning' }) }),
      );
      return { row, dir, attempt };
    }
    const a = await add(10, 'nvidia', 'main', true, true);
    const b = await add(11, 'freellmapi', 'freellmapi', true, false);
    worker.store.update(a.row.id, { createdAt: now - 500, readyAt: now - 75, readyGeneration: 3, queueGeneration: 3 });
    worker.store.update(b.row.id, { createdAt: now - 500, readyAt: now - 75, readyGeneration: 2, queueGeneration: 3 });
    assert.equal(worker.store.list().filter((x) => x.status === 'running').length, 2);
    // Две физические пробы того же времени не привязываются к любой из двух попыток.
    const probe = { at: now, kind: 'probe', key: 'actual/probe', outcome: 'completed' };
    emitTelemetry({ ...probe, physicalCallId: 'probe-A' });
    emitTelemetry({ ...probe, physicalCallId: 'probe-B' });
    emitTelemetry({ ...probe, physicalCallId: 'probe-A' });
    await worker.reconcile(worker.store.get(a.row.id));
    await worker.reconcile(worker.store.get(b.row.id));
    const blank = await add(12, 'nvidia', 'main', false, false);
    await worker.reconcile(worker.store.get(blank.row.id));
    const ctx = attemptContext({ project: 'fixture', taskId: a.row.id, attemptNumber: 1, attempt: a.attempt });
    assert.deepEqual(
      await worker.collector.recordUsageTree({ attemptDir: a.dir, context: ctx, terminalEvidence: true }),
      ['duplicate', 'duplicate'],
    );
    const rows = await get();
    assert.equal(
      rows.reduce((n, r) => n + r.samples, 0),
      5,
    );
    assert.equal(rows.find((r) => r.model === 'actual/10').executor, 'main');
    assert.equal(rows.find((r) => r.model === 'actual/11').executor, 'freellmapi');
    assert.equal(rows.find((r) => r.model === 'actual/child').unknown, 1);
    assert.equal(rows.find((r) => r.model === 'actual/probe').executor, 'control');
    assert.equal(rows.find((r) => r.model === 'actual/probe').samples, 2);
    assert.ok(!rows.some((r) => r.model === 'must/not/store'));
    assert.equal(worker.collector.handleTelemetry({ ...probe }), 'invalid');
    assert.throws(() => worker.store.recordGenerationAndEnqueue({}), TypeError);
    assert.equal(worker.store.outboxPending().length, 0);
    const saved = worker.store.db.prepare('select * from generation_events').all();
    assert.equal(saved.find((x) => x.model === 'actual/child').parent_session_id, 'session-shared-text');
    assert.equal(saved.find((x) => x.model === 'actual/11').attempt_id, b.row.id + '#1');
    assert.equal(saved.find((x) => x.model === 'actual/probe').task_id, null);
    assert.equal(worker.store.attemptResult(a.row.id, 1).result.runnerOutcome, 'completed');
    assert.equal(worker.store.attemptResult(b.row.id, 1).result.runnerOutcome, 'failed');
    assert.equal(worker.store.attemptResult(a.row.id, 1).result.queueMs, 75);
    assert.equal(worker.store.attemptResult(a.row.id, 1).result.queueTiming, 'observed-ready-v1');
    assert.equal(worker.store.attemptResult(a.row.id, 1).result.enqueuedMs, 500);
    assert.equal(worker.store.attemptResult(b.row.id, 1).result.queueMs, null);
    assert.equal(worker.store.attemptResult(blank.row.id, 1).result.queueMs, null);
    const unknown = collectExecutorMetrics({ store: worker.store, executor: 'main', project: 'fixture' });
    assert.equal(unknown.nSteps, 0);
    assert.equal(unknown.stageOutcome.runner.completed, 1);
    assert.equal(unknown.stageOutcome.check.unknown, 2);
    assert.equal(unknown.stageOutcome.delivery.unknown, 2);
    assert.equal(assessExecutor(unknown).firstPassRate, null);
    worker.store.finalizeAttempt('fixture-accepted', 1, {
      outcome: 'completed',
      result: {
        executorId: 'main',
        project: 'fixture',
        runnerOutcome: 'completed',
        checkPassed: true,
        delivered: true,
        accepted: true,
        firstAccepted: true,
      },
    });
    const scored = collectExecutorMetrics({ store: worker.store, executor: 'main', project: 'fixture' });
    assert.equal(scored.stageOutcome.acceptance.unknown, 2);
    assert.equal(scored.stageOutcome.acceptance.accepted, 1);
    assert.equal(assessExecutor(scored).acceptanceRate, 100);
    const physical = {
      at: now,
      origin: 'live',
      outcome: 'completed',
      executor: 'main',
      project: 'fixture',
      taskId: a.row.id,
      attemptId: a.row.id + '#1',
      session: 'session-shared-text',
      key: 'actual/10',
      durationMs: 120,
    };
    assert.equal(worker.collector.handleTelemetry({ ...physical, physicalCallId: 'first', retryIndex: 0 }), 'stored');
    assert.equal(
      worker.collector.handleTelemetry({ ...physical, physicalCallId: 'retry', outcome: 'failed', retryIndex: 1 }),
      'stored',
    );
    assert.equal(
      worker.collector.handleTelemetry({ ...physical, physicalCallId: 'retry', outcome: 'failed', retryIndex: 1 }),
      'duplicate',
    );
    const exact = collectExecutorMetrics({
      store: worker.store,
      executor: 'main',
      project: 'fixture',
      model: 'actual/10',
    });
    assert.equal(exact.nSteps, 2);
    assert.equal(exact.totalRetries, 1);
    assert.equal(exact.generationByOutcome.completed, 1);
    assert.equal(exact.generationByOutcome.failed, 1);
    assert.equal(assessExecutor(exact).rRaw, 50);
    assert.equal(scored.timings.active.n, 2);
    assert.equal(scored.timings.active.p90Ms, 100);
    assert.equal(scored.timings.wall.p90Ms, null);
  } finally {
    await new Promise((resolve) => api.close(resolve));
    await worker.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('готовность очереди наблюдается после снятия блокеров и сохраняется при рестарте', async () => {
  const { Store } = await import('../store.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw984-ready-'));
  let store = new Store(path.join(root, 'queue.db'));
  const config = { projects: { fixture: {} } };
  const worker = Object.assign(Object.create(Worker.prototype), { store, config });
  try {
    const task = store.add('fixture', 'Dev-задача #984: fixture', Date.now() - 60000, 7);
    store.update(task.id, { updatedAt: 123 });
    const revisionAt = store.get(task.id).updatedAt;
    const row = {
      id: 984,
      project: 'fixture',
      queueGeneration: 7,
      workerMayTake: true,
      kind: 'docs',
      area: 'public-docs-review',
    };
    worker.refreshQueueOrder([row]);
    assert.equal(store.get(task.id).updatedAt, revisionAt);
    assert.throws(() => store.setQueueObservation(task.id, { updatedAt: 999 }), /Недопустимое/);
    worker.refreshQueueOrder([{ ...row, blockedReason: 'Зависимость' }]);
    assert.equal(store.get(task.id).readyAt, null);
    const observed = Date.now();
    worker.refreshQueueOrder([row]);
    const readyRevisionAt = store.get(task.id).updatedAt;
    const readyAt = store.get(task.id).readyAt;
    assert.equal(store.get(task.id).trackerKind, 'docs');
    assert.equal(store.get(task.id).trackerArea, 'public-docs-review');
    assert.ok(readyAt >= observed);
    assert.ok(readyAt > task.createdAt);
    worker.refreshQueueOrder([row]);
    assert.equal(store.get(task.id).readyAt, readyAt);
    assert.equal(store.get(task.id).updatedAt, readyRevisionAt);
    store.close();
    store = new Store(path.join(root, 'queue.db'));
    worker.store = store;
    worker.refreshQueueOrder([row]);
    assert.equal(store.get(task.id).readyAt, readyAt);
    for (const patch of [
      { waitNetwork: true },
      { notBefore: Date.now() + 60000 },
      { trackerQueueHold: true },
      { cancelRequested: true },
    ]) {
      store.update(task.id, patch);
      worker.refreshQueueOrder([row]);
      assert.equal(store.get(task.id).readyAt, null);
      store.update(task.id, { waitNetwork: false, notBefore: 0, trackerQueueHold: false, cancelRequested: false });
      worker.refreshQueueOrder([row]);
      assert.ok(Number.isSafeInteger(store.get(task.id).readyAt));
    }
    for (const changed of [
      { ...row, workerMayTake: false },
      { ...row, queueGeneration: 8 },
      { ...row, project: 'unknown' },
    ]) {
      worker.refreshQueueOrder([changed]);
      assert.equal(store.get(task.id).readyAt, null);
    }
  } finally {
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('сравнимая выборка исключает чужой класс, профиль и неизвестные версии', () => {
  const result = {
    project: 'fixture',
    model: 'model',
    harness: 'opencode',
    taskBucket: 'docs',
    taskClass: 'public-docs-review',
    configVersion: 'v1',
    executionProfile: 'bounded-docs-review-v1',
    queueMs: 10,
    queueTiming: 'observed-ready-v1',
  };
  const attempts = [
    result,
    { ...result, taskBucket: 'code' },
    { ...result, executionProfile: 'ordinary' },
    { ...result, configVersion: undefined },
    { ...result, taskClass: 'infra' },
  ];
  const metrics = collectExecutorMetrics({
    store: { attemptResultsByExecutor: () => attempts.map((result) => ({ result })), generationAggregates: () => [] },
    executor: 'main',
    ...result,
  });
  assert.equal(metrics.nTasks, 1);
  assert.equal(metrics.timings.queue.p50Ms, 10);
  assert.equal(metrics.stageOutcome.acceptance.unknown, 1);
  const legacy = collectExecutorMetrics({
    store: {
      attemptResultsByExecutor: () => [
        { result },
        { result: { ...result, queueTiming: undefined, queueMs: 9999 } },
        { result: { ...result, queueMs: -1 } },
        { result: { ...result, queueMs: Infinity } },
      ],
      generationAggregates: () => [],
    },
    executor: 'main',
  });
  assert.equal(legacy.nTasks, 4);
  assert.deepEqual(legacy.queueMs, [10]);
  assert.equal(legacy.timings.queue.n, 1);
});
