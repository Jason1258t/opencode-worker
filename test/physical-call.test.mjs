import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { physicalCall, physicalFailure } from '../physical-call.mjs';
import { quotaJournal } from '../quota-journal.mjs';
import { monitorCall, observedText } from '../quota-monitor.mjs';

test('Монотонные границы: роль, reasoning, UTF8 и первый видимый текст раздельны', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = 10;
  const id = randomUUID(),
    logicalRequestId = randomUUID();
  const call = physicalCall(db, id, { logicalRequestId, retryIndex: 1 }, () => time);
  time = 12;
  call.dispatch();
  time = 14;
  call.headers({ 'content-type': 'text/event-stream; charset=utf-8' });
  const frame = (data) => Buffer.from('data: ' + JSON.stringify(data) + '\r\n\r\n');
  time = 17;
  call.chunk(frame({ choices: [{ index: 0, delta: { role: 'assistant' } }] }));
  time = 19;
  call.chunk(frame({ choices: [{ index: 0, delta: { reasoning_content: 'PRIVATE_REASONING' } }] }));
  const content = frame({ choices: [{ index: 0, delta: { content: 'Я' } }] });
  const split = content.indexOf(Buffer.from('Я')) + 1;
  time = 22;
  call.chunk(content.subarray(0, split));
  time = 24;
  call.chunk(content.subarray(split));
  time = 28;
  call.end();
  time = 99;
  call.end('network', 'network');
  call.chunk(Buffer.from('ignored'));
  call.dispatch();
  const row = db.prepare('select * from physical_call_observations').get();
  assert.equal(row.physicalCallId, id);
  assert.equal(row.logicalRequestId, logicalRequestId);
  assert.equal(row.retryIndex, 1);
  assert.equal(row.dispatchMs, 2);
  assert.equal(row.headersMs, 4);
  assert.equal(row.firstByteMs, 7);
  assert.equal(row.firstEventMs, 7);
  assert.equal(row.firstTokenMs, 9);
  assert.equal(row.firstVisibleTextMs, 14);
  assert.equal(row.endMs, 18);
  assert.equal(row.termination, 'eof');
  assert.ok(!JSON.stringify(row).includes('PRIVATE_REASONING'));
});

test('Ошибка до dispatch и обрыв после headers не становятся успехом или нулевым расходом', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const journal = quotaJournal(db);
  const a = monitorCall('nvidia', 'test', 'opencode', 'live', journal);
  a.failure(Object.assign(new Error('SECRET'), { name: 'TimeoutError' }));
  const b = monitorCall('freellmapi', 'test', 'opencode', 'live', journal);
  b.headers({ status: 429, headers: { 'content-type': 'text/event-stream' } });
  b.chunk(Buffer.from('data: {"choices":[{"delta":{"content":"SECRET"}}]}\n\n'));
  b.failure(new Error('SECRET'));
  const rows = db.prepare('select * from physical_call_observations order by rowid').all();
  assert.equal(rows[0].dispatchMs, null);
  assert.equal(rows[0].dispatchEvidence, null);
  assert.equal(rows[0].termination, 'timeout');
  assert.equal(rows[1].termination, 'network');
  assert.equal(rows[1].dispatchMs, null);
  assert.equal(rows[1].dispatchEvidence, 'response-headers');
  assert.ok(rows.every((r) => r.logicalRequestId === null && r.retryIndex === null));
  const quota = db.prepare('select * from quota_http_calls').all();
  assert.ok(quota.every((r) => r.ended === null));
  assert.equal(quota[1].status, 429);
  assert.ok(!JSON.stringify([...rows, ...quota]).includes('SECRET'));
});

test('EOF отделён от protocol completion, error, cap и доставки локальному клиенту', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  function run(parts, { delivery = 'complete', sse = true } = {}) {
    const id = randomUUID(),
      call = physicalCall(db, id);
    call.headers({ 'content-type': sse ? 'text/event-stream' : 'application/json' });
    for (const part of parts) call.chunk(Buffer.from(part));
    call.end();
    call.delivery(delivery);
    return db.prepare('select * from physical_call_observations where physicalCallId=?').get(id);
  }
  const event = (reason, delta = {}) =>
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + '\n\n';
  assert.equal(run([event('stop')]).protocolCompletion, 'incomplete');
  assert.equal(
    run([event('stop'), event(null, { content: 'late' }), 'data: [DONE]\n\n']).protocolCompletion,
    'incomplete',
  );
  assert.equal(run(['data: {"error":{"message":"SECRET"}}\n\n']).protocolCompletion, 'error');
  assert.equal(
    run([event(null, { content: 'x' }), 'data: broken\n\n', 'data: [DONE]\n\n']).protocolCompletion,
    'incomplete',
  );
  const capped = run([event('length', { content: 'x' }), 'data: [DONE]\n\n'], { delivery: 'failed' });
  assert.equal(capped.protocolCompletion, 'complete');
  assert.equal(capped.finishReason, 'length');
  assert.equal(capped.termination, 'eof');
  assert.equal(capped.deliveryOutcome, 'failed');
  assert.equal(capped.usageState, 'unknown');
  const catalog = run(['{"data":[{"id":"model"}]}'], { sse: false });
  assert.equal(catalog.firstEventMs, null);
  assert.equal(catalog.firstTokenMs, null);
  assert.equal(catalog.protocolCompletion, 'unknown');
  const many = run([event(null).repeat(19000) + event('tool_calls') + 'data: [DONE]\n\n']);
  assert.equal(many.protocolCompletion, 'complete');
  assert.ok(!JSON.stringify(db.prepare('select * from physical_call_observations').all()).includes('SECRET'));
});

test('Наблюдение не меняет UTF8/BOM семантику Response.text', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const bytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(
      '{"choices":[{"index":0,"message":{"content":"Я"},"finish_reason":"stop"}],"usage":{"total_tokens":0}}',
    ),
  ]);
  const baseline = await new Response(bytes).text();
  const call = monitorCall('freellmapi', 'test', 'fetch', 'probe', quotaJournal(db));
  const response = new Response(bytes, { headers: { 'content-type': 'application/json' } });
  call.headers(response);
  const body = await observedText(response, call);
  call.finish({ status: 200, body }, JSON.parse(body).usage);
  assert.equal(body, baseline);
  assert.equal(JSON.parse(body).usage.total_tokens, 0);
  const row = db.prepare('select * from physical_call_observations').get();
  assert.equal(row.protocolCompletion, 'complete');
  assert.equal(row.usageState, 'reported');
});

test('Node abort с TimeoutError cause остаётся timeout, пользовательский abort — cancelled', () => {
  assert.equal(
    physicalFailure({ name: 'AbortError', code: 'ABORT_ERR', cause: new DOMException('deadline', 'TimeoutError') }),
    'timeout',
  );
  assert.equal(physicalFailure({ name: 'AbortError', code: 'ABORT_ERR' }), 'cancelled');
});
