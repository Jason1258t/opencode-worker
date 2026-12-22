import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { quotaJournal, quotaMetadata, observeExchange } from '../quota-journal.mjs';
import { providerFetch as nv } from '../model.mjs';
import { providerFetch as free } from '../freellmapi.mjs';
const a = { provider: 'nvidia', account: 'a', pool: 'shared', model: 'model-a', transport: 'direct', origin: 'live' };
test('Пропуски, нули, конфликтующие дубликаты заголовков и запрет записи посторонних полей', () => {
  const data = quotaMetadata(
    new Headers({
      'X-RateLimit-Remaining-Tokens': '0',
      'x-ratelimit-limit-tokens': '200',
      'x-ratelimit-remaining-requests': '8, 3',
      'x-ratelimit-reset-tokens': '1m2s',
      'retry-after': '30',
      authorization: 'SECRET',
      'x-ratelimit-limit-requests': '-1',
    }),
    { total_tokens: 0, prompt_tokens: 22 },
  );
  assert.deepEqual(data, {
    counters: { tokens: { limit: 200, remaining: 0, resetHint: '1m2s' } },
    retryAfterSeconds: 30,
    tokens: 0,
  });
  assert.deepEqual(quotaMetadata({}, {}), { counters: {}, retryAfterSeconds: null, tokens: null });
});
test('Рестарт, потерянный ответ, повтор и запоздалая квитанция', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ocw-usage-'));
  const path = join(dir, 'db');
  let db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  const id = randomUUID();
  let j = quotaJournal(db, () => 100);
  await assert.rejects(
    observeExchange(
      j,
      a,
      () => {
        throw Error('timeout');
      },
      id,
    ),
    /timeout/,
  );
  db.close();
  db = new DatabaseSync(path);
  j = quotaJournal(db, () => 101);
  assert.equal(j.report(a, 100, 101).unresolved, 1);
  let sent = 0;
  await assert.rejects(observeExchange(j, a, () => sent++, id));
  assert.equal(sent, 0);
  const result = {
    status: 200,
    usage: { total_tokens: 11, completion_tokens: 6, completion_tokens_details: { reasoning_tokens: 3 } },
  };
  assert.equal(j.finish(id, result), true);
  assert.equal(j.finish(id, result), false);
  assert.throws(() => j.finish(id, { ...result, status: 429 }));
  await observeExchange(j, { ...a, model: 'other', origin: 'probe' }, async () => ({ status: 429, body: '{}' }));
  assert.deepEqual(j.report(a, 100, 102), {
    attempts: 2,
    metadataRequests: 0,
    responses: 2,
    unresolved: 0,
    throttled: 1,
    missingUsage: 1,
    reportedTokens: 11,
    remainingTokens: null,
    trust: 'unknown',
  });
  for (const key of ['account', 'pool', 'transport', 'provider'])
    assert.equal(j.report({ ...a, [key]: 'other' }, 100, 102).attempts, 0);
  assert.equal(j.report(a, 100, 101).attempts, 1);
});
test('Оба штатных клиента на loopback: JSON, SSE, без утечки ответа и ключа', async (t) => {
  const db = new DatabaseSync(':memory:');
  const j = quotaJournal(db, () => 100);
  const previous = process.env.NO_PROXY;
  process.env.NO_PROXY = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = previous;
  });
  const server = createServer((req, res) => {
    res.setHeader('x-ratelimit-remaining-requests', '4');
    res.setHeader('x-test', 'SECRET');
    res.end(req.url === '/json' ? '{"usage":{"total_tokens":19},"text":"SECRET"}' : 'data: SECRET');
  });
  t.after(() => {
    server.close();
    db.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const [client, provider, path] of [
    [nv, 'nvidia', '/json'],
    [free, 'freellmapi', '/stream'],
  ]) {
    const binding = { ...a, provider };
    const r = await observeExchange(j, binding, () => client(base + path, { method: 'POST', body: 'SECRET' }));
    assert.equal(r.status, 200);
    assert.ok(r.body.includes('SECRET'));
    assert.equal(j.report(binding, 100, 101).reportedTokens, client === nv ? 19 : null);
  }
  const rows = db.prepare('select * from quota_http_calls').all();
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(JSON.parse(row.metadata).counters.requests.remaining, 4);
  assert.ok(!JSON.stringify(rows).includes('SECRET'));
});

test('SSE: только однозначный итог с [DONE], без накопления частей и без записи содержимого', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const journal = quotaJournal(db, () => 123);
  const part = 'data: {"choices":[{"delta":{"content":"SECRET"}}],"usage":null}\n\n';
  const total = 'data: {"choices":[],"usage":{"total_tokens":32}}\n\n';
  const done = 'data: [DONE]\n\n';
  for (const [body, want] of [
    [part + total + done, 32],
    [(part + total + done).replaceAll('\n', '\r\n'), 32],
    [part + total, null],
    [part + done, null],
    [part + total + total + done, null],
    [part + total + done + part, null],
    [part + total + part + done, null],
    [part + total + done.trimEnd(), null],
    [part + 'data: {"error":{}}\n\n' + total + done, null],
  ]) {
    const id = randomUUID();
    const r = await observeExchange(journal, a, async () => ({ status: 200, body }), id);
    assert.equal(r.body, body);
    const { metadata } = db.prepare('SELECT metadata FROM quota_http_calls WHERE id=?').get(id);
    assert.equal(JSON.parse(metadata).tokens, want);
    assert.ok(!metadata.includes('SECRET'));
  }
  assert.equal(journal.report(a, 123, 124).reportedTokens, 64);
  assert.equal(journal.report(a, 123, 124).missingUsage, 7);
});
