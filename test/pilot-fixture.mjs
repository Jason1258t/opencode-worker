import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from '../worker.mjs';
import { Store } from '../store.mjs';
import { appendJournal } from '../journal.mjs';
import { TrackerClient } from '../tracker-client.mjs';
import { modelTiers } from '../model-tiers.mjs';
import { eligiblePairs } from '../assessment.mjs';
import { tierCandidatesMulti } from '../model-picker.mjs';
import { isPilotRoute } from '../config.mjs';
for (const alias of [
  '',
  'active',
  'auto',
  'balanced',
  'budget',
  'cheap',
  'cheapest',
  'default',
  'fast',
  'fastest',
  'intelligence',
  'price',
  'reliability',
  'reliable',
  'smart',
  'smartest',
  'speed',
  'SMART',
  'Cheapest',
])
  assert.equal(isPilotRoute(alias ? 'auto:' + alias : 'auto'), false, alias || 'bare auto');
assert.equal(isPilotRoute('auto:ocworker-free'), true);
assert.equal(isPilotRoute('auto:fixture-named-chain'), false);
assert.equal(isPilotRoute('freellmapi/auto:ocworker-free'), false);
assert.equal(isPilotRoute('auto:abcdefghijklmnopqrstu'), false);
const model = 'auto:ocworker-free';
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
      freellmapiPilotFiles: {
        [ids[0]]: {
          project: 'fixture-site',
          files: ['docs/integration.md', 'docs/detail.md'],
          prompt: 'Review Markdown.',
        },
        [ids[1]]: { project: 'fixture-worker', files: ['MODEL-TIERS.md'], prompt: 'Review Markdown.' },
      },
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
  const store = new Store(':memory:');
  w.store = store;
  const queued = (id, project, title, gen = 1) =>
    store.add(project, TrackerClient.taskText({ id, title }, 'https://example.invalid/dev'), null, gen);
  const unrelated = queued(71003, 'fixture-worker', 'Обычная задача NVIDIA');
  const wrong = queued(ids[1], 'wrong-project', 'Текст документации в неверном проекте');
  const first = queued(ids[0], 'fixture-site', 'Проверить и уточнить текст интеграции');
  const second = queued(ids[1], 'fixture-worker', 'Обновить формат Markdown-шпаргалки');
  const nvidia = { name: 'nvidia', slot: 0, enabled: true, ready: true, key: true, catalog: [modelTiers.S[0]] };
  const providers = [nvidia, provider];
  const choose = (slot, quotas = { freellmapi: { unknown: true } }) =>
    w.nextReady({ provider: slot, providers, quotas });
  const preDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-pre-model-'));
  try {
    assert.equal((await choose('nvidia')).task.id, unrelated.id);
    assert.deepEqual([w.evaluateTask(first).tier, w.evaluateTask(second).tier], ['C', 'C']);
    assert.equal(w.evaluateTask(wrong), null);
    assert.equal(await choose('freellmapi', { freellmapi: { estimatedRemainingTokens: 1 } }), null);
    assert.equal((await choose('freellmapi')).task.id, first.id);
    store.update(first.id, { status: 'completed', attempts: [{ number: 1, pilot: true, provider: 'freellmapi' }] });
    queued(ids[0], 'fixture-site', 'Повтор прошлой пилотной задачи', 2);
    store.update(second.id, { blockedReason: 'Незавершённый предшественник' });
    assert.equal(await choose('freellmapi'), null);
    store.update(second.id, { blockedReason: null });
    assert.equal((await choose('freellmapi')).task.id, second.id);
    store.update(second.id, {
      status: 'failed',
      attempts: [{ number: 1, pilot: true, provider: 'freellmapi', dir: preDir }],
    });
    appendJournal(preDir, { stage: 'worker', event: 'error', status: 'error', pre: true });
    store.finalizeAttempt(second.id, 1, {
      outcome: 'failed',
      reason: 'failed',
      result: { agentStarted: false },
    });
    const sameGeneration = queued(ids[1], 'fixture-worker', 'Same generation is not a new approval');
    assert.equal(await choose('freellmapi'), null);
    store.update(sameGeneration.id, { status: 'cancelled' });
    const newer = queued(ids[1], 'fixture-worker', 'Explicit new generation after proven pre-model failure', 2);
    assert.equal((await choose('freellmapi')).task.id, newer.id);
    store.update(newer.id, { status: 'completed', attempts: [{ number: 1, pilot: true, provider: 'freellmapi' }] });
    queued(ids[1], 'fixture-worker', 'Unknown execution evidence must fail closed', 3);
    assert.equal(await choose('freellmapi'), null);
    store.update(second.id, { status: 'completed', attempts: [{ number: 1, pilot: true, provider: 'freellmapi' }] });
    assert.equal(await choose('freellmapi'), null);

    // Expanded documentation cohort: exclusion is by exact ID, not title, category or provider guessing.
    const extraIds = [71004, 71005, 71006, 71007];
    w.config.freellmapiPilotDevIds = [...ids, ...extraIds];
    w.config.freellmapiPilotContractVersion = 2;
    provider.pilotDevIds = w.config.freellmapiPilotDevIds;
    for (const id of w.config.freellmapiPilotDevIds)
      w.config.freellmapiPilotFiles[id] = {
        project: 'fixture-site',
        files: ['docs/integration.md'],
        prompt: 'Review Markdown.',
        expectedFile: 'review.md',
      };
    const newDocs = extraIds.map((id) => queued(id, 'fixture-site', 'Согласованная документация'));
    const nextGeneral = queued(71008, 'fixture-worker', 'Следующая обычная задача NVIDIA');
    assert.equal((await choose('nvidia')).task.id, unrelated.id);
    store.update(unrelated.id, { status: 'completed' });
    assert.equal((await choose('nvidia')).task.id, nextGeneral.id);
    assert.equal((await choose('freellmapi')).task.id, newDocs[0].id);
    store.update(newDocs[0].id, { status: 'running', slot: 1 });
    assert.equal(await choose('freellmapi'), null, 'the second slot still runs just one task');
  } finally {
    store.close();
    await fs.rm(preDir, { recursive: true, force: true });
  }
  console.log(
    'PASS exact route/429; actual SQLite picks only approved docs IDs, including six-slot cohort with single concurrency; wrong project/dependency/requeue denied; NVIDIA unchanged',
  );
} finally {
  await new Promise((ok) => server.close(ok));
}
