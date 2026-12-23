import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { Worker } from '../worker.mjs';
import assert from 'node:assert/strict';
import { checkBoundedExecutorAdmission, validateNvidiaUnlimitedAdmission } from '../bounded-executor-admission.mjs';
import { planReadyDispatch } from '../assessment.mjs';
import {
  BOUNDED_DOCS_PROFILE,
  PUBLIC_DOCS_AREA,
  validateBoundedFreellmapiRoutes,
  ordinaryContract,
  ordinaryScopeDigest,
} from '../ordinary-execution.mjs';

const now = 1800000000000;
function fixture(id) {
  const profile = {
    profile: BOUNDED_DOCS_PROFILE,
    dataPolicy: 'public-source-and-card',
    route: 'auto:ocworker-free',
    sourceCommit: 'a'.repeat(40),
    files: ['docs/public.md'],
    requiredTools: ['read', 'edit'],
    expectedFile: 'review.md',
  };
  const task = {
    id: '00000000-0000-4000-8000-000000000984',
    devId: 984,
    project: 'fixture',
    queueGeneration: 7,
    status: 'pending',
    attempts: [],
  };
  const executor = {
    id,
    model: `synthetic/${id}`,
    transport: `synthetic-${id}`,
    enabled: true,
    ready: true,
    busy: false,
  };
  return {
    now,
    config: { agentName: 'OCWorker', freellmapiEnabled: true, freellmapiModelAllowlist: [profile.route] },
    project: { profile: 'preparation', ordinaryFree: profile },
    task,
    row: {
      id: 984,
      project: 'fixture',
      rev: 9,
      queueGeneration: 7,
      status: 'queued',
      workerMayTake: true,
      kind: 'docs',
      area: PUBLIC_DOCS_AREA,
    },
    executor,
    grant: {
      version: 1,
      executorId: id,
      model: executor.model,
      transport: executor.transport,
      scopeDigest: ordinaryScopeDigest(task.project, profile),
      queueId: task.id,
      devId: task.devId,
      project: task.project,
      generation: 7,
      trackerRev: 9,
      expiresAt: now + 60000,
    },
    quota: {
      executorId: id,
      model: executor.model,
      transport: executor.transport,
      trust: 'known',
      unknown: false,
      remainingTokens: 3000,
      observedAt: now - 1000,
      expiresAt: now + 29000,
    },
  };
}
const ids = ['main', 'freellmapi'];
const check = checkBoundedExecutorAdmission;

test('два синтетических исполнителя принимают один scope с раздельными точными транспортами и бюджетами', () => {
  const accepted = ids.map((id) => check(fixture(id)));
  assert.equal(accepted[0].scopeDigest, accepted[1].scopeDigest);
  for (const [i, result] of accepted.entries()) {
    assert.deepEqual(result, {
      ok: true,
      executorId: ids[i],
      model: `synthetic/${ids[i]}`,
      transport: `synthetic-${ids[i]}`,
      scopeDigest: fixture(ids[i]).grant.scopeDigest,
      reserveTokens: 3000,
      expiresAt: now + 29000,
    });
  }
});

for (const id of ids) {
  test(`${id}: каждая мутация проверяется относительно положительного baseline`, () => {
    assert.equal(check(fixture(id)).ok, true);
    const cases = [
      ['grant', 'executorId', 'other'],
      ['grant', 'model', 'synthetic/other'],
      ['grant', 'transport', 'synthetic-other'],
      ['grant', 'scopeDigest', '0'.repeat(64)],
      ['grant', 'queueId', 'other'],
      ['grant', 'devId', 985],
      ['grant', 'project', 'other'],
      ['grant', 'generation', 8],
      ['grant', 'trackerRev', 10],
      ['grant', 'version', 2],
      ['grant', 'expiresAt', now],
      ['grant', 'expiresAt', Infinity],
      ['quota', 'unknown', true],
      ['quota', 'trust', 'estimated'],
      ['quota', 'trust', 'unknown'],
      ['quota', 'executorId', 'other'],
      ['quota', 'model', 'synthetic/other'],
      ['quota', 'transport', 'synthetic-other'],
      ['quota', 'expiresAt', now],
      ['quota', 'observedAt', now + 1],
      ['quota', 'observedAt', now - 1001],
      ['quota', 'remainingTokens', 2999],
      ['quota', 'remainingTokens', null],
      ['quota', 'remainingTokens', NaN],
      ['quota', 'remainingTokens', Infinity],
      ['quota', 'remainingTokens', '3000'],
      ['quota', 'unknown', undefined],
      ['executor', 'enabled', false],
      ['executor', 'ready', false],
      ['executor', 'busy', true],
      ['executor', 'id', 'main/other'],
      ['executor', 'id', 'other'],
      ['executor', 'model', 'https://user:secret@host'],
    ];
    for (const [object, field, value] of cases) {
      const input = fixture(id);
      input[object][field] = value;
      assert.deepEqual(check(input), { ok: false, reason: object }, `${object}.${field}=${String(value)}`);
    }
    for (const object of ['grant', 'quota', 'executor']) {
      const input = fixture(id);
      input[object] = null;
      assert.deepEqual(check(input), { ok: false, reason: object });
    }
    const extra = fixture(id);
    extra.grant.tools = ['bash'];
    assert.deepEqual(check(extra), { ok: false, reason: 'grant' });
  });

  test(`${id}: неподтверждённая карточка, повтор и расширенный scope отклоняются`, () => {
    for (const [object, field, value] of [
      ['row', 'rev', 10],
      ['row', 'queueGeneration', 8],
      ['row', 'project', 'other'],
      ['row', 'kind', 'feature'],
      ['row', 'area', 'agents'],
      ['row', 'workerMayTake', false],
      ['row', 'status', 'doing'],
      ['row', 'blockedReason', 'Зависимость'],
      ['task', 'attempts', [{ number: 1 }]],
      ['task', 'recovery', { session: 'synthetic' }],
      ['task', 'blockedReason', 'dependency'],
      ['task', 'trackerQueueHold', {}],
      ['task', 'cancelRequested', true],
      ['task', 'waitNetwork', true],
      ['task', 'notBefore', now + 1],
      ['task', 'status', 'running'],
      ['task', 'project', undefined],
    ]) {
      const input = fixture(id);
      input[object][field] = value;
      const result = check(input);
      assert.equal(result.ok, false, `${object}.${field}`);
    }
    for (const [field, value] of [
      ['requiredTools', ['read', 'edit', 'bash']],
      ['files', ['.env']],
      ['profile', 'ordinary-local-code-v1'],
      ['route', 'auto:default'],
    ]) {
      const input = fixture(id);
      input.project.ordinaryFree[field] = value;
      assert.deepEqual(check(input), { ok: false, reason: 'scope' }, field);
    }
    for (const [field, value] of [
      ['files', ['docs/other.md']],
      ['sourceCommit', 'b'.repeat(40)],
      ['expectedFile', 'another.md'],
    ]) {
      const input = fixture(id);
      input.project.ordinaryFree[field] = value;
      assert.deepEqual(check(input), { ok: false, reason: 'grant' }, field);
    }
    const missing = fixture(id);
    delete missing.project.ordinaryFree;
    assert.deepEqual(check(missing), { ok: false, reason: 'scope' });
  });
}

test('manual assignment сохраняется: pin каждого разрешает только его, устаревшее назначение не переносится', () => {
  for (const pin of ids)
    for (const candidate of ids) {
      const input = fixture(candidate);
      input.task.queueAssignment = { executorId: pin, queueGeneration: 7, revision: 1, requiresPilot: false };
      assert.equal(check(input).ok, pin === candidate);
      input.task.queueAssignment.queueGeneration = 6;
      assert.equal(check(input).ok, true);
      input.task.queueAssignment = { executorId: 'shared', queueGeneration: 7, requiresPilot: true };
      assert.deepEqual(check(input), { ok: false, reason: 'assignment' });
    }
});

test('существующий планировщик может выбрать каждый из двух синтетических допусков без закрепления очереди', async () => {
  const providers = ids.map((id, slot) => ({ name: id, slot }));
  const first = async (provider, excluded) => {
    const input = fixture(provider.name);
    return input.task.id !== excluded && check(input).ok ? { task: input.task } : null;
  };
  for (const available of [providers, [...providers].reverse(), [providers[0]], [providers[1]]]) {
    const plan = await planReadyDispatch(available, first);
    assert.equal(plan.length, 1);
    assert.equal(plan[0].provider.name, available[0].name);
  }
  const unknown = await planReadyDispatch(providers, async (provider) => {
    const input = fixture(provider.name);
    input.quota.unknown = true;
    return check(input).ok ? { task: input.task } : null;
  });
  assert.deepEqual(unknown, []);
});

test('входы не меняются, результат не заменяет ordinaryContract и не открывает настоящий NVIDIA runner', () => {
  const input = fixture('main');
  const before = structuredClone(input);
  const admission = check(input);
  assert.equal(admission.ok, true);
  assert.deepEqual(input, before);
  assert.throws(
    () =>
      ordinaryContract({
        ...input,
        slot: 'nvidia',
        attempt: { ordinaryAdmission: admission },
        key: 'synthetic-only-no-live-key',
      }),
    /точный защищённый допуск/,
  );
  assert.deepEqual(check(), { ok: false, reason: 'scope' });
  input.now = NaN;
  assert.deepEqual(check(input), { ok: false, reason: 'task' });
});

test('решение владельца NVIDIA не выдумывает остаток и сохраняет scope, grant и точный transport', () => {
  const input = fixture('main');
  input.executor.model = input.grant.model = 'nvidia/approved-model';
  input.config.nvidiaUnlimitedAdmission = { model: input.executor.model, transport: input.executor.transport };
  input.quota = null;
  const before = structuredClone(input);
  assert.deepEqual(check(input), {
    ok: true,
    executorId: 'main',
    model: input.executor.model,
    transport: input.executor.transport,
    scopeDigest: input.grant.scopeDigest,
    reserveTokens: 15000,
    budgetBasis: 'owner-unlimited',
    taskBudget: { tokens: 15000, timeMs: 300000 },
    expiresAt: input.grant.expiresAt,
  });
  assert.deepEqual(input, before);
  for (const [object, field, value] of [
    ['grant', 'expiresAt', now],
    ['grant', 'scopeDigest', '0'.repeat(64)],
    ['grant', 'trackerRev', 10],
    ['executor', 'busy', true],
    ['task', 'cancelRequested', true],
  ]) {
    const changed = structuredClone(input);
    changed[object][field] = value;
    assert.equal(check(changed).ok, false, `${object}.${field}`);
  }
  for (const policy of [
    null,
    { model: 'nvidia/other', transport: input.executor.transport },
    { model: input.executor.model, transport: 'other' },
  ]) {
    input.config.nvidiaUnlimitedAdmission = policy;
    assert.deepEqual(check(input), { ok: false, reason: 'quota' });
  }
  const free = fixture('freellmapi');
  free.config.nvidiaUnlimitedAdmission = before.config.nvidiaUnlimitedAdmission;
  free.quota = null;
  assert.deepEqual(check(free), { ok: false, reason: 'quota' });
  for (const policy of [
    true,
    {},
    [],
    { model: 'synthetic/main', transport: 'main' },
    { model: 'nvidia/model', transport: 'https://other' },
    { model: 'nvidia/model', transport: 'main', remainingTokens: 1 },
  ])
    assert.throws(() => validateNvidiaUnlimitedAdmission(policy));
  assert.equal(validateNvidiaUnlimitedAdmission(undefined), null);
});

test('bounded Free допускает отдельные exact profile routes, не расширяя legacy pilot', () => {
  const routes = ['auto:ocw-groq', 'auto:ocw-cloudflare', 'auto:ocw-ovh'];
  for (const route of routes) {
    const input = fixture('freellmapi');
    input.config.freellmapiModelAllowlist = [];
    input.config.boundedFreellmapiRoutes = routes;
    input.project.ordinaryFree.route = route;
    input.grant.scopeDigest = ordinaryScopeDigest(input.task.project, input.project.ordinaryFree);
    assert.equal(check(input).ok, true, route);
    input.project.ordinaryFree.route = 'auto:unapproved';
    assert.deepEqual(check(input), { ok: false, reason: 'scope' });
  }
  for (const routes of [
    true,
    ['auto:default'],
    ['auto:smart'],
    ['auto:ocw-groq', 'auto:ocw-groq'],
    ['groq/openai/gpt-oss-20b'],
    ['https://other'],
    ['auto:*'],
    Array.from({ length: 17 }, (_, i) => `auto:route-${i}`),
  ])
    assert.throws(() => validateBoundedFreellmapiRoutes(routes));
  assert.deepEqual(validateBoundedFreellmapiRoutes(undefined), []);
});

test('loadConfig принимает точные подготовленные политики, отвергает некорректные и не расширяет pilot', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-bounded-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const base = {
    token: 'fixture-only-1234567890123456789012345',
    stateDir: dir,
    agentHome: dir,
    environmentFile: path.join(dir, 'fixture.env'),
    projects: { demo: { repo: dir } },
  };
  const load = (fields = {}) => {
    fs.writeFileSync(file, JSON.stringify({ ...base, ...fields }));
    return loadConfig(file);
  };
  assert.equal(load().nvidiaUnlimitedAdmission, undefined);
  assert.equal(load().boundedFreellmapiRoutes, undefined);
  const fields = {
    nvidiaUnlimitedAdmission: { model: 'nvidia/approved-model', transport: 'approved-main' },
    boundedFreellmapiRoutes: ['auto:ocw-groq', 'auto:ocw-ovh'],
  };
  const config = load(fields);
  assert.deepEqual(config.nvidiaUnlimitedAdmission, fields.nvidiaUnlimitedAdmission);
  assert.deepEqual(config.boundedFreellmapiRoutes, fields.boundedFreellmapiRoutes);
  assert.deepEqual(config.freellmapiModelAllowlist, []);
  assert.throws(() => load({ freellmapiModelAllowlist: ['auto:ocw-ovh'] }), /freellmapiModelAllowlist/);
  assert.throws(() => load({ boundedFreellmapiRoutes: ['auto:default'] }), /boundedFreellmapiRoutes/);
  assert.throws(
    () => load({ nvidiaUnlimitedAdmission: { model: 'nvidia/', transport: 'approved-main' } }),
    /nvidiaUnlimitedAdmission/,
  );
  assert.throws(() => load({ nvidiaUnlimitedAdmission: true }), /nvidiaUnlimitedAdmission/);
  assert.deepEqual(
    load({ freellmapiTaskBudgetAdmission: { transport: 'approved-free', maxTaskTokens: 15000 } })
      .freellmapiTaskBudgetAdmission,
    { transport: 'approved-free', maxTaskTokens: 15000 },
  );
  for (const policy of [
    true,
    { transport: 'approved-free', maxTaskTokens: 15001 },
    { transport: 'other/url', maxTaskTokens: 15000 },
    { transport: 'approved-free', maxTaskTokens: 0 },
  ])
    assert.throws(() => load({ freellmapiTaskBudgetAdmission: policy }), /freellmapiTaskBudgetAdmission/);
});

test('подготовленный bounded route не получает readiness из старого cache и не требует генерацию', () => {
  const profile = fixture('freellmapi').project.ordinaryFree;
  profile.route = 'auto:ocw-ovh';
  const worker = Object.assign(Object.create(Worker.prototype), {
    config: { boundedFreellmapiRoutes: [profile.route] },
    ordinaryRouteState: () => {
      throw new Error('Подготовка не читает secret и не проверяет модель');
    },
    dispatchProbes: new Map([['ordinary-free:auto:ocw-ovh:old-proof', { value: true, at: Date.now() }]]),
  });
  assert.equal(worker.ordinaryRouteAutoProbeAllowed(profile), false);
  assert.equal(worker.ordinaryRouteReady(profile), false);
  assert.equal(worker.ordinaryRouteAutoProbeAllowed({ ...profile, route: 'auto:ocworker-free' }), true);
  assert.equal(worker.ordinaryRouteAutoProbeAllowed({ ...profile, profile: 'ordinary-local-code-v1' }), true);
});

test('решение владельца Free допускает неизвестный upstream остаток по полному бюджету bounded задачи', () => {
  const input = fixture('freellmapi');
  input.project.ordinaryFree.route = 'auto:ocw-groq';
  input.config.boundedFreellmapiRoutes = ['auto:ocw-groq'];
  input.config.freellmapiModelAllowlist = [];
  input.config.freellmapiTaskBudgetAdmission = { transport: input.executor.transport, maxTaskTokens: 15000 };
  input.executor.model = input.grant.model = 'freellmapi/auto:ocw-groq';
  input.grant.scopeDigest = ordinaryScopeDigest(input.task.project, input.project.ordinaryFree);
  input.quota = null;
  const before = structuredClone(input);
  assert.deepEqual(check(input), {
    ok: true,
    executorId: 'freellmapi',
    model: input.executor.model,
    transport: input.executor.transport,
    scopeDigest: input.grant.scopeDigest,
    reserveTokens: 15000,
    taskBudget: { tokens: 15000, timeMs: 300000 },
    budgetBasis: 'owner-task-budget',
    expiresAt: input.grant.expiresAt,
  });
  assert.deepEqual(input, before);
  for (const [object, field, value] of [
    ['grant', 'scopeDigest', '0'.repeat(64)],
    ['grant', 'expiresAt', now],
    ['executor', 'busy', true],
    ['task', 'cancelRequested', true],
  ]) {
    const changed = structuredClone(input);
    changed[object][field] = value;
    assert.equal(check(changed).ok, false);
  }
  for (const change of [{ maxTaskTokens: 14999 }, { transport: 'other' }]) {
    const changed = structuredClone(input);
    Object.assign(changed.config.freellmapiTaskBudgetAdmission, change);
    assert.deepEqual(check(changed), { ok: false, reason: 'quota' });
    changed.quota = { ...fixture('freellmapi').quota, model: changed.executor.model };
    assert.deepEqual(
      check(changed),
      { ok: false, reason: 'quota' },
      'known quota does not bypass configured hard policy',
    );
  }
  const wrong = structuredClone(input);
  wrong.executor.model = wrong.grant.model = 'freellmapi/auto:other';
  assert.deepEqual(check(wrong), { ok: false, reason: 'quota' });
  const absent = structuredClone(input);
  delete absent.config.freellmapiTaskBudgetAdmission;
  assert.deepEqual(check(absent), { ok: false, reason: 'quota' });
});

test('Оба исполнителя допускают один NVIDIA без настройки FreeLLMAPI, с разными grant', () => {
  for (const id of ids) {
    const input = fixture(id);
    input.config.freellmapiEnabled = false;
    delete input.config.freellmapiModelAllowlist;
    input.project.ordinaryFree.route = null;
    input.grant.scopeDigest = ordinaryScopeDigest(input.task.project, input.project.ordinaryFree);
    input.grant.model = input.executor.model = 'nvidia/approved';
    input.grant.transport = input.executor.transport = 'opencode';
    input.config.nvidiaUnlimitedAdmission = { model: input.executor.model, transport: 'opencode' };
    input.quota = null;
    assert.equal(check(input).budgetBasis, 'owner-unlimited');
    input.grant.executorId = id === 'main' ? 'freellmapi' : 'main';
    assert.equal(check(input).ok, false);
  }
});

import { planPool } from '../supervised-plan.mjs';
test('До выдачи допуска общая очередь выбирает первого свободного на одном NVIDIA', () => {
  const { config, project, task, row } = fixture('main');
  const route = { model: 'nvidia/fixture', transport: 'opencode' };
  project.ordinaryFree.route = null;
  Object.assign(config, { projects: { fixture: project }, nvidiaUnlimitedAdmission: route, freellmapiEnabled: false });
  const ready = ['freellmapi', 'main'].map((id) => ({ id, ...route, enabled: true, ready: true, busy: false }));
  const args = {
    tasks: [task, { ...task, id: 'queue-2', devId: 985 }],
    rows: [row, { ...row, id: 985 }],
    ready,
    config,
    now,
    expiresAt: now + 60000,
    allowed: [984, 985],
  };
  const run = () => planPool(args).map(({ grant: g }) => [g.devId, g.executorId]);
  assert.deepEqual(run(), [
    [984, 'freellmapi'],
    [985, 'main'],
  ]);
  ready[0].busy = true;
  assert.deepEqual(run(), [[984, 'main']]);
  ready[0].busy = false;
  task.queueAssignment = { queueGeneration: 7, executorId: 'main' };
  assert.deepEqual(run(), [
    [984, 'main'],
    [985, 'freellmapi'],
  ]);
  row.blockedReason = 'Зависимость';
  assert.deepEqual(run(), [[985, 'freellmapi']]);
  args.rows[1].queueGeneration++;
  assert.deepEqual(run(), []);
});
