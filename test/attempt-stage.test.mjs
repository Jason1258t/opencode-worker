import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyAttemptStage } from '../attempt-stage.mjs';

test('a lost or ambiguous claim response is not a read-side or definite denial', () => {
  for (const status of [null, 408, 429, 502]) {
    assert.deepEqual(classifyAttemptStage('tracker-claim', { operation: 'tracker POST', status }), {
      stage: 'tracker-claim',
      claimOutcomeUncertain: true,
    });
  }
  for (const status of [401, 403, 409, 422])
    assert.deepEqual(classifyAttemptStage('tracker-claim', { operation: 'tracker POST', status }), {
      stage: 'tracker-claim',
    });
  assert.deepEqual(classifyAttemptStage('tracker-read', { operation: 'tracker GET' }), { stage: 'tracker-read' });
  assert.deepEqual(classifyAttemptStage('model', { operation: 'tracker POST' }), { stage: 'model' });
  assert.deepEqual(classifyAttemptStage('raw external content', null), { stage: 'unknown' });
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from '../worker.mjs';
import { run } from '../process.mjs';

async function interrupted(t, change = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-identity-')));
  const repo = path.join(dir, 'repo'),
    worktree = path.join(dir, 'tree');
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init', '-b', 'main', repo);
  git(
    '-C',
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-m',
    'base',
  );
  git('-C', repo, 'worktree', 'add', '-b', 'assigned', worktree);
  const worker = new Worker(
    {
      stateDir: dir,
      agentHome: dir,
      opencode: 'fixture-list',
      provider: 'nvidia',
      model: 'nvidia/test',
      projects: { demo: { repo } },
      agentName: 'fixture',
      maxAttempts: 3,
      pollMs: 25,
    },
    {
      async inspect() {
        return { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', MainPID: 0, Result: 'failed' };
      },
    },
  );
  const original = run.getImplementation();
  let lists = 0;
  run.setImplementation(async (cmd, args, opt) => {
    if (cmd === 'git') return original(cmd, args, opt);
    assert.equal(cmd, 'fixture-list');
    assert.deepEqual(args.slice(0, 2), ['session', 'list']);
    lists++;
    return { stdout: JSON.stringify([{ id: 'ses_original', directory: worktree }]) };
  });
  t.after(async () => {
    run.setImplementation(original);
    await worker.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  worker.workspaceHygiene = async () => ({});
  worker.networkUp = async () => change.online === true;
  const writes = [];
  worker.tracker = {
    request: async () => ({ task: { status: 'doing' } }),
    release: () => writes.push('release'),
    note: () => writes.push('note'),
  };
  const row = worker.store.add('demo', 'Dev-задача #1058', null, 7);
  const id = row.id;
  const attempt = {
    number: 1,
    unit: 'fixture',
    dir,
    worktree,
    branch: 'assigned',
    startedAt: Date.now() - 50,
    activeMs: 50,
    provider: 'nvidia',
    model: 'nvidia/test',
  };
  const sessionId = 'ses_original';
  const result = {
    ok: false,
    agentStarted: true,
    resumeable: true,
    retryable: true,
    toolUsed: false,
    sessionId,
    network: { operation: 'model', cause: { code: 'ENETUNREACH', message: 'ENETUNREACH' } },
    provenance: { queueId: id, queueGeneration: 7, attemptNumber: 1, rootSessionId: sessionId },
    finishedAt: Date.now(),
    ...change.result,
  };
  worker.store.update(id, { status: 'running', attempts: [attempt], queueGeneration: change.generation ?? 7 });
  fs.writeFileSync(path.join(dir, 'base.txt'), git('-C', repo, 'rev-parse', 'main'));
  fs.writeFileSync(path.join(dir, 'input.json'), JSON.stringify({ provider: attempt.provider }));
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({ rootSessionId: change.root ?? sessionId }));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
  fs.writeFileSync(path.join(worktree, 'draft'), 'staged');
  git('-C', worktree, 'add', 'draft');
  fs.writeFileSync(path.join(worktree, 'draft'), 'unstaged');
  fs.writeFileSync(path.join(worktree, 'new'), 'untracked');
  const read = () => worker.store.get(id);
  await worker.reconcile(read());
  return { worker, git, worktree, read, id, lists, writes };
}

test('контрольный release виден через очередь исходящих и тестовый трекер', async (t) => {
  const { worker, read, writes } = await interrupted(t, { generation: 8 });
  worker.trackOutcome(read(), true, { dropped: true });
  assert.equal(read().trackerOutcome, 'release');
  await worker.flushTracker();
  assert.deepEqual(writes, ['release']);
  assert.equal(read().trackerOutcome, 'done');
});

test('неясная сессия, поколение или передача работы исключают повтор после возврата сети', async (t) => {
  for (const change of [
    { generation: 8 },
    { root: 'ses_other' },
    { result: { completionKind: 'handoff' } },
    { result: { result: 'Остаток работы вынесен в задачу #818.' } },
    { result: { falseBlocker: true, toolUsed: true } },
  ]) {
    await t.test(JSON.stringify(change), async (t) => {
      const { read, lists, worker, writes } = await interrupted(t, change);
      assert.notEqual(read().trackerOutcome, 'release');
      await worker.flushTracker();
      assert.deepEqual(writes, []);
      assert.equal(lists, 0);
      assert.equal(read().status, 'failed');
      assert.equal(read().waitNetwork, false);
      assert.equal(read().recovery, null);
      assert.equal(read().retryCount, 0);
    });
  }
});

test('перед повторным запуском контроллер сверяет прежнюю сессию, Git и свидетельства выпуска', async (t) => {
  for (const reason of ['branch', 'generation', 'intent', 'receipt', 'session', 'legacy', 'missing', 'quota']) {
    await t.test(reason, async (t) => {
      const { worker, git, worktree, read, id, lists } = await interrupted(t);
      assert.equal(lists, 1);
      assert.equal(read().recovery.sessionId, 'ses_original');
      assert.equal(read().recovery.generation, 7);
      await worker.verifyScheduledRecovery(read());
      const released = [];
      worker.instanceFor = () => ({ start: () => assert.fail('запуск запрещён') });
      worker.store.releaseQuota = (id) => released.push(id);
      if (reason === 'missing') worker.store.update(id, { recovery: null });
      if (reason === 'quota')
        worker.reserveTaskQuota = async () => {
          worker.store.finalizeAttempt(id, 0, { outcome: 'completed' });
          worker.store.recordAttemptReleaseIntent(id, 0, { ref: 'refs/heads/main' });
          return { id: 'quota' };
        };
      if (reason === 'branch') git('-C', worktree, 'switch', '-c', 'foreign');
      if (reason === 'generation') worker.store.update(id, { queueGeneration: 8 });
      if (reason === 'session') worker.store.update(id, { recovery: { ...read().recovery, sessionId: 'ses_other' } });
      if (reason === 'legacy') worker.store.update(id, { recovery: { ...read().recovery, queueId: undefined } });
      if (reason === 'intent' || reason === 'receipt') {
        worker.store.finalizeAttempt(id, 0, { outcome: 'completed' });
        worker.store.recordAttemptReleaseIntent(id, 0, { ref: 'refs/heads/main' });
        if (reason === 'receipt') worker.store.recordAttemptRelease(id, 0, { delivery: 'deploy-unknown' });
      }
      await worker.launch(read());
      assert.deepEqual(released, reason === 'quota' ? ['quota'] : []);
      assert.equal(read().status, 'failed');
      assert.equal(read().attempts.length, 1);
      assert.equal(read().recovery, null);
      assert.equal(git('-C', worktree, 'show', ':draft'), 'staged');
      assert.equal(fs.readFileSync(path.join(worktree, 'draft'), 'utf8'), 'unstaged');
      assert.equal(fs.readFileSync(path.join(worktree, 'new'), 'utf8'), 'untracked');
    });
  }
});

test('после резерва разрешён только запуск исходного продолжения без смены поколения', async (t) => {
  for (const changed of [true, false])
    await t.test(changed ? 'смена' : 'совпадение', async (t) => {
      const { worker, id, read } = await interrupted(t);
      const starts = [],
        releases = [];
      worker.instanceFor = () => ({
        start: async (task) => {
          starts.push(task.recovery);
          return { ok: true };
        },
      });
      worker.reserveTaskQuota = async () => {
        if (changed) worker.store.update(id, { queueGeneration: 8 });
        return { id: 'quota' };
      };
      worker.store.releaseQuota = (id) => releases.push(id);
      const saved = read().recovery;
      await worker.launch(read());
      assert.deepEqual(starts, changed ? [] : [saved]);
      assert.deepEqual(releases, changed ? ['quota'] : []);
      assert.equal(read().queueGeneration, changed ? 8 : 7);
    });
});

test('при доступной сети потеря записи продолжения не разрешает новый запуск', async (t) => {
  for (const field of ['note', 'recovery'])
    await t.test(field, async (t) => {
      const { worker, id, read, writes } = await interrupted(t, { online: true });
      assert.equal(read().status, 'pending');
      assert.equal(read().waitNetwork, false);
      worker.store.update(id, { recovery: field === 'note' ? { ...read().recovery, note: null } : null });
      worker.instanceFor = () => assert.fail('свежий старт запрещён');
      await worker.launch(read());
      assert.notEqual(read().trackerOutcome, 'release');
      await worker.flushTracker();
      assert.equal(read().status, 'failed');
      assert.deepEqual(writes, []);
    });
});
