import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { installQuotaMonitor } from '../quota-monitor.mjs';
import { SpeedProbe } from '../speed-probe.mjs';
import { probeOrdinaryToolRoute } from '../ordinary-execution.mjs';
import { providerFetch as nv } from '../model.mjs';
import { providerFetch as free } from '../freellmapi.mjs';
import { providerFetch as ollama } from '../ollama.mjs';

test('Каталог, контроль, проверка инструментов и скорости, потеря тела после 429', async (t) => {
  const db = new DatabaseSync(':memory:');
  const old = process.env.NO_PROXY;
  process.env.NO_PROXY = '127.0.0.1';
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    req.resume();
    res.setHeader('x-ratelimit-remaining-tokens', '0');
    res.setHeader('x-routed-via', 'groq/openai/gpt-oss-20b');
    if (req.url === '/lost') {
      res.writeHead(429);
      res.flushHeaders();
      setTimeout(() => res.destroy(), 40);
      return;
    }
    res.end('{"usage":{"total_tokens":13},"text":"SECRET"}');
  });
  t.after(() => {
    server.close();
    installQuotaMonitor(null);
    db.close();
    if (old === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = old;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  await nv(url);
  installQuotaMonitor(db);
  await nv(url);
  for (const client of [nv, free, ollama])
    await client(url, { method: 'POST', body: '{"model":"test","prompt":"SECRET"}' });
  await probeOrdinaryToolRoute({ url, route: 'auto:ocworker-free', key: 'SECRET' });
  const probe = new SpeedProbe({
    config: { speedProbeMaxOutputTokens: 5 },
    providerId: 'nvidia',
    endpoint: url,
    fetcher: async () => new Response('', { status: 429 }),
    emitter: () => {},
  });
  await probe._runModel({ model: 'test', key: 'SECRET', runAt: Date.now(), runNumber: 1 });
  await assert.rejects(nv(url + '/lost'));
  const rows = db.prepare('select * from quota_http_calls order by rowid').all();
  assert.equal(hits, 7);
  assert.equal(rows.length, 7);
  assert.equal(rows[0].origin, 'metadata');
  assert.deepEqual(
    rows.slice(1, 5).map((r) => JSON.parse(r.metadata).tokens),
    [13, 13, 13, 13],
  );
  assert.equal(rows[5].status, 429);
  assert.equal(rows[5].origin, 'benchmark');
  assert.equal(rows[6].ended, null);
  assert.equal(rows[6].status, 429);
  assert.equal(JSON.parse(rows[6].metadata).counters.tokens.remaining, 0);
  assert.ok(!JSON.stringify(rows).includes('SECRET'));
});

test('Сеанс не перенаправляет ключ, не следует Location и не открывает произвольный путь', async (t) => {
  const { openQuotaSession } = await import('../quota-opencode.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'quota-session-'));
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    req.resume();
    res.writeHead(307, { Location: '/other', 'set-cookie': 'SECRET', 'retry-after': '3' }).end();
  });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const config = { freellmapiUrl: url };
  const env = {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { freellmapi: { options: { baseURL: url + '/v1' } } } }),
  };
  const options = { provider: 'freellmapi', dir, config };
  await assert.rejects(openQuotaSession({ ...options, config: { freellmapiUrl: url + '/other' } }, env), /не совпал/);
  const session = await openQuotaSession(options, env);
  try {
    const base = JSON.parse(session.env.OPENCODE_CONFIG_CONTENT).provider.freellmapi.options.baseURL;
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer SECRET' },
      body: '{"model":"test"}',
    };
    assert.equal((await fetch(base + '/wrong', init)).status, 403);
    const r = await fetch(base + '/chat/completions', init);
    assert.equal(r.status, 307);
    assert.equal(r.headers.get('location'), null);
    assert.equal(r.headers.get('set-cookie'), null);
    assert.equal(r.headers.get('retry-after'), '3');
    assert.equal(hits, 1);
  } finally {
    await session.close();
  }
  const db = new DatabaseSync(session.path, { readOnly: true });
  const rows = db.prepare('select * from quota_http_calls').all();
  db.close();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 307);
  assert.ok(!JSON.stringify(rows).includes('SECRET'));
});

test('Сводка не удваивает снимки и сохраняет старые неопределённые исходы', async (t) => {
  const { summarizeCalls } = await import('../quota-report.mjs');
  const { quotaJournal } = await import('../quota-journal.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 1;
  const journal = quotaJournal(db, () => now);
  const a = {
    provider: 'nvidia',
    account: 'unbound',
    pool: 'unbound',
    model: 'test',
    transport: 'opencode',
    origin: 'live',
  };
  journal.begin(a);
  now = 2;
  journal.finish(journal.begin(a), { status: 200, usage: { total_tokens: 0 } });
  journal.headers(journal.begin(a), { status: 429 });
  now = 3;
  journal.begin(a);
  const report = summarizeCalls([db, db], 2, 3);
  assert.equal(report.remainingTokens, null);
  assert.deepEqual(report.groups, [
    {
      provider: 'nvidia',
      origin: 'live',
      transport: 'opencode',
      attempts: 2,
      complete: 1,
      unresolved: 1,
      priorUnresolved: 1,
      throttled: 1,
      missingUsage: 1,
      reportedTokens: 0,
    },
  ]);
});

test('Плоская сводка считает HTTP отказы, сеть, отмену и открытый вызов без дерева', async (t) => {
  const { quotaJournal } = await import('../quota-journal.mjs');
  const { monitorCall } = await import('../quota-monitor.mjs');
  const { summarizeCalls } = await import('../quota-report.mjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const journal = quotaJournal(db, () => 5);
  const start = () => monitorCall('freellmapi', 'explicit-model', 'opencode', 'live', journal);
  const success = start();
  success.dispatch();
  success.headers({ status: 200, headers: { 'content-type': 'text/event-stream' } });
  success.chunk(
    Buffer.from(
      'data: {"choices":[{"index":0,"delta":{"content":"SECRET"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"total_tokens":0}}\n\ndata: [DONE]\n\n',
    ),
  );
  success.finish({ status: 200 });
  const limited = start();
  limited.headers({ status: 429 });
  limited.finish({ status: 429, body: '{"error":{"message":"SECRET"}}' });
  const timeout = start();
  timeout.headers({ status: 503 });
  timeout.failure({ code: 'ETIMEDOUT' });
  start().failure({ code: 'ECONNRESET' });
  const cancelled = start();
  cancelled.dispatch();
  cancelled.failure({ name: 'AbortError' });
  start();
  const error = start();
  error.headers({ status: 200 });
  error.finish({ status: 200, body: '{"error":{"message":"SECRET"}}' });
  const report = summarizeCalls([db, db], 1, 10);
  assert.equal(report.calls.length, 1);
  const c = report.calls[0];
  assert.equal(c.attempts, 7);
  assert.equal(c.confirmedDispatches, 5);
  assert.equal(c.refusals, 3);
  assert.equal(c.throttled, 1);
  assert.equal(c.transportFailures, 2);
  assert.equal(c.cancelled, 1);
  assert.equal(c.open, 1);
  assert.equal(c.reportedTokens, 0);
  assert.equal(c.unknownUsage, 6);
  assert.deepEqual(c.httpStatuses, { 200: 2, 429: 1, 503: 1 });
  assert.equal(c.durationMs.samples, 6);
  assert.equal(c.ttftMs.samples, 1);
  assert.equal(c.firstVisibleTextMs.samples, 1);
  assert.ok(!JSON.stringify(report).includes('SECRET'));
  assert.equal(report.remainingTokens, null);
});
