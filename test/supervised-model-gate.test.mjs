import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { enrollModelGate, modelGateRelay } from '../supervised-model-gate.mjs';

for (const free of [false, true])
  test('Один журнал и бюджет за model.sock ' + (free ? 'Free' : 'NVIDIA'), async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'calls.db');
    const executorId = free ? 'freellmapi' : 'main',
      model = free ? 'auto:ocw-groq' : 'synthetic/docs';
    const descriptor = {
      executorId,
      model: (free ? 'freellmapi/' : 'nvidia/') + model,
      transport: 'opencode',
      profileId: 'bounded-docs-review-v1',
    };
    const key = 'fixture-runner-credential',
      credential = 'fixture-private-credential';
    const expiresAt = Date.now() + 60000;
    let live = true;
    const route = {
      profile: model,
      provider: 'groq',
      keyRecord: 'fixture',
      model: 'fixture',
      freeOnly: true,
      fallback: false,
      retries: 0,
      expiresAt,
    };
    const options = {
      scopeHash: 'a'.repeat(64),
      descriptor,
      credential,
      sessionHash: createHash('sha256').update(key).digest('hex'),
      policy: {
        ...descriptor,
        scopeDigest: 'b'.repeat(64),
        ok: true,
        reserveTokens: 15000,
        budgetBasis: free ? 'owner-task-budget' : 'owner-unlimited',
        expiresAt,
      },
      verifyLive: () => live,
      verifyRoute: () => route,
    };
    let db = new DatabaseSync(path);
    assert.throws(() => modelGateRelay({ ...options, db }));
    if (free) assert.throws(() => enrollModelGate(db, options, { ...route, freeOnly: false }));
    enrollModelGate(db, options, route);
    assert.throws(() => enrollModelGate(db, options, route));
    assert.throws(() => modelGateRelay({ ...options, db, scopeHash: 'c'.repeat(64) }));
    const deadline = db.prepare('select expires_at from bounded_call_budget').get().expires_at;
    const report = () =>
      gateReport(db, options.scopeHash, { executorId, queueId: 'fixture', generation: 1, attempt: 1 });
    assert.equal(report().events.length, 0);
    assert.throws(() => gateReport(db, options.scopeHash, { executorId: 'wrong' }));
    const received = [];
    const fixture = http.createServer(async (req, res) => {
      received.push({ headers: req.headers, body: JSON.parse(Buffer.concat(await Array.fromAsync(req))) });
      if (received.length === 1) {
        res.writeHead(429, { 'retry-after': '3' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"yes"}}]}\n\n');
      res.end('data: [DONE]\n\n');
    });
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    t.after(() => fixture.close());
    const request = http.request;
    t.mock.method(free ? http : https, 'request', (url, init) => {
      assert.equal(
        url.href,
        (free ? 'http://127.0.0.1:3001' : 'https://integrate.api.nvidia.com') + '/v1/chat/completions',
      );
      return request('http://127.0.0.1:' + fixture.address().port, { ...init, agent: false });
    });
    for (let round = 0; round < 2; round++) {
      if (round) db = new DatabaseSync(path);
      const relay = modelGateRelay({ ...options, db });
      const socketPath = join(dir, 'model.sock');
      relay.server.listen(socketPath);
      await once(relay.server, 'listening');
      const send = (extra = {}, token = key) =>
        new Promise((resolve, reject) => {
          const req = request(
            {
              socketPath,
              path: '/v1/chat/completions',
              method: 'POST',
              headers: {
                authorization: 'Bearer ' + token,
                'content-type': 'application/json',
                'x-request-id': 'untrusted',
              },
            },
            (res) => {
              res.resume();
              res.once('end', () => resolve(res.statusCode));
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify({ model, messages: [], stream: true, ...extra }));
        });
      try {
        assert.equal(await send({}, 'wrong'), 403);
        live = false;
        assert.equal(await send(), 403);
        live = true;
        assert.equal(await send({ provider: 'override' }), 403);
        if (free) {
          route.fallback = true;
          assert.equal(await send(), 403);
          route.fallback = false;
          route.keyRecord = 'other';
          assert.equal(await send(), 403);
          route.keyRecord = 'fixture';
        }
        for (let i = 0; i < 6; i++) assert.equal(await send(), round === 0 && i === 0 ? 429 : 200);
        if (round) assert.equal(await send(), 429);
      } finally {
        await relay.close();
      }
      assert.equal(db.prepare('select expires_at from bounded_call_budget').get().expires_at, deadline);
      assert.equal(db.prepare('select count(*) n from physical_call_observations').get().n, received.length);
      assert.equal(db.prepare('select count(*) n from quota_http_calls where status=429').get().n, 1);
      const snapshot = report();
      assert.equal(snapshot.events.length, received.length);
      assert.equal(snapshot.summary.calls[0].throttled, 1);
      assert.equal(snapshot.summary.calls[0].unknownUsage, received.length);
      assert.equal(snapshot.upstreamAttempts, null);
      assert.equal(JSON.stringify(snapshot).includes(credential), false);
      assert.equal(new Set(snapshot.events.map((x) => x.physicalCallId)).size, received.length);
      if (round) assert.ok(snapshot.budget.local_refusals > 0);
      db.close();
    }
    assert.equal(received.length, 12);
    for (const item of received) {
      assert.equal(item.headers.authorization, 'Bearer ' + credential);
      assert.equal(item.headers['x-request-id'], undefined);
      assert.equal(item.body.max_tokens, 1250);
    }
  });

import { gateReport, currentRunner } from '../supervised-gate-service.mjs';
test('Физический процесс должен одновременно совпасть с UID, PID, cgroup и InvocationID', () => {
  const id = 'a'.repeat(32),
    e = { admission: { id }, runnerUid: 45 };
  const record = { pid: '123', invocation: 'f'.repeat(32) };
  const state = {
    MainPID: '123',
    User: '45',
    SubState: 'running',
    ActiveState: 'active',
    InvocationID: record.invocation,
    ControlGroup: '/system.slice/ocw-supervised-' + id + '.service',
  };
  const match = (changes = {}, uids = '45 45 45 45', cg = state.ControlGroup) =>
    currentRunner(id, e, record, { ...state, ...changes }, 'Uid:\t' + uids + '\n', '0::' + cg + '\n');
  assert.equal(match(), true);
  for (const changed of [{ MainPID: '124' }, { User: '46' }, { InvocationID: '0'.repeat(32) }, { SubState: 'exited' }])
    assert.equal(match(changed), false);
  assert.equal(match({}, '45 45 46 45'), false);
  assert.equal(match({}, undefined, '/other'), false);
});
