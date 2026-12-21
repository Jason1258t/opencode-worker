import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildDailyReport } from '../daily-report.mjs';
import { createDailyReportTransport, isolatedPublisherIdentity, publishOnce } from '../daily-report-service.mjs';
import { exportDailyInput, readDailyInput } from '../daily-report-input.mjs';

const origin = 'https://pack.example.test';
const credential = 'tfc_daily_123456abcdef_' + 'x'.repeat(43);
const request = {
  method: 'POST',
  path: '/dev/daily-reports',
  body: '{}',
  redirect: 'error',
  signal: AbortSignal.timeout(1000),
};
const now = Date.parse('2026-03-30T12:00Z');
const day = { date: '2026-03-29', timeZone: 'Europe/Berlin' };

test('fixed POST transport uses dedicated header, rejects redirects and never sends alternate shape', async () => {
  let calls = 0;
  const send = createDailyReportTransport({
    origin,
    credential,
    fetcher: async (url, init) => {
      ++calls;
      assert.equal(String(url), origin + request.path);
      assert.deepEqual(init.headers, {
        'x-tfc-daily-report-authorization': 'Bearer ' + credential,
        'content-type': 'application/json',
      });
      assert.equal(init.redirect, 'error');
      assert.equal(init.body, '{}');
      assert.equal(init.signal, request.signal);
      return new Response('{"report":{"id":"a2345678901234567890"},"existed":false}', { status: 201 });
    },
  });
  await assert.rejects(send({ ...request, path: '/dev/daily-reports?other' }));
  await assert.rejects(send({ ...request, method: 'GET' }));
  await assert.rejects(send({ ...request, body: 'x'.repeat(65 * 1024) }));
  for (const bad of [origin + '/', origin + '?x=1', origin.replace('https', 'http'), 'https://name@pack.example.test'])
    assert.throws(() => createDailyReportTransport({ origin: bad, credential }));
  assert.throws(() => createDailyReportTransport({ origin, credential: 'ordinary admin token' }));
  assert.equal((await send(request)).status, 201);
  assert.equal(calls, 1);
});

test('caps success body and propagates bounded retry signal to outbox', async () => {
  const oversize = createDailyReportTransport({
    origin,
    credential,
    fetcher: async () => new Response('x'.repeat(129 * 1024)),
  });
  assert.equal((await oversize(request)).body, null);
  const retry = createDailyReportTransport({
    origin,
    credential,
    fetcher: async () => new Response('private response body', { status: 429, headers: { 'retry-after': '90' } }),
  });
  assert.deepEqual(await retry(request), { status: 429, retryAfterMs: 90000 });
  assert.deepEqual(await publishOnce({}), { state: 'disabled' });
  await assert.rejects(publishOnce({ OCW_DAILY_PUBLISH: '1' }));
  assert.equal(isolatedPublisherIdentity({ OCW_DAILY_EXPORTER_UID: '441', OCW_DAILY_RUNNER_UID: '442' }, 443), 441);
  assert.throws(() => isolatedPublisherIdentity({ OCW_DAILY_EXPORTER_UID: '441', OCW_DAILY_RUNNER_UID: '441' }, 443));
  assert.throws(() => isolatedPublisherIdentity({ OCW_DAILY_EXPORTER_UID: '441', OCW_DAILY_RUNNER_UID: '442' }, 441));
});

test('SQLite projection preserves completion and release evidence without exporting text; DST and input failures', () => {
  const db = new DatabaseSync(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'ocw-daily-test-'));
  const file = join(dir, 'report.json');
  try {
    db.exec(`CREATE TABLE tasks(id text,dev_id integer,data text);
      CREATE TABLE attempt_results(task_id text,number integer,outcome text,reason text,result text);
      CREATE TABLE attempt_release(task_id text,number integer,receipt text);`);
    db.prepare('INSERT INTO tasks VALUES (?,?,?)').run(
      'uuid-hidden',
      13,
      JSON.stringify({
        text: 'SECRET-task',
        attempts: [
          { number: 1, finishedAt: Date.parse('2026-03-29T21:59Z'), outcome: 'completed' },
          { number: 2, finishedAt: Date.parse('2026-03-29T22:00Z'), outcome: 'completed' },
        ],
      }),
    );
    db.prepare('INSERT INTO attempt_results VALUES (?,?,?,?,?)').run(
      'uuid-hidden',
      1,
      'completed',
      'unsafe-reason',
      JSON.stringify({ warning: 'SECRET-result', accepted: false }),
    );
    db.prepare('INSERT INTO attempt_release VALUES (?,?,?)').run(
      'uuid-hidden',
      1,
      JSON.stringify({ ready: true, delivery: 'SECRET-receipt' }),
    );
    assert.equal(exportDailyInput(db, { file, timeZone: day.timeZone, now, version: '0.13.2' }), day.date);
    const bytes = readFileSync(file, 'utf8');
    assert.doesNotMatch(bytes, /SECRET|uuid-hidden|unsafe-reason/);
    assert.equal(statSync(file).mode & 0o777, 0o640);
    const report = buildDailyReport({ ...readDailyInput(file, day, process.getuid()), ...day, generatedAt: now });
    assert.equal(report.totals.attempts, 1);
    assert.equal(report.totals.acceptance.confirmed, 1);
    assert.equal(report.totals.outcomes.caveat, 1);
    assert.equal(report.entries[0].reason, 'unknown');
    assert.throws(() => readDailyInput(file, { ...day, date: '2026-03-28' }, process.getuid()));
    const symbolic = join(dir, 'symbolic');
    symlinkSync(file, symbolic);
    assert.throws(() => readDailyInput(symbolic, day, process.getuid()));
    assert.throws(() => readDailyInput(file, day, process.getuid() + 1));
    writeFileSync(file, JSON.stringify({ ...JSON.parse(bytes), url: origin }));
    assert.throws(() => readDailyInput(file, day, process.getuid()));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
