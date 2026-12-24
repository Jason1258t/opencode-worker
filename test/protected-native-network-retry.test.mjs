import http from 'node:http';
import { createServer, createConnection } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuotaRelay, protectedInferenceRetry } from '../quota-opencode.mjs';
import { boundedCallBudget, ENGINEERING_CALL_DURATION_MS } from '../bounded-call-budget.mjs';
import { protectedDeliveryFence, protectedRouteThrottle } from '../supervised-model-gate.mjs';
import { quotaJournal } from '../quota-journal.mjs';
const stream =
  'data: ' +
  JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }) +
  '\n\n' +
  'data: ' +
  JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
  '\n\ndata: ' +
  JSON.stringify({ choices: [], usage: { total_tokens: 10 } }) +
  '\n\ndata: [DONE]\n\n';
const policy = { maxAttempts: 3, noHeadersMs: 35, firstByteMs: 35, backoffsMs: [5, 10], minRemainingMs: 10 };
async function fixture(t, respond, { provider = 'nvidia', opts = {}, bridge = false } = {}) {
  const db = new DatabaseSync(':memory:');
  const model = 'synthetic/coding',
    budget = boundedCallBudget(db, model, Date.now, {
      deferUntilVerifiedDispatch: true,
      durationMs: ENGINEERING_CALL_DURATION_MS,
    });
  let upstreamCalls = 0,
    quotaCharges = 0;
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    upstreamCalls++;
    assert.equal(JSON.parse(body).model, model);
    assert.equal(JSON.parse(body).max_tokens, 1250);
    respond({ req, res, n: upstreamCalls });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const expiry = Date.now() + 10000;
  const fence = protectedDeliveryFence(db, 'a'.repeat(64));
  const gate = {
    authenticated: () => true,
    authorization: 'Bearer synthetic-test',
    allow: () => !fence.held() && budget.armVerifiedDispatch(expiry),
    beginDelivery: fence.begin,
    completeDelivery: fence.complete,
    holdDelivery: fence.hold,
    preflightDeadline: () => expiry,
    beforeDispatch: () => quotaCharges++,
    networkRetry: policy,
    ...opts,
  };
  const relay = createQuotaRelay({
    target: new URL('http://127.0.0.1:' + upstream.address().port + '/v1/chat/completions'),
    provider,
    prefix: '/v1',
    env: {},
    journal: quotaJournal(db),
    budget,
    gate,
  });
  let relayPort, bridgeServer, bridgeDir;
  const connections = new Set();
  if (bridge) {
    bridgeDir = mkdtempSync(join(tmpdir(), 'ocw-sse-terminal-'));
    const path = join(bridgeDir, 'model.sock');
    relay.server.listen(path);
    await once(relay.server, 'listening');
    // Same byte-transparent TCP -> Unix model.sock bridge as native runner.
    bridgeServer = createServer({ pauseOnConnect: true }, (incoming) => {
      const target = createConnection(path);
      connections.add(incoming);
      const close = () => {
        incoming.destroy();
        target.destroy();
        connections.delete(incoming);
      };
      incoming.once('error', close).once('close', close);
      target.once('error', close).once('close', close);
      target.once('connect', () => {
        incoming.pipe(target);
        target.pipe(incoming);
        incoming.resume();
      });
    });
    bridgeServer.listen(0, '127.0.0.1');
    await once(bridgeServer, 'listening');
    relayPort = bridgeServer.address().port;
  } else {
    relay.server.listen(0, '127.0.0.1');
    await once(relay.server, 'listening');
    relayPort = relay.server.address().port;
  }

  t.after(async () => {
    for (const c of connections) c.destroy();
    if (bridgeServer) await new Promise((r) => bridgeServer.close(r));
    await relay.close();
    if (bridgeDir) rmSync(bridgeDir, { recursive: true, force: true });
    upstream.closeAllConnections();
    await new Promise((r) => upstream.close(r));
    db.close();
  });
  const send = () =>
    fetch('http://127.0.0.1:' + relayPort + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [], stream: true }),
    });
  const callRows = () =>
    db
      .prepare(
        'select id,status,ended,logicalRequestId,retryIndex,headersMs,firstByteMs,firstTokenMs,termination,errorClass,usageState,deliveryOutcome from quota_http_calls left join physical_call_observations on physicalCallId=id order by started,quota_http_calls.rowid',
      )
      .all();
  return { send, db, callRows, counts: () => ({ upstreamCalls, quotaCharges }) };
}
test('request finished but no headers: bounded backoff retries exact same inference, retains unknown charge and delivers only final stream', async (t) => {
  const f = await fixture(t, ({ res, n }) => {
    if (n === 1) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream);
  });
  const r = await f.send();
  assert.equal(r.status, 200);
  assert.equal(await r.text(), stream);
  assert.deepEqual(f.counts(), { upstreamCalls: 2, quotaCharges: 2 });
  const ledger = f.db.prepare('select calls,output_reserved from bounded_call_budget').get();
  assert.equal(ledger.calls, 2);
  assert.equal(ledger.output_reserved, 2500);
  const rows = f.callRows();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].logicalRequestId, rows[1].logicalRequestId);
  assert.deepEqual(
    rows.map((x) => x.retryIndex),
    [0, 1],
  );
  assert.equal(rows[0].headersMs, null);
  assert.equal(rows[0].firstByteMs, null);
  assert.equal(rows[0].termination, 'timeout');
  assert.equal(rows[0].usageState, 'unknown');
  assert.equal(rows[0].ended, null);
  assert.equal(rows[1].status, 200);
  assert.equal(rows[1].usageState, 'reported');
});
test('headers without first-byte: no headers/output delivered to harness, next physical stream succeeds', async (t) => {
  const f = await fixture(t, ({ res, n }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (n === 1) res.flushHeaders();
    else res.end(stream);
  });
  const r = await f.send();
  assert.equal(r.status, 200);
  assert.equal(await r.text(), stream);
  assert.equal(f.counts().upstreamCalls, 2);
  const rows = f.callRows();
  assert.ok(rows[0].headersMs !== null);
  assert.equal(rows[0].firstByteMs, null);
  assert.equal(rows[0].termination, 'timeout');
});
test('partial response bytes or tool output never replay; provider 429 never locally bypassed', async (t) => {
  const f = await fixture(t, ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'data: ' +
        JSON.stringify({
          choices: [
            { index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'edit', arguments: 'partial' } }] } },
          ],
        }) +
        '\n\n',
    );
    setTimeout(() => res.destroy(), 10);
  });
  const r = await f.send();
  await assert.rejects(r.text());
  await wait(30);
  assert.equal(f.counts().upstreamCalls, 1);
  assert.ok(f.callRows()[0].firstByteMs !== null);
  const replay = await f.send();
  assert.equal(replay.status, 403);
  assert.equal(f.counts().upstreamCalls, 1);
  // A new gate object on the same ledger cannot forget the partial stream.
  assert.equal(protectedDeliveryFence(f.db, 'a'.repeat(64)).held(), true);

  const limited = await fixture(t, ({ res }) => res.writeHead(429, { 'retry-after': '1' }).end('limited'));
  const x = await limited.send();
  assert.equal(x.status, 429);
  assert.equal(await x.text(), 'limited');
  assert.equal(limited.counts().upstreamCalls, 1);
});
test('retryable gateway capacity status is separately budgeted and not exposed before success', async (t) => {
  const f = await fixture(t, ({ res, n }) =>
    n === 1
      ? res.writeHead(503).end('capacity')
      : res.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream),
  );
  const r = await f.send();
  assert.equal(r.status, 200);
  assert.equal(await r.text(), stream);
  assert.equal(f.counts().upstreamCalls, 2);
  assert.equal(f.callRows()[0].status, 503);
  assert.equal(f.callRows()[1].status, 200);
});
test('owner bounded default survives simulated 175s outage and scaled two lost physical POSTs', async (t) => {
  const schedule = protectedInferenceRetry;
  let time = 0,
    attempt = 0;
  while (time < 175000 && attempt < schedule.maxAttempts) {
    time += schedule.noHeadersMs;
    time += schedule.backoffsMs[attempt] ?? 0;
    attempt++;
  }
  assert.equal(attempt, 2);
  assert.ok(time >= 175000 && time < ENGINEERING_CALL_DURATION_MS);
  assert.ok(attempt < schedule.maxAttempts);
  const f = await fixture(t, ({ res, n }) => {
    if (n < 3) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream);
  });
  const r = await f.send();
  assert.equal(await r.text(), stream);
  assert.equal(f.counts().upstreamCalls, 3);
  assert.deepEqual(
    f.callRows().map((r) => r.retryIndex),
    [0, 1, 2],
  );
  assert.equal(f.db.prepare('select output_reserved from bounded_call_budget').get().output_reserved, 3750);
});
test('retry cap and provider reservation rejection never create an extra POST', async (t) => {
  const exhausted = await fixture(t, () => {}, {
    opts: {
      networkRetry: { maxAttempts: 4, noHeadersMs: 15, firstByteMs: 15, backoffsMs: [2, 3, 4], minRemainingMs: 2 },
    },
  });
  const result = await exhausted.send();
  assert.equal(result.status, 502);
  assert.equal(exhausted.counts().upstreamCalls, 4);
  assert.equal(exhausted.db.prepare('select calls from bounded_call_budget').get().calls, 4);
  let reservations = 0;
  const stopped = await fixture(t, () => {}, {
    opts: {
      beforeDispatch() {
        if (++reservations > 1) throw Error('account held');
      },
    },
  });
  const held = await stopped.send();
  assert.equal(held.status, 502);
  assert.equal(stopped.counts().upstreamCalls, 1);
  assert.equal(stopped.callRows().length, 1);
  assert.equal(reservations, 2);
});
test('same protected lane rejects overlapping logical request while first physical result unresolved', async (t) => {
  let startedResolve;
  const started = new Promise((resolve) => (startedResolve = resolve));
  const f = await fixture(t, ({ res, n }) => {
    if (n === 1) {
      startedResolve();
      setTimeout(() => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream), 15);
    } else res.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream);
  });
  const initial = f.send();
  await started;
  assert.equal((await f.send()).status, 429);
  assert.equal(await (await initial).text(), stream);
  assert.equal(f.counts().upstreamCalls, 1);
  assert.equal(f.db.prepare('select calls from bounded_call_budget').get().calls, 1);
});
test('crash-left forwarding fence blocks restart; completed delivery alone permits next request', () => {
  const db = new DatabaseSync(':memory:'),
    scope = 'a'.repeat(64),
    logical = '12345678-1234-1234-1234-123456789abc';
  const f = protectedDeliveryFence(db, scope);
  f.begin(logical, 0);
  assert.equal(protectedDeliveryFence(db, scope).held(), true);
  assert.throws(() => protectedDeliveryFence(db, scope).begin('12345678-1234-1234-1234-123456789abd', 0));
  f.complete(logical, 0);
  const next = protectedDeliveryFence(db, scope);
  assert.equal(next.held(), false);
  next.begin('12345678-1234-1234-1234-123456789abd', 0);
  next.hold('12345678-1234-1234-1234-123456789abd', 0);
  assert.equal(protectedDeliveryFence(db, scope).held(), true);
  db.close();
});
test('valid terminal finish_reason-only EOF allows followup, but truncated/malformed delivered SSE fences all further requests', async (t) => {
  const noDone = stream.replace('data: [DONE]\n\n', '');
  const ok = await fixture(t, ({ res }) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(noDone));
  assert.equal(await (await ok.send()).text(), noDone);
  assert.equal(await (await ok.send()).text(), noDone);
  assert.equal(ok.counts().upstreamCalls, 2);
  assert.equal(protectedDeliveryFence(ok.db, 'a'.repeat(64)).held(), false);
  for (const body of [
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }) + '\n\n',
    'data: ' +
      JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }) +
      '\n\ndata: broken\n\n',
  ]) {
    const broken = await fixture(t, ({ res }) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(body));
    await assert.rejects(async () => (await broken.send()).text());
    assert.equal((await broken.send()).status, 403);
    assert.equal(broken.counts().upstreamCalls, 1);
  }
});
test('NVIDIA native 429 throttle is durable until bounded provider retry-after, not an alternate request', () => {
  const db = new DatabaseSync(':memory:'),
    scope = 'a'.repeat(64);
  const state = protectedRouteThrottle(db, scope, () => 500000);
  state.throttle('120', 1000);
  assert.throws(() => state.requireAvailable(1001), { statusCode: 429, retryAfter: 120 });
  assert.throws(() => protectedRouteThrottle(db, scope, () => 500000).requireAvailable(120999), {
    statusCode: 429,
    retryAfter: 1,
  });
  assert.doesNotThrow(() => state.requireAvailable(121000));
  state.throttle('1', 200000); // unknown/account scope gets minimum60s
  assert.throws(() => state.requireAvailable(200001), { statusCode: 429, retryAfter: 60 });
  db.close();
});
test('new engineering budget is longer; existing unarmed old duration never upgraded', () => {
  let now = 1000;
  const old = new DatabaseSync(':memory:');
  boundedCallBudget(old, 'x', () => now, { deferUntilVerifiedDispatch: true });
  const legacy = boundedCallBudget(old, 'x', () => now, {
    deferUntilVerifiedDispatch: true,
    durationMs: ENGINEERING_CALL_DURATION_MS,
  });
  assert.equal(legacy.durationMs, 140000);
  assert.equal(legacy.armVerifiedDispatch(900000), 141000);
  old.close();
  const db = new DatabaseSync(':memory:');
  const modern = boundedCallBudget(db, 'x', () => now, {
    deferUntilVerifiedDispatch: true,
    durationMs: ENGINEERING_CALL_DURATION_MS,
  });
  assert.equal(modern.armVerifiedDispatch(500000), 500000);
  now = 200000;
  const reopened = boundedCallBudget(db, 'x', () => now, {
    deferUntilVerifiedDispatch: true,
    durationMs: ENGINEERING_CALL_DURATION_MS,
  });
  assert.equal(reopened.armVerifiedDispatch(900000), 500000);
  db.close();
});

const toolPrefix =
  'data: ' +
  JSON.stringify({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }],
        },
        finish_reason: null,
      },
    ],
  }) +
  '\n\n';
const terminalTail =
  'data: ' +
  JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) +
  '\n\ndata: ' +
  JSON.stringify({ choices: [], usage: { total_tokens: 12 } }) +
  '\n\ndata: [DONE]\n\n';
for (const provider of ['nvidia', 'sybil'])
  test(
    'native ' +
      provider +
      ' tool-call consumer cancels after terminal frame over actual Unix bridge but complete EOF is delivered',
    async (t) => {
      let providerEnded = false;
      const f = await fixture(
        t,
        ({ res, n }) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (n === 1) {
            res.write(toolPrefix);
            const split = terminalTail.indexOf('\n\n') + 1;
            res.write(terminalTail.slice(0, split));
            setTimeout(() => {
              res.write(terminalTail.slice(split));
              setTimeout(() => {
                providerEnded = true;
                res.end();
              }, 25);
            }, 5);
          } else res.end(stream);
        },
        { provider, bridge: true },
      );
      const r = await f.send(),
        reader = r.body.getReader();
      let text = '';
      let prefixBeforeEOF = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString();
        if (text.includes('call_1') && !providerEnded) prefixBeforeEOF = true;
        if (
          text.includes('"finish_reason":"tool_calls"') &&
          text.includes('\n\n', text.indexOf('"finish_reason":"tool_calls"'))
        ) {
          assert.equal(providerEnded, true);
          assert.equal(f.callRows()[0].termination, 'eof');
          await reader.cancel();
          break;
        }
      }
      assert.equal(prefixBeforeEOF, true);
      await wait(15);
      const first = f.callRows()[0];
      assert.equal(first.deliveryOutcome, 'complete');
      assert.equal(first.usageState, 'reported');
      assert.equal(protectedDeliveryFence(f.db, 'a'.repeat(64)).held(), false);
      assert.equal(await (await f.send()).text(), stream);
      assert.equal(f.counts().upstreamCalls, 2);
    },
  );
test('client cancellation during nonterminal tool bytes cannot complete or retrigger protected inference', async (t) => {
  const f = await fixture(
    t,
    ({ res }) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(toolPrefix);
      setTimeout(() => res.end(terminalTail), 40);
    },
    { bridge: true },
  );
  const reader = (await f.send()).body.getReader();
  const first = await reader.read();
  assert.ok(Buffer.from(first.value).toString().includes('call_1'));
  await reader.cancel();
  await wait(30);
  assert.equal(f.callRows()[0].deliveryOutcome, 'failed');
  assert.equal(protectedDeliveryFence(f.db, 'a'.repeat(64)).held(), true);
  assert.equal((await f.send()).status, 403);
  assert.equal(f.counts().upstreamCalls, 1);
});
