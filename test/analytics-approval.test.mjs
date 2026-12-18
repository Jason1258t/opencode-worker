import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../store.mjs';
import { AnalysisClient, APPROVED_ANALYTICS_PREFIX } from '../analytics.mjs';
import { Collector } from '../collector.mjs';

test('local-only default and exact approved bounded receiver never enqueue or drain historical data', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw-analytics-guard-'));
  const db = new Store(path.join(root, 'fixture.db'));
  const at = Date.now();
  const baseUrl = 'https://receiver.example.test';
  const approvedReceiver = baseUrl + '/v1/analytics/events';
  const calls = [];
  let respond = 503;
  const fixture = {
    baseUrl,
    approvedReceiver,
    serviceRoleKey: 'fixture-only',
    store: db,
    producerId: 'fixture',
    outboxMax: 2,
    retryBaseMs: 20,
    retryMaxMs: 20,
    fetcher: async (target, options) => {
      calls.push({ target, options });
      return new Response(respond === 503 ? 'do not emit provider body' : null, { status: respond });
    },
  };
  const emit = (client, id, fields = {}) =>
    new Collector({
      store: db,
      producerId: client.producerId,
      outbound: (event) => client.queueOptions(event),
    }).handleTelemetry({
      origin: 'live',
      at,
      physicalCallId: id,
      project: 'fixture',
      taskId: 'attempt-task',
      attemptId: 'attempt-task#1',
      session: 'fixture-session',
      executor: 'main',
      model: 'actual/model',
      outcome: 'completed',
      ...fields,
    });
  const rows = () => db.db.prepare('select * from outbox order by id').all();
  const localRows = () => db.db.prepare('select count(*) as n from generation_events').get().n;
  try {
    db.outboxWrite({ producerId: 'legacy', eventId: 'legacy-unaltered', payload: '{}' });
    db.outboxWrite({ producerId: 'fixture', eventId: 'g1:call:' + 'a'.repeat(64), payload: '{}' });
    const historical = rows();
    const localOnly = new AnalysisClient(fixture);
    assert.equal(localOnly.status().delivery, 'local-only');
    assert.equal(localOnly.status().localGeneration, true);
    assert.equal(emit(localOnly, 'before-approval'), 'stored');
    assert.equal((await localOnly.drainOutbox()).drained, 0);
    const wrong = new AnalysisClient({
      ...fixture,
      approvedReceiver: 'https://other.example.test/v1/analytics/events',
      sendEnabled: true,
    });
    assert.equal(wrong.status().delivery, 'blocked');
    assert.equal(emit(wrong, 'mismatched-receiver'), 'stored');
    const unsafe = new AnalysisClient({ ...fixture, baseUrl: 'http://receiver.example.test', sendEnabled: true });
    assert.equal(emit(unsafe, 'insecure-receiver'), 'stored');
    const noKey = new AnalysisClient({ ...fixture, serviceRoleKey: '', sendEnabled: true });
    assert.equal(emit(noKey, 'no-key'), 'stored');
    assert.equal(localRows(), 4);
    assert.deepEqual(rows(), historical);
    assert.equal(calls.length, 0);

    const approved = new AnalysisClient({ ...fixture, sendEnabled: true });
    assert.equal(approved.status().delivery, 'approved');
    assert.equal(emit(approved, 'before-approval'), 'duplicate'); // no re-enqueue on replay
    assert.equal(emit(approved, 'probe', { origin: 'probe' }), 'stored');
    assert.equal(emit(approved, 'benchmark', { origin: 'benchmark' }), 'stored');
    assert.equal(emit(approved, 'start', { eventType: 'start' }), 'stored');
    assert.deepEqual(rows(), historical);
    assert.equal(emit(approved, '1'), 'stored');
    assert.equal(emit(approved, '2', { executor: 'freellmapi' }), 'stored');
    assert.equal(emit(approved, '3-over-limit'), 'stored');
    assert.equal(approved.status().pending, 2);
    assert.equal(localRows(), 10); // cap does not drop the local data
    assert.equal(db.outboxScopedCount(APPROVED_ANALYTICS_PREFIX), 2);

    const otherUrl = 'https://alt.example.test';
    const moved = new AnalysisClient({
      ...fixture,
      baseUrl: otherUrl,
      approvedReceiver: otherUrl + '/v1/analytics/events',
      sendEnabled: true,
    });
    assert.equal((await moved.drainOutbox()).drained, 0);
    assert.equal(calls.length, 0); // previous receiver's envelope does not travel

    assert.equal((await approved.drainOutbox({ limit: 1 })).drained, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].target, approvedReceiver);
    assert.equal(calls[0].options.redirect, 'error');
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.origin, 'live');
    assert.equal(body.event_type, 'end');
    assert.match(body.event_id, /^g1:call:/);
    assert.equal(rows().find((row) => row.attempts === 1).last_error, 'HTTP 503');
    respond = 204;
    const afterRetry = Date.now() + 500;
    assert.equal((await approved.drainOutbox({ limit: 2, now: afterRetry })).sent, 2);
    assert.equal(db.outboxScopedCount(APPROVED_ANALYTICS_PREFIX), 2); // total cap includes terminals
    assert.deepEqual(rows().slice(0, 2), historical);

    assert.equal(emit(approved, 'new-pending-after-terminal'), 'stored');
    assert.equal(approved.status().pending, 1);
    assert.equal(db.outboxScopedCount(APPROVED_ANALYTICS_PREFIX), 2);
    const fiveDays = 5 * 24 * 60 * 60 * 1000;
    assert.equal((await localOnly.drainOutbox({ now: Date.now() + fiveDays })).drained, 0);
    assert.deepEqual(rows(), historical); // expiry with no configured outbound never touches old generation
    assert.equal(localRows(), 11);
  } finally {
    db.close();
    await fs.rm(root, { force: true, recursive: true });
  }
});
