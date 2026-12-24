import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { boundedCallBudget } from '../bounded-call-budget.mjs';
import { boundedUnitExecutionConfig, boundedOpenCodeEnvironment } from '../bounded-model-profile.mjs';
import { openQuotaSession } from '../quota-opencode.mjs';

const body = (model, changes = {}) =>
  Buffer.from(JSON.stringify({ model, max_tokens: 10000, messages: [], ...changes }));
test('полная доля каждого физического retry удерживается после restart; deadline не продлевается', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bounded-call-budget-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'calls.db');
  let db = new DatabaseSync(file);
  let now = 1000;
  let budget = boundedCallBudget(db, 'synthetic/docs', () => now);
  for (let i = 0; i < 12; i++) assert.equal(JSON.parse(budget.admit(body('synthetic/docs'))).max_tokens, 1250);
  assert.throws(() => budget.admit(body('synthetic/docs')), { boundedRejection: true, statusCode: 429 });
  const row = db.prepare('SELECT * FROM bounded_call_budget').get();
  assert.equal(row.calls, 12);
  assert.equal(row.output_reserved, 15000);
  assert.equal(row.local_refusals, 1);
  db.close();
  now += 1000;
  db = new DatabaseSync(file);
  t.after(() => db.close());
  budget = boundedCallBudget(db, 'synthetic/docs', () => now);
  assert.equal(budget.deadline, 141000);
  assert.throws(() => budget.admit(body('synthetic/docs')), { statusCode: 429 });
  assert.throws(() => boundedCallBudget(db, 'other', () => now));
  now = 141000;
  assert.throws(() => budget.admit(body('synthetic/docs')), { statusCode: 504 });
});
test('модель, bytes/UTF8 и output cap проверяются до расхода локальных долей', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const budget = boundedCallBudget(db, 'synthetic/docs');
    for (const input of [
      body('other'),
      Buffer.from([0xff]),
      Buffer.alloc(131073),
      body('synthetic/docs', { max_tokens: '100' }),
      body('synthetic/docs', { max_tokens: 0 }),
      body('synthetic/docs', { n: 2 }),
      body('synthetic/docs', { n: 1000000 }),
      body('synthetic/docs', { best_of: 2 }),
    ])
      assert.throws(() => budget.admit(input), { boundedRejection: true });
    assert.equal(db.prepare('SELECT calls FROM bounded_call_budget').get().calls, 0);
    const limited = JSON.parse(budget.admit(body('synthetic/docs', { max_tokens: 9000, max_completion_tokens: 7 })));
    assert.equal(limited.max_tokens, undefined);
    assert.equal(limited.max_completion_tokens, 7);
  } finally {
    db.close();
  }
});
for (const executorId of ['main', 'freellmapi'])
  test(`${executorId}: 13-й запрос не проходит existing physical bridge`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bounded-bridge-'));
    let hits = 0;
    const provider = executorId === 'main' ? 'nvidia' : 'freellmapi';
    const id = executorId === 'main' ? 'synthetic/docs' : 'auto:ocw-groq';
    const upstream = createServer(async (req, res) => {
      const value = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      hits++;
      assert.equal(value.model, id);
      assert.equal(value.max_tokens, 1250);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { total_tokens: 5 },
        }),
      );
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const config = boundedUnitExecutionConfig(
      { executorId, profileId: 'bounded-docs-review-v1', model: provider + '/' + id, transport: 'opencode' },
      'http://127.0.0.1:' + upstream.address().port,
    );
    const env = boundedOpenCodeEnvironment({ home: dir, config, key: 'synthetic-only-1234567' });
    const session = await openQuotaSession({ provider, dir, config }, env);
    let closed = false;
    t.after(async () => {
      if (!closed) await session.close();
      await new Promise((resolve) => upstream.close(resolve));
      await fs.rm(dir, { recursive: true, force: true });
    });
    const inline = JSON.parse(session.env.OPENCODE_CONFIG_CONTENT);
    const url = inline.provider[provider].options.baseURL + '/chat/completions';
    for (let i = 0; i < 13; i++) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body(id),
      });
      await response.text();
      assert.equal(response.status, i < 12 ? 200 : 429);
    }
    assert.equal(hits, 12);
    const markerBefore = await fs.readFile(path.join(dir, 'bounded-model-session.json'));

    const db = new DatabaseSync(session.path, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM quota_http_calls').get().n, 12);
      assert.equal(db.prepare('SELECT local_refusals FROM bounded_call_budget').get().local_refusals, 1);
    } finally {
      db.close();
    }
    await session.close();
    closed = true;
    await assert.rejects(openQuotaSession({ provider, dir, config }, env), /Одноразовая bounded/);
    assert.deepEqual(await fs.readFile(path.join(dir, 'bounded-model-session.json')), markerBefore);
    assert.equal(hits, 12);
  });

test('deferred gate clock starts exactly once after verified dispatch; old expired ledgers cannot be rearmed', () => {
  const db = new DatabaseSync(':memory:');
  let now = 1000;
  const opts = { deferUntilVerifiedDispatch: true };
  let budget = boundedCallBudget(db, 'synthetic/docs', () => now, opts);
  assert.equal(budget.deadline, 0);
  assert.equal(budget.ready(1000000), true);
  now = 200000; // setup exceeded the entire original 140s clock
  assert.equal(budget.ready(1000000), true);
  assert.throws(() => budget.admit(body('synthetic/docs')), { statusCode: 504 });
  assert.equal(db.prepare('select calls from bounded_call_budget').get().calls, 0);
  assert.equal(budget.armVerifiedDispatch(1000000), 340000);
  assert.equal(JSON.parse(budget.admit(body('synthetic/docs'))).max_tokens, 1250);
  now += 20000;
  budget = boundedCallBudget(db, 'synthetic/docs', () => now, opts);
  assert.equal(budget.armVerifiedDispatch(1000000), 340000);
  now = 340000;
  assert.throws(() => budget.armVerifiedDispatch(1000000), { statusCode: 504 });
  assert.equal(budget.deadline, 340000);
  db.close();
  const old = new DatabaseSync(':memory:');
  now = 1000;
  boundedCallBudget(old, 'synthetic/docs', () => now);
  now = 200000;
  const recovered = boundedCallBudget(old, 'synthetic/docs', () => now, opts);
  assert.equal(recovered.deadline, 141000);
  assert.equal(recovered.ready(1000000), false);
  assert.throws(() => recovered.armVerifiedDispatch(1000000), { statusCode: 504 });
  old.prepare('update bounded_call_budget set expires_at=0').run();
  assert.throws(() => boundedCallBudget(old, 'synthetic/docs', () => now, opts));
  old.close();
});

test('signed successor remaining physical allowance cannot reset across restart', () => {
  const db = new DatabaseSync(':memory:');
  const retryBudget = {
    schema: 1,
    priorGeneration: 2,
    priorQueueId: '12345678-1234-1234-1234-123456789012',
    closureSha256: 'a'.repeat(64),
    proofSha256: 'b'.repeat(64),
    usedCalls: 1,
    outputReserved: 1250,
    remainingCalls: 11,
    remainingOutputTokens: 13750,
  };
  let now = 1000;
  const opts = { deferUntilVerifiedDispatch: true, durationMs: 720000, retryBudget };
  const b = boundedCallBudget(db, 'synthetic/engineering', () => now, opts);
  b.armVerifiedDispatch(800000);
  for (let i = 0; i < 11; i++) assert.equal(JSON.parse(b.admit(body('synthetic/engineering'))).max_tokens, 1250);
  assert.throws(() => b.admit(body('synthetic/engineering')), { statusCode: 429 });
  assert.equal(db.prepare('select output_reserved from bounded_call_budget').get().output_reserved, 13750);
  assert.throws(() => boundedCallBudget(db, 'synthetic/engineering', () => now, { ...opts, retryBudget: undefined }));
  assert.throws(() =>
    boundedCallBudget(db, 'synthetic/engineering', () => now, {
      ...opts,
      retryBudget: { ...retryBudget, remainingCalls: 12 },
    }),
  );
  now += 100;
  const reopened = boundedCallBudget(db, 'synthetic/engineering', () => now, opts);
  assert.equal(reopened.deadline, 721000);
  assert.throws(() => reopened.admit(body('synthetic/engineering')), { statusCode: 429 });
  db.close();
});
