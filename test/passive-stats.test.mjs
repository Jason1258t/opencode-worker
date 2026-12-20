import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../store.mjs';
import { passiveStats } from '../passive-stats.mjs';

test('event-time окна, late replay, отсутствие answer и p95 при n<20, отдельные версии', () => {
  const store = new Store(':memory:');
  const asOf = 1800000000000,
    day = 86400000;
  const add = (id, at, version = '2.1.4') =>
    store.recordGenerationEvent({
      producerId: 'fixture',
      eventId: 'g1:sdk-step:' + id,
      occurredAt: at,
      receivedAt: asOf,
      sessionId: 'session',
      logicalRequestId: id,
      physicalCallId: id,
      model: 'nvidia/fixture',
      project: 'fixture',
      executor: 'main',
      origin: 'live',
      outcome: 'completed',
      attemptId: 'one',
      observationVersion: version,
      ttftMs: 10,
      streamDurationMs: 40,
    });
  try {
    add('old', asOf - 2 * day);
    add('current', asOf - 1);
    add('future', asOf);
    let summary = passiveStats(store.db, { asOf });
    assert.equal(summary.rows.find((r) => r.days === 1).samples, 1);
    assert.equal(summary.rows.find((r) => r.days === 7).samples, 2);
    const row = summary.rows[0];
    assert.equal(row.firstAnswerN, 0);
    assert.equal(row.firstAnswerP50Ms, null);
    assert.equal(row.ttftP95Ms, null);
    assert.equal(row.ttftStatus, 'insufficient');
    assert.equal(row.transportRetries, null);
    assert.ok(Object.keys(row).length <= 40, 'группа переживает лимит snapshot');
    assert.equal(row.independentAttempts, 1);
    add('late', asOf - day + 1);
    add('late', asOf - day + 1);
    summary = passiveStats(store.db, { asOf });
    assert.equal(summary.rows.find((r) => r.days === 1).samples, 2);
    assert.deepEqual(summary, passiveStats(store.db, { asOf }));
    add('version', asOf - 1, '2.3.0');
    assert.equal(passiveStats(store.db, { asOf }).rows.filter((r) => r.days === 1).length, 2);
  } finally {
    store.db.close();
  }
});

test('адресное чтение passive API требует авторизацию и сохраняет старый /stats', async () => {
  const { createApi } = await import('../api.mjs');
  const { once } = await import('node:events');
  const store = new Store(':memory:');
  const api = createApi({ config: { token: 'fixture-only' }, store, attachScheduler() {} }).listen(0, '127.0.0.1');
  await once(api, 'listening');
  const url = `http://127.0.0.1:${api.address().port}`;
  try {
    assert.equal((await fetch(url + '/stats/passive')).status, 401);
    const headers = { Authorization: 'Bearer fixture-only' };
    assert.equal(
      (await fetch(url + '/stats/passive', { headers: { ...headers, Origin: 'https://fixture.invalid' } })).status,
      403,
    );
    const response = await fetch(url + '/stats/passive', { headers });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).rows, []);
    assert.deepEqual(await (await fetch(url + '/stats', { headers })).json(), []);
  } finally {
    await new Promise((resolve) => api.close(resolve));
    store.db.close();
  }
});
