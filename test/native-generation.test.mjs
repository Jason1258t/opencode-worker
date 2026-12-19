import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { OpenCodeTree } from '../opencode-tree.mjs';
import { NativeGeneration } from '../native-generation.mjs';
import { Worker } from '../worker.mjs';
import { createApi } from '../api.mjs';
import { Store } from '../store.mjs';
import { collectExecutorMetrics } from '../executor-assessment.mjs';

const base = 1797601000000;
const event = (kind, offset, data = {}, message = 'msg1', sid = 'ses-root') => ({
  id: `evt:${sid}:${message}:${kind}:${offset}`,
  type: 'session.' + kind,
  created: base + offset,
  data: { sessionID: sid, assistantMessageID: message, ...data },
});
const start = (offset = 0, message = 'msg1', sid = 'ses-root') =>
  event(
    'step.started',
    offset,
    {
      started: base + offset,
      model: { providerID: 'nvidia', id: 'actual/model' },
      agent: 'build',
    },
    message,
    sid,
  );
const tokens = { input: 20, output: 10, reasoning: 3 };

test('живой поток, SDK → файл → reconcile → SQLite → HTTP; replay не удваивает образцы и не даёт приёмку', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw989-native-'));
  const worker = new Worker(
    { stateDir: dir, token: 'fixture', projects: {}, agentName: 'fixture', pollMs: 25 },
    {
      inspect: async () => ({ ActiveState: 'active', SubState: 'running', MainPID: 1 }),
      mode: async () => {},
    },
  );
  const api = createApi(worker).listen(0, '127.0.0.1');
  await once(api, 'listening');
  try {
    const task = worker.store.add('fixture', 'Dev-задача #989');
    const attempt = { dir, number: 1, provider: 'nvidia', executorId: 'main', startedAt: base, unit: 'fixture' };
    worker.store.update(task.id, { status: 'running', attempts: [attempt] });
    let rows = [];
    const tree = new OpenCodeTree({
      sessionId: 'ses-root',
      redact: (v) => String(v),
      emit: () => {},
      request: async () => ({ data: [] }),
      readLog: async (_id, _cursor, _signal, accept) => {
        accept(start());
        accept(event('text.ended', 80, { text: 'PRIVATE RESPONSE' }));
        accept(event('step.streamed', 100));
        accept(event('step.ended', 5000, { tokens }));
      },
      observationVersion: '2.1.4',
      onGeneration: (value) => {
        rows = value;
      },
    });
    tree.accept(start());
    tree.accept(event('reasoning.delta', 10, { delta: '' }));
    tree.accept(event('reasoning.delta', 20, { delta: 'PRIVATE REASONING' }));
    tree.accept(event('text.delta', 40, { delta: 'PRIVATE RESPONSE' }));
    tree.accept(event('step.streamed', 100));
    tree.accept(event('tool.failed', 4000, { id: 'tool', error: { message: 'tool error' } }));
    tree.accept(event('step.ended', 5000, { tokens }));
    await tree.replay(true);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ttftMs, 20);
    assert.equal(rows[0].firstAnswerLatencyMs, 40);
    assert.equal(rows[0].decodeDurationMs, 80);
    assert.equal(rows[0].streamDurationMs, 100);
    assert.equal(rows[0].durationMs, 100, 'время инструмента не входит в длительность стрима');
    assert.equal(rows[0].outcome, 'completed', 'ошибка инструмента не является отказом модели');
    assert.ok(!JSON.stringify(rows).includes('PRIVATE'));
    await fs.writeFile(path.join(dir, 'generation.json'), JSON.stringify(rows));
    await worker.reconcile(worker.store.get(task.id));
    await worker.reconcile(worker.store.get(task.id));
    const saved = worker.store.db.prepare('select * from generation_events').all();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].first_answer_latency_ms, 40);
    assert.equal(saved[0].decode_duration_ms, 80);
    assert.equal(saved[0].observation_version, '2.1.4');
    assert.equal(JSON.parse(saved[0].timing_json).streamEndAt, base + 100);
    assert.equal(worker.store.outboxPending().length, 0);
    const response = await fetch(`http://127.0.0.1:${api.address().port}/stats`, {
      headers: { Authorization: 'Bearer fixture' },
    });
    assert.equal(response.status, 200);
    const [stats] = await response.json();
    assert.equal(stats.sampleKind, 'sdk-step');
    assert.equal(stats.origin, 'live');
    assert.equal(stats.transportRetriesKnown, false);
    assert.equal(stats.timingState, 'stale');
    assert.deepEqual(stats.timing.ttft, { n: 1, p50Ms: 20, p95Ms: 20 });
    assert.equal(stats.timing.firstAnswer.p50Ms, 40);
    assert.equal(collectExecutorMetrics({ store: worker.store, executor: 'main', project: 'fixture' }).nSteps, 0);
    tree.close();
  } finally {
    await new Promise((resolve) => api.close(resolve));
    await worker.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('durable replay не выдумывает первый токен; tool-only, частичный timeout, 429 и новый шаг, потомок и отмена', () => {
  const observer = new NativeGeneration({ version: '2.1.4' });
  const accept = (e, options = {}) => observer.accept(e, options);
  accept(start(), { replay: true });
  accept(event('text.ended', 80, { text: 'полный ответ' }), { replay: true });
  accept(event('step.streamed', 100), { replay: true });
  accept(event('step.ended', 5000, { tokens }), { replay: true });
  const [replay] = observer.rows();
  assert.equal(replay.ttftMs, null);
  assert.equal(replay.firstAnswerLatencyMs, null);
  assert.equal(replay.decodeDurationMs, null);
  assert.equal(replay.streamDurationMs, 100);
  accept(start(10000, 'tool'));
  accept(event('tool.input.delta', 10020, { delta: '{"x":1}' }, 'tool'));
  accept(event('step.streamed', 10100, {}, 'tool'));
  accept(event('step.ended', 15000, {}, 'tool'));
  const tool = observer.rows().find((r) => r.requestAt === base + 10000);
  assert.equal(tool.ttftMs, 20);
  assert.equal(tool.firstAnswerLatencyMs, null);
  assert.equal(tool.tokens, null);
  accept(start(20000, 'partial'));
  accept(event('text.delta', 20030, { delta: 'начало' }, 'partial'));
  accept(event('step.failed', 20500, { error: { name: 'TimeoutError' } }, 'partial'));
  const partial = observer.rows().find((r) => r.requestAt === base + 20000);
  assert.equal(partial.errorClass, 'timeout');
  assert.equal(partial.firstAnswerLatencyMs, 30);
  assert.equal(partial.streamDurationMs, null);
  assert.equal(partial.decodeDurationMs, null);
  accept(start(30000, 'rejected'));
  accept(event('step.failed', 30010, { error: { statusCode: 429 } }, 'rejected'));
  accept(start(40000, 'after-429'));
  accept(event('step.streamed', 40100, {}, 'after-429'));
  accept(event('step.ended', 40110, {}, 'after-429'));
  assert.equal(observer.rows().filter((r) => r.errorClass === 'rate-limit').length, 1);
  assert.notEqual(
    observer.rows().at(-1).id,
    observer.rows().at(-2).id,
    'первый отказ сохранён отдельно; транспортный retry не доказан',
  );
  accept(start(50000, 'child', 'ses-child'), { parentSessionId: 'ses-root' });
  accept(event('step.ended', 51000, {}, 'child', 'ses-child'), { parentSessionId: 'ses-root' });
  assert.equal(observer.rows().at(-1).parentSessionId, 'ses-root');
  accept(start(60000, 'cancel'));
  accept(event('execution.interrupted', 60100, {}, 'cancel'));
  assert.equal(observer.rows().at(-1).outcome, 'cancelled');
  assert.equal(observer.rows().at(-1).streamDurationMs, null);
});

test('аддитивная миграция старой SQLite сохраняет записи; неизвестное usage и время остаются null', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw989-migration-'));
  const file = path.join(dir, 'worker.db');
  let store;
  try {
    store = new Store(file);
    store.recordGenerationEvent({
      producerId: 'fixture',
      eventId: 'old',
      sessionId: 's',
      logicalRequestId: 'l',
      physicalCallId: 'p',
      model: 'm',
      outcome: 'unknown',
    });
    for (const column of [
      'first_answer_latency_ms',
      'stream_duration_ms',
      'decode_duration_ms',
      'observation_source',
      'observation_version',
      'timing_json',
    ])
      store.db.exec('ALTER TABLE generation_events DROP COLUMN ' + column);
    store.db.close();
    store = new Store(file);
    assert.equal(
      store.db.prepare('select first_answer_latency_ms from generation_events').get().first_answer_latency_ms,
      null,
    );
    store.recordGenerationEvent({
      producerId: 'fixture',
      eventId: 'g1:sdk-step:test',
      sessionId: 's',
      logicalRequestId: 'l2',
      physicalCallId: 'p2',
      model: 'm',
      outcome: 'unknown',
    });
    const row = store.generationAggregates().find((r) => r.sampleKind === 'sdk-step');
    assert.equal(row.tokens, null);
    assert.equal(row.durationMs, null);
    assert.equal(row.timingState, 'unknown');
    assert.deepEqual(row.timing.firstAnswer, { n: 0, p50Ms: null, p95Ms: null });
  } finally {
    store?.db.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
