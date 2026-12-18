import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Store } from '../store.mjs';
import { Worker } from '../worker.mjs';
import { createApi } from '../api.mjs';
import { SpeedProbe } from '../speed-probe.mjs';

test('async catalogue is awaited, new opt-in fails closed, and manual budget is reserved per call', async () => {
  let reads = 0;
  let catalogues = 0;
  const calls = [];
  let allowed = true;
  const config = {
    speedProbeEnabled: true,
    speedProbeIntervalMs: 200,
    speedProbeTtlMs: 1000,
    speedProbeMaxTokens: 10,
    speedProbeMaxDailyTokens: 15,
    speedProbeMaxOutputTokens: 5,
  };
  const probe = new SpeedProbe({
    config,
    providerAdapter: () => ({
      catalog: async () => {
        catalogues++;
        await Promise.resolve();
        return ['host/alpha', 'host/alpha', 'host/beta', 'host/gamma', 'host/delta'];
      },
    }),
    canMeasure: () => allowed,
    keyReader: async () => {
      reads++;
      return 'fake';
    },
  });
  probe._runModel = async ({ model, runAt, runNumber }) => {
    calls.push(model);
    return { model, runAt, runNumber, outcome: 'failed', tokens: null };
  };

  assert.equal((await probe.run({ force: true })).reason, 'manual-opt-in-required');
  assert.equal(catalogues, 0);
  assert.equal(reads, 0);
  config.speedProbeManualOptIn = true;
  assert.equal((await probe.run()).reason, 'manual-opt-in-required');
  allowed = false;
  assert.equal((await probe.run({ force: true })).reason, 'worker-busy');
  allowed = true;
  const first = probe.run({ force: true });
  assert.equal((await probe.run({ force: true })).reason, 'worker-busy');
  assert.equal((await first).results.length, 2);
  assert.deepEqual(calls, ['host/alpha', 'host/beta']);
  assert.equal(probe.status().dailyUsed, 10);
  assert.equal((await probe.run({ force: true })).results.length, 1);
  assert.equal(probe.status().dailyUsed, 15);
  assert.match((await probe.run({ force: true })).reason, /израсходован/);
  assert.equal(reads, 2);
  probe._dailyResetAt = Date.now() - 1;
  assert.equal((await probe.run({ force: true })).results.length, 2);
  assert.equal(probe.status().dailyUsed, 10);
  assert.equal(probe.status().schedule, 'unconfigured');
});

test('SSE timing ignores role, keepalive and terminal frames; reasoning starts TTFT before visible content', async () => {
  const events = [];
  let captured;
  const encoder = new TextEncoder();
  const frames = [
    ': ping\n',
    'data: {"choices":[{"delta":{"role":"assistant"}}]}\n',
    'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n',
    'data: {"choices":[{"delta":{"content":"visible"}}]}\n',
    'data: [DONE]\n',
  ];
  const offsets = [0, 5, 10, 25, 45, 80, 90];
  const probe = new SpeedProbe({
    config: { speedProbeMaxOutputTokens: 10 },
    monotonicNow: () => offsets.shift(),
    emitter: (event) => events.push(event),
    fetcher: async (_url, init) => {
      captured = JSON.parse(init.body);
      let i = 0;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => (i < frames.length ? { value: encoder.encode(frames[i++]) } : { done: true }),
          }),
        },
      };
    },
  });
  const result = await probe._runModel({ model: 'synthetic/chat', key: 'local-fake', runAt: 123, runNumber: 1 });
  assert.equal(captured.max_tokens, 10);
  assert.equal(result.ttftMs, 25);
  assert.equal(result.firstAnswerMs, 45);
  assert.equal(result.durationMs, 90);
  assert.equal(result.decodeTps, 200);
  assert.ok(Math.abs(result.endToEndTps - 44.444) < 0.01);
  assert.equal(result.usageSemantics, 'estimated');
  assert.equal(events[0].origin, 'probe');
  assert.equal(events[0].firstAnswerMs, 45);

  offsets.push(0, 5, 10, 80);
  frames.splice(2, 2);
  const empty = await probe._runModel({ model: 'synthetic/empty', key: 'local-fake', runAt: 124, runNumber: 2 });
  assert.equal(empty.outcome, 'failed');
  assert.equal(empty.errorClass, 'empty-stream');
  assert.equal(empty.ttftMs, null);
  assert.equal(empty.firstAnswerMs, null);
  assert.equal(empty.decodeTps, null);
  assert.equal(empty.endToEndTps, null);
});

test('actual authenticated worker HTTP probes route to exact slots with separate keys and budgets', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw989-speed-'));
  const config = {
    host: '127.0.0.1',
    token: 'fixture-only',
    stateDir: root,
    projects: {},
    model: 'nvidia/owner/main-model',
    freellmapiUrl: 'http://127.0.0.1:20191',
    freellmapiEnabled: true,
    speedProbeEnabled: true,
    speedProbeTtlMs: 86400000,
    speedProbeMaxTokens: 25,
    speedProbeMaxOutputTokens: 5,
    speedProbeMaxDailyTokens: 25,
  };
  const worker = new Worker(config, {});
  worker.environment = () => ({ NVIDIA_API_KEY: 'test-main-key', FREELLMAPI_API_KEY: 'test-free-key-long-fixture' });
  worker.freellm.model = 'freellmapi/owner/free-model';
  const projected = [];
  for (const probe of [worker.speedProbe, worker.freellmSpeedProbe]) {
    probe.fetcher = async (endpoint, init) => {
      projected.push({
        endpoint,
        key: init.headers.Authorization,
        body: JSON.parse(init.body),
        redirect: init.redirect,
      });
      return new Response(
        'data: {"model":"actual/upstream-v1","choices":[{"delta":{"content":"fixture"}}]}\n\ndata: [DONE]\n\n',
      );
    };
  }
  worker.store.recordGenerationEvent({
    producerId: 'legacy-fixture',
    eventId: 'legacy-unaltered',
    sessionId: 'legacy-session',
    model: 'legacy-model',
    logicalRequestId: 'legacy-request',
    physicalCallId: 'legacy-physical',
    origin: 'live',
  });
  const old = worker.store.db.prepare('select * from generation_events order by id').all();
  const api = createApi(worker).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const route = async (name, headers = { Authorization: 'Bearer fixture-only' }, method = 'POST') => {
    const response = await fetch('http://127.0.0.1:' + api.address().port + name, { headers, method });
    return { status: response.status, json: await response.json() };
  };
  try {
    assert.equal((await route('/model/probe/freellmapi', {})).status, 401);
    assert.equal((await route('/model/probe/freellmapi')).json.reason, 'manual-opt-in-required');
    worker.config.speedProbeManualOptIn = true;
    worker.config.speedProbeFreeLLMOptIn = true;
    assert.equal((await route('/model/probe/main')).json.reason, 'worker-busy');
    assert.equal(projected.length, 0);
    worker.store.pause(true);
    const main = (await route('/model/probe')).json.results[0];
    const free = (await route('/model/probe/freellmapi')).json.results[0];
    assert.equal(main.model, 'owner/main-model');
    assert.equal(main.executorId, 'main');
    assert.equal(free.model, 'owner/free-model');
    assert.equal(free.provider, 'freellmapi');
    assert.equal(free.upstreamGateway, null);
    assert.deepEqual(
      projected.map((entry) => [entry.endpoint, entry.key, entry.body.model, entry.redirect]),
      [
        ['https://integrate.api.nvidia.com/v1/chat/completions', 'Bearer test-main-key', 'owner/main-model', 'error'],
        [
          'http://127.0.0.1:20191/v1/chat/completions',
          'Bearer test-free-key-long-fixture',
          'owner/free-model',
          'error',
        ],
      ],
    );
    const result = await route('/status', undefined, 'GET');
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.speedProbe.byExecutor.main.dailyUsed, 5);
    assert.equal(result.json.speedProbe.byExecutor.freellmapi.dailyUsed, 5);
    assert.equal(result.json.speedProbe.latestByExecutor.freellmapi.actualModel, 'actual/upstream-v1');
    assert.equal((await route('/model/probe/freellmapi', {}, 'GET')).status, 401);
    assert.equal((await route('/model/probe/freellmapi?limit=101', undefined, 'GET')).status, 400);
    assert.equal((await route('/model/probe/freellmapi?limit=1&limit=2', undefined, 'GET')).status, 400);
    const history = (await route('/model/probe/freellmapi?limit=1', undefined, 'GET')).json;
    assert.equal(history.samples.length, 1);
    const [durable] = history.samples;
    assert.equal(durable.physicalCallId, free.physicalCallId);
    assert.equal(durable.requestedModel, 'owner/free-model');
    assert.equal(durable.actualModel, 'actual/upstream-v1');
    assert.equal(durable.upstreamGateway, null);
    assert.equal(durable.executorId, 'freellmapi');
    assert.equal(durable.usageSemantics, 'estimated');
    assert.doesNotMatch(JSON.stringify(history), /fixture|127\.0\.0\.1|Bearer/);
    const reopened = new Store(path.join(root, 'queue.db'));
    try {
      assert.deepEqual(reopened.probeSamples('freellmapi', 10), [durable]);
      assert.equal(reopened.probeSamples('main', 10).length, 1);
      assert.equal(reopened.recordProbeSample(free), false); // deterministic replay of same physical call
    } finally {
      reopened.close();
    }
    assert.deepEqual(worker.store.db.prepare('select * from generation_events order by id').all(), old);
    assert.equal(worker.store.db.prepare('select count(*) as n from outbox').get().n, 0);

    let notifyStarted;
    const started = new Promise((resolve) => (notifyStarted = resolve));
    worker.freellmSpeedProbe.fetcher = async (_url, init) => {
      notifyStarted();
      return new Promise((resolve, reject) => {
        if (init.signal.aborted) reject(init.signal.reason);
        else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    };
    const pending = route('/model/probe/freellmapi');
    await started;
    assert.equal((await route('/model/probe/main')).json.reason, 'probe-busy');
    assert.equal((await route('/resume')).status, 200);
    assert.equal((await pending).json.results[0].outcome, 'failed');
    const active = worker.store.add('fixture', 'Dev-задача #1');
    worker.store.update(active.id, { status: 'running' });
    assert.equal((await route('/model/probe/freellmapi')).json.skipped, true);
    assert.equal(projected.length, 2);
  } finally {
    await new Promise((resolve) => api.close(resolve));
    await worker.shutdown();
    await fs.rm(root, { force: true, recursive: true });
  }
});
