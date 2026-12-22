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
import { loadConfig } from '../config.mjs';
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
    if (!worker.stopping) await worker.shutdown();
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
  if (change.memory) {
    Object.assign(worker.config, {
      idleTimeoutMs: 3600000,
      memoryIdleTimeoutMs: 300000,
      memoryIdleAutoResume: Object.hasOwn(change, 'memoryOptIn') ? change.memoryOptIn : true,
      timeoutMs: 7200000,
      minAvailableMiB: 3072,
      settleMs: 1000,
      retryBaseMs: 5000,
      retryMaxMs: 30000,
    });
    worker.sample = { mode: 'pressure', availableMiB: 4096, memoryPsi: 15 };
    fs.writeFileSync(path.join(dir, 'agent-started'), '1');
    const heartbeat = path.join(dir, 'heartbeat');
    fs.writeFileSync(heartbeat, '');
    const old = new Date(Date.now() - 360000);
    fs.utimesSync(heartbeat, old, old);
    fs.unlinkSync(path.join(dir, 'result.json'));
    let active = true;
    Object.assign(worker.executor, {
      inspect: async () =>
        active
          ? {
              LoadState: 'loaded',
              ActiveState: 'active',
              SubState: 'running',
              MainPID: '123',
              MemoryCurrent: '1000000',
            }
          : { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', MainPID: '0' },
      mode: async () => {},
      stop: async () => {
        active = false;
        if (change.vanished) throw new Error('unit уже выгружен');
      },
      runnerPresence: async () => change.presence ?? false,
    });
    const timer = setInterval(() => {
      const request = path.join(dir, 'memory-stop.request');
      if (!fs.existsSync(request)) return;
      clearInterval(timer);
      fs.writeFileSync(
        path.join(dir, 'result.json'),
        JSON.stringify({
          ...result,
          resumeable: false,
          retryable: false,
          stageEvidence: { stage: 'model' },
          memoryStop: change.stale ? 'old' : fs.readFileSync(request, 'utf8'),
        }),
      );
    }, 10);
    t.after(() => clearInterval(timer));
    await worker.reconcile(read());
    assert.equal(active, false);
  } else await worker.reconcile(read());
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

test('сокращённый idle не возвращает неоднозначную попытку в трекер', async (t) => {
  for (const change of [
    { stale: true },
    { result: { toolUsed: true } },
    { generation: 8 },
    { result: { completionKind: 'handoff' } },
  ])
    await t.test(JSON.stringify(change), async (t) => {
      const { worker, read, writes, id } = await interrupted(t, { memory: true, ...change });
      assert.equal(read().status, 'failed');
      assert.equal(read().recovery, null);
      assert.equal(worker.store.attemptResult(id, 1).result.interruption.nextAction, 'manual-session-review');
      assert.notEqual(read().trackerOutcome, 'release');
      await worker.flushTracker();
      assert.deepEqual(writes, []);
    });
});

test('memory-idle допускает только исходное продолжение после backoff и устойчивого восстановления', async (t) => {
  const { worker, read, writes, id, git, worktree } = await interrupted(t, { memory: true, vanished: true });
  assert.equal(read().status, 'blocked');
  assert.equal(read().recovery.sessionId, 'ses_original');
  assert.equal(read().retryCount, 1);
  assert.ok(read().notBefore > Date.now());
  const starts = [];
  worker.instanceFor = () => ({
    start: async (task) => {
      starts.push(task.recovery);
      return { ok: true };
    },
  });
  worker.reserveTaskQuota = async () => null;
  await worker.launch(read());
  worker.sample.mode = 'normal';
  worker.normalSince = Date.now() - 2000;
  await worker.launch(read());
  assert.deepEqual(starts, []);
  worker.store.update(id, { notBefore: Date.now() - 1 });
  await worker.launch(read());
  assert.deepEqual(starts, [read().recovery]);
  assert.equal(git('-C', worktree, 'show', ':draft'), 'staged');
  assert.equal(fs.readFileSync(path.join(worktree, 'draft'), 'utf8'), 'unstaged');
  assert.equal(fs.readFileSync(path.join(worktree, 'new'), 'utf8'), 'untracked');
  assert.deepEqual(writes, []);
});

test('после потери контроллера слот остаётся занят до доказанного ухода процессов', async (t) => {
  const { worker, read, id, writes } = await interrupted(t, { memory: true, presence: true });
  assert.equal(read().status, 'running');
  assert.equal(worker.store.attemptResult(id, 1), null);
  for (const presence of [null, false]) {
    const attempts = read().attempts;
    delete attempts[0].systemdObservation;
    worker.store.update(id, { attempts });
    worker.executor.runnerPresence = () => presence;
    worker.requestMemoryStop = () => assert.fail('повтор запроса после перезапуска');
    await worker.reconcile(read());
    assert.equal(read().status, presence === null ? 'running' : 'failed');
  }
  assert.equal(read().recovery, null);
  assert.notEqual(read().trackerOutcome, 'release');
  await worker.flushTracker();
  assert.deepEqual(writes, []);
});

for (const damaged of [false, true]) {
  test(
    (damaged ? 'потеря признака: ' : '') +
      'сбой единственного продолжения до запуска модели не даёт начать заново или снять задачу',
    async (t) => {
      const { worker, read, id, writes } = await interrupted(t, { memory: true });
      assert.equal(read().result.reason, 'memory-idle');
      const first = read().attempts[0];
      const dir = path.join(first.dir, 'next');
      fs.mkdirSync(dir);
      const attempt = {
        number: 2,
        dir,
        unit: 'next',
        startedAt: Date.now() - 50,
        activeMs: 50,
        provider: first.provider,
        model: first.model,
        recovery: read().recovery,
        branch: first.branch,
        worktree: first.worktree,
      };
      fs.writeFileSync(
        path.join(dir, 'result.json'),
        JSON.stringify({
          ok: false,
          agentStarted: false,
          toolUsed: false,
          retryable: true,
          dependencyBlocked: true,
          error: 'ответ потерян',
          finishedAt: Date.now(),
        }),
      );
      if (damaged) {
        delete attempt.recovery.memoryIdle;
        delete first.memoryIdle;
      }
      worker.store.update(id, { status: 'running', attempts: [first, attempt], recovery: null });
      await worker.reconcile(read());
      assert.equal(read().status, 'failed');
      assert.equal(read().recovery, null);
      assert.equal(read().retryCount, 1);
      assert.notEqual(read().trackerOutcome, 'release');
      await worker.flushTracker();
      assert.deepEqual(writes, []);
    },
  );

  test(
    (damaged ? 'потеря признака: ' : '') + 'таймаут активного продолжения по памяти не возвращает задачу в «Надо»',
    async (t) => {
      const { worker, read, id, writes } = await interrupted(t, { memory: true });
      const first = read().attempts[0];
      const dir = path.join(first.dir, 'next-timeout');
      fs.mkdirSync(dir);
      const attempt = {
        number: 2,
        dir,
        unit: 'next',
        startedAt: Date.now() - 50,
        activeMs: worker.config.timeoutMs + 1,
        provider: first.provider,
        model: first.model,
        recovery: read().recovery,
        branch: first.branch,
        worktree: first.worktree,
      };
      if (damaged) {
        delete attempt.recovery.memoryIdle;
        delete first.memoryIdle;
      }
      worker.store.update(id, { status: 'running', attempts: [first, attempt], recovery: null });
      worker.sample.mode = 'normal';
      let stops = 0;
      worker.executor.inspect = async () => ({
        LoadState: 'loaded',
        ActiveState: 'active',
        SubState: 'running',
        MainPID: '123',
        MemoryCurrent: '1000000',
      });
      worker.executor.stop = async () => {
        stops++;
      };
      await worker.reconcile(read());
      assert.equal(stops, 1);
      assert.equal(read().status, 'failed');
      assert.equal(read().recovery, null);
      assert.equal(read().retryCount, 1);
      assert.notEqual(read().trackerOutcome, 'release');
      await worker.flushTracker();
      assert.deepEqual(writes, []);
    },
  );
}
test('потеря привязки memory-idle не превращает продолжение в сетевое', async (t) => {
  for (const field of ['recovery', 'attempt', 'both', 'source', 'note', 'evidence', 'binding']) {
    await t.test(field, async (t) => {
      const { worker, read, writes, id } = await interrupted(t, { memory: true });
      const { recovery, attempts, automaticResumeFrom } = read();
      assert.equal(recovery.memoryIdle, true);
      if (field === 'recovery' || field === 'both') delete recovery.memoryIdle;
      if (field === 'attempt' || field === 'both') delete attempts[0].memoryIdle;
      if (field === 'note') recovery.note = 'false-blocker';
      if (field === 'evidence') attempts[0].memoryIdle.limitMs++;
      worker.store.update(id, {
        recovery: field === 'binding' ? null : recovery,
        attempts,
        automaticResumeFrom: field === 'source' || field === 'binding' ? null : automaticResumeFrom,
        notBefore: Date.now() - 1,
      });
      worker.sample.mode = 'normal';
      worker.normalSince = Date.now() - 2000;
      worker.reserveTaskQuota = async () => assert.fail('резерв без привязки');
      worker.instanceFor = () => assert.fail('старт без привязки');
      await worker.launch(read());
      assert.equal(read().status, 'failed');
      assert.equal(read().recovery, null);
      assert.notEqual(read().trackerOutcome, 'release');
      await worker.flushTracker();
      assert.deepEqual(writes, []);
    });
  }
});

test('обновление и перезапуск не включают memory-idle без явного boolean opt-in', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-memory-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const base = {
    token: 'fixture-only-1234567890123456789012345',
    stateDir: dir,
    agentHome: dir,
    environmentFile: path.join(dir, 'fixture.env'),
    projects: { demo: { repo: dir } },
  };
  fs.writeFileSync(file, JSON.stringify(base));
  assert.equal(loadConfig(file).memoryIdleAutoResume, false);
  assert.equal(loadConfig(file).memoryIdleAutoResume, false);
  for (const value of [null, 'true', 1, {}, []]) {
    fs.writeFileSync(file, JSON.stringify({ ...base, memoryIdleAutoResume: value }));
    assert.throws(() => loadConfig(file), /memoryIdleAutoResume: boolean/);
  }
  fs.writeFileSync(file, JSON.stringify({ ...base, memoryIdleAutoResume: true }));
  assert.equal(loadConfig(file).memoryIdleAutoResume, true);
  fs.writeFileSync(file, JSON.stringify({ ...base, memoryIdleAutoResumeTypo: true }));
  assert.equal(loadConfig(file).memoryIdleAutoResume, false);
});

test('выключенный или недостоверный opt-in сохраняет прежний отказ по idle без запроса продолжения', async (t) => {
  for (const value of [undefined, false, null, 'true', 1, {}]) {
    await t.test(String(value), async (t) => {
      const { worker, read, id, worktree } = await interrupted(t, { memory: true, memoryOptIn: value });
      assert.equal(read().status, 'failed');
      assert.equal(read().recovery ?? null, null);
      assert.equal(read().retryCount ?? 0, 0);
      assert.equal(worker.store.attemptResult(id, 1).result.interruption.nextAction, 'manual-session-review');
      assert.equal(read().attempts[0].memoryIdle, undefined);
      assert.equal(fs.existsSync(path.join(read().attempts[0].dir, 'memory-stop.request')), false);
      assert.equal(fs.readFileSync(path.join(worktree, 'draft'), 'utf8'), 'unstaged');
      assert.equal(fs.readFileSync(path.join(worktree, 'new'), 'utf8'), 'untracked');
    });
  }
});

test('выключение opt-in после перезапуска запрещает сохранённое продолжение', async (t) => {
  for (const value of [undefined, false, 'true', 'lost-markers-off', 'lost-markers-on']) {
    await t.test(String(value), async (t) => {
      const { worker, read } = await interrupted(t, { memory: true });
      assert.equal(read().status, 'blocked');
      const id = read().id;
      worker.store.update(id, { notBefore: 0 });
      if (String(value).startsWith('lost-markers-')) {
        const attempts = read().attempts;
        delete attempts[0].memoryIdle;
        worker.store.update(id, { recovery: null, automaticResumeFrom: null, attempts });
      }
      await worker.shutdown();
      const memoryIdleAutoResume = value === 'lost-markers-on' ? true : value === 'lost-markers-off' ? false : value;
      const restarted = new Worker({ ...worker.config, memoryIdleAutoResume }, worker.executor);
      try {
        restarted.tracker = worker.tracker;
        restarted.sample = { mode: 'normal' };
        restarted.normalSince = Date.now() - 2000;
        restarted.instanceFor = () => assert.fail('выключенный opt-in запрещает запуск');
        await restarted.launch(restarted.store.get(id));
        assert.equal(restarted.store.get(id).status, 'failed');
        assert.equal(restarted.store.get(id).recovery, null);
      } finally {
        await restarted.shutdown();
      }
    });
  }
});

test('ручной retry после memory-idle отклоняется до трекера и восстановления файлов', async (t) => {
  for (const resume of [false, true]) {
    for (const force of [false, true]) {
      await t.test(JSON.stringify({ resume, force }), async (t) => {
        const { worker, read, id, worktree } = await interrupted(t, { memory: true });
        worker.store.update(id, { status: 'failed' });
        const before = read();
        worker.tracker = new Proxy(
          {},
          { get: (_, property) => (property === 'stop' ? undefined : assert.fail('трекер не должен вызываться')) },
        );
        await assert.rejects(worker.retry(id, { resume, force }), /Ручной повтор после memory-idle/);
        assert.deepEqual(read(), before);
        assert.equal(fs.readFileSync(path.join(worktree, 'draft'), 'utf8'), 'unstaged');
        assert.equal(fs.readFileSync(path.join(worktree, 'new'), 'utf8'), 'untracked');
      });
    }
  }
});
