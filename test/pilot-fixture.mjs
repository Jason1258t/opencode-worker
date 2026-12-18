import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Worker } from '../worker.mjs';
import { eligiblePairs } from '../assessment.mjs';
import { tierCandidatesMulti } from '../model-picker.mjs';
const model = 'auto:fixture-named-chain';
const ids = [71001, 71002];
const events = [];
let catalog = [model, 'google/not-allowed'];
let code = 429;
const server = createServer(async (req, res) => {
  const request = JSON.parse((await Array.fromAsync(req)).map(String).join('') || '{}');
  const pathname = new URL(req.url, 'http://localhost').pathname;
  events.push([req.method, pathname, request.model]);
  if (pathname === '/v1/models') return res.end(JSON.stringify({ data: catalog.map((id) => ({ id })) }));
  if (pathname === '/v1/chat/completions') {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Retry-After': '1800' });
    return res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  }
  res.writeHead(404).end();
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
try {
  const w = Object.assign(Object.create(Worker.prototype), {
    config: {
      freellmapiEnabled: true,
      freellmapiCheckMs: 900000,
      freellmapiCatalogTimeoutMs: 500,
      freellmapiControlTimeoutMs: 500,
      freellmapiUrl: `http://127.0.0.1:${server.address().port}`,
      freellmapiModelTier: 'B',
      freellmapiModelAllowlist: [model],
      freellmapiPilotDevIds: ids,
    },
    freellm: {},
    environment: () => ({ FREELLMAPI_API_KEY: 'synthetic-only-1234567' }),
  });
  assert.equal(await w.freellmapiReady(), false);
  assert.ok(w.freellm.cooldownUntil > Date.now() + 1700000);
  assert.equal(await w.freellmapiReady(), false);
  assert.deepEqual(events, [
    ['GET', '/v1/models', undefined],
    ['POST', '/v1/chat/completions', model],
  ]);
  w.freellm = {};
  catalog = ['google/not-allowed'];
  assert.equal(await w.freellmapiReady(), false);
  assert.equal(events.at(-1)[0], 'GET');
  w.freellm = {};
  catalog.push(model);
  code = 200;
  assert.equal(await w.freellmapiReady(), true);
  assert.equal(w.freellm.model, 'freellmapi/' + model);
  assert.deepEqual(w.freellm.candidates, [model]);
  const provider = {
    name: 'freellmapi',
    tier: 'B',
    ready: true,
    slot: 1,
    enabled: true,
    key: true,
    catalog,
    exactModels: [model],
    pilotDevIds: ids,
  };
  assert.deepEqual(
    tierCandidatesMulti({ requested: 'B', providers: [provider] }).map((p) => p.id),
    [model],
  );
  assert.deepEqual(tierCandidatesMulti({ requested: 'S', providers: [provider] }), []);
  const assessment = { tier: 'B', noCloseWatch: true, budget: { tokens: [1000, 10000], timeMs: [100, 1000] } };
  for (const devId of ids)
    assert.deepEqual(
      eligiblePairs({ task: { devId }, assessment, providers: [provider] }).map((p) => p.model),
      [model],
    );
  assert.deepEqual(eligiblePairs({ task: { devId: 71003 }, assessment, providers: [provider] }), []);
  assert.deepEqual(
    eligiblePairs({ task: { devId: ids[0] }, assessment: { ...assessment, requiresS: true }, providers: [provider] }),
    [],
  );
  const rows = [71003, ...ids].map((devId) => ({ devId, attempts: [] }));
  w.store = { next: ({ taskFilter, provider }) => ({ task: rows.find(taskFilter), provider }) };
  assert.equal((await w.nextReady({ provider: 'nvidia' })).task.devId, 71003);
  assert.equal((await w.nextReady({ provider: 'freellmapi' })).task.devId, ids[0]);
  rows[1].attempts.push({});
  assert.equal((await w.nextReady({ provider: 'freellmapi' })).task.devId, ids[1]);
  console.log(
    'PASS fake 429 + Retry-After; no fallback/no alternate ID or S; exact route; both pilot IDs; NVIDIA isolation',
  );
} finally {
  await new Promise((ok) => server.close(ok));
}
