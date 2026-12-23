import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workspaceTelemetry } from '../workspace-telemetry.mjs';
const report = {
  phase: 'pre',
  at: 10,
  finding: 'unresolved-base',
  advisor: { nextAction: 'review-exact-owner-provenance', requiresGrant: true },
  secret: '/private/token',
};
const task = {
  id: 'queue-1',
  project: 'fixture',
  queueGeneration: 1,
  attempts: [
    {
      number: 1,
      workspaceHygienePre: report,
      result: { workspaceHygiene: { phase: 'post', at: 99, finding: 'clear' } },
    },
  ],
};
test('проекция разделяет trusted pre/post и не публикует runner report или секреты', () => {
  const p = workspaceTelemetry({
    tasks: [task],
    result: () => ({ result: { workspaceHygiene: { phase: 'post', at: 20, finding: 'clear', secret: 'token' } } }),
  });
  assert.equal(p.pre[0].observedAt, 10);
  assert.equal(p.post[0].observedAt, 20);
  assert.equal(p.consultation[0].requiresGrant, true);
  assert.ok(!JSON.stringify(p).includes('secret'));
  assert.equal(p.archive.status, 'unpublished');
  assert.equal(p.repair.status, 'unpublished');
  assert.equal(workspaceTelemetry({ tasks: [task], result: () => null }).post.length, 0);
});
test('unknown, отсутствие и bounded история не превращаются в успешный аудит', () => {
  const p = workspaceTelemetry({
    tasks: [{ ...task, attempts: [{ number: 1, workspaceHygienePre: { ...report, finding: 'token/path' } }] }],
    result: () => null,
  });
  assert.deepEqual(p.pre, []);
  assert.equal(p.weekly, null);
  const many = Array.from({ length: 1000 }, (_, i) => ({ ...task, id: 'q' + i }));
  assert.equal(workspaceTelemetry({ tasks: many, result: () => null }).pre.length, 20);
});
test('weekly публикует только exact bound job и не выдаёт manual report за lastResult', () => {
  const job = {
    id: 'sch-1',
    status: 'scheduled',
    everyMs: 1000,
    runAt: 2000,
    args: ['secret'],
    lastResult: { stdout: 'token', finishedAt: 123, code: 2 },
  };
  assert.equal(workspaceTelemetry({ tasks: [], result: () => null, jobId: 'sch-other', job }).weekly, null);
  const p = workspaceTelemetry({ tasks: [], result: () => null, jobId: 'sch-1', job });
  assert.equal(p.weekly.lastAudit, null);
  assert.ok(!JSON.stringify(p).includes('token'));
});

import { Store } from '../store.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
test('bounded recent results используют одно чтение без повторных attemptResult', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ocw-workspace-results-'));
  const store = new Store(path.join(root, 'queue.db'));
  try {
    const insert = store.db.prepare('INSERT INTO attempt_results VALUES (?,?,?,?,?,?)');
    for (let n = 1; n <= 60; n++)
      insert.run(
        'q',
        n,
        'completed',
        'completed',
        JSON.stringify({ workspaceHygiene: { phase: 'post', at: n, finding: 'clear' } }),
        n,
      );
    store.attemptResult = () => {
      throw Error('N+1 read');
    };
    const rows = store.recentWorkspaceReports(10000);
    assert.equal(rows.length, 40);
    assert.equal(rows[0].number, 60);
    assert.equal(rows.at(-1).number, 21);
    assert.equal(store.recentWorkspaceReports(1).length, 1);
    assert.equal(store.recentWorkspaceReports(NaN).length, 40);
    assert.equal(store.recentWorkspaceReports(-1).length, 1);
    assert.equal(rows[0].result.workspaceHygiene.at, 60);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM attempt_results').get().n, 60);
  } finally {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('проекция БД извлекает только bounded audit, исключая model text и повреждённые payload', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ocw-workspace-bound-'));
  const store = new Store(path.join(root, 'queue.db'));
  try {
    const insert = store.db.prepare('INSERT INTO attempt_results VALUES (?,?,?,?,?,?)');
    insert.run(
      'q',
      1,
      'completed',
      'completed',
      JSON.stringify({
        result: 'private'.repeat(200000),
        workspaceHygiene: { phase: 'post', at: 10, finding: 'clear' },
      }),
      1,
    );
    insert.run('q', 2, 'completed', 'completed', '{bad', 2);
    insert.run(
      'q',
      3,
      'completed',
      'completed',
      JSON.stringify({ workspaceHygiene: { secret: 'x'.repeat(17000) } }),
      3,
    );
    const rows = store.recentWorkspaceReports();
    assert.deepEqual(
      rows.map((r) => r.number),
      [3, 2, 1],
    );
    assert.equal(rows[0].result.workspaceHygiene, null);
    assert.equal(rows[1].result.workspaceHygiene, null);
    assert.equal(rows[2].result.workspaceHygiene.at, 10);
    assert.ok(!JSON.stringify(rows).includes('private'));
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM attempt_results').get().n, 3);
  } finally {
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test('counts строки и неизвестные категории дают unknown без материализации строки', () => {
  const base = {
    id: 'sch-1',
    status: 'scheduled',
    everyMs: 1000,
    runAt: 2000,
    lastResult: { finishedAt: 123, code: 0 },
  };
  for (const counts of ['x'.repeat(100000), { unknown: 1 }, Array(100).fill(1)]) {
    const p = workspaceTelemetry({
      tasks: [{ ...task, attempts: [null] }],
      result: () => null,
      jobId: 'sch-1',
      job: { ...base, lastResult: { ...base.lastResult, audit: { complete: true, projects: [{ counts }] } } },
    });
    assert.equal(p.weekly.lastRunStatus, 'partial');
    assert.equal(p.weekly.lastAudit.unknownCounts, true);
  }
});

import { captureWorkspacePre } from '../workspace-telemetry.mjs';
test('pre capture сохраняет конкурентные markers и отвергает новую generation', async () => {
  let current = { ...task, status: 'running', attempts: [{ number: 1, unit: 'u', dir: 'd' }] };
  const original = structuredClone(current);
  const store = { get: () => current, update: (_id, patch) => (current = { ...current, ...patch }) };
  let release;
  const barrier = new Promise((r) => (release = r));
  const pending = (async () => {
    await barrier;
    return captureWorkspacePre(store, original, original.attempts[0], report);
  })();
  current.attempts[0].memoryIdle = { kind: 'keep' };
  release();
  await pending;
  assert.equal(current.attempts[0].memoryIdle.kind, 'keep');
  assert.equal(current.attempts[0].workspaceHygienePre.queueGeneration, 1);
  current.queueGeneration = 2;
  assert.equal(captureWorkspacePre(store, original, original.attempts[0], report), null);
});
test('историческая generation и bounded selection не берутся из очереди', () => {
  const latest = {
    ...task,
    queueGeneration: 9,
    attempts: [{ number: 1, startedAt: 99999, workspaceHygienePre: { ...report, at: 99999, queueGeneration: 2 } }],
  };
  const rest = Array.from({ length: 101 }, (_, i) => ({ ...task, id: 'old' + i, createdAt: i }));
  const p = workspaceTelemetry({
    tasks: [latest, ...rest],
    result: () => ({
      result: {
        workspaceHygiene: { phase: 'post', at: 10, finding: 'clear' },
        provenance: { queueId: 'wrong', attemptNumber: 1, queueGeneration: 9 },
      },
    }),
  });
  assert.equal(p.pre[0].queueId, task.id);
  assert.equal(p.pre[0].queueGeneration, 2);
  assert.equal(p.post.find((r) => r.queueId === task.id)?.queueGeneration, null);
});
test('native sparse counts и alias допустимы, missing и truncation неизвестны', () => {
  const project = { project: 'real', counts: {} };
  const job = { id: 'sch', status: 'scheduled', everyMs: 1, runAt: 2, lastResult: { finishedAt: 5, code: 0 } };
  const run = (projects) =>
    workspaceTelemetry({
      tasks: [],
      result: () => null,
      jobId: 'sch',
      job: { ...job, lastResult: { ...job.lastResult, audit: { dryRun: true, complete: true, projects } } },
    }).weekly;
  assert.equal(run([project, { project: 'alias', aliasOf: 'real' }]).lastRunStatus, 'succeeded');
  for (const rows of [
    [{ project: 'missing' }],
    [{ project: 'alias', aliasOf: 'bad' }],
    Array.from({ length: 10001 }, () => project),
  ])
    assert.equal(run(rows).lastRunStatus, 'partial');
});

import { projectReceipt } from '../workspace-receipts.mjs';
test('Квитанции не переносят текст, пути и секреты, требуют источник и точную схему', () => {
  const r = {
    source: 'repair-owner',
    status: 'applied',
    tool: 'fixture',
    sha256: 'a'.repeat(64),
    operationId: 'b'.repeat(32),
    observedAt: 123,
  };
  assert.deepEqual(projectReceipt('repair', { ...r, secret: 'token', reason: '/private' }), r);
  for (const bad of [
    { source: 'archive-owner' },
    { tool: '../token' },
    { status: 'ok' },
    { sha256: null },
    { observedAt: 0 },
  ])
    assert.throws(() => projectReceipt('repair', { ...r, ...bad }));
  assert.throws(() => projectReceipt('archive', r));
});
