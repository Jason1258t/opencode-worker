import { createHash, randomUUID } from 'node:crypto';
import { Scheduler } from '../scheduler.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { prepareMain } from '../workspaces.mjs';
import { hasUnknownBaseChanges, recordedProjectWorktrees } from '../registered-worktrees.mjs';

test('a fresh clone keeps #954 intact and admits #955 only with exact controller and Git provenance', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-tree-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base');
  const pkg = { name: 'exact-worktree-fixture', version: '1.0.0' };
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(
    path.join(repo, 'package-lock.json'),
    JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }),
  );
  git('add', 'base.txt', 'package.json', 'package-lock.json');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base');
  const id = 'f3cd0662-01f8-43f1-99fa-c1159d318f3b';
  const branch = 'feat/ocw-954-f3cd0662-3';
  const child = '.claude/worktrees/ocw-f3cd066201f843f199fac1159d318f3b-3';
  const worktree = path.join(repo, child);
  const knownRow = { project: 'opencode-worker', devId: 954, id, attempts: [{ number: 3, branch, worktree }] };
  const approvals = recordedProjectWorktrees([knownRow], 'opencode-worker', repo);
  git('worktree', 'add', '-b', branch, worktree);
  assert.match(git('status', '--porcelain', '--untracked-files=all'), /ocw-f3cd/);
  assert.equal(await hasUnknownBaseChanges(repo, approvals), false);
  await prepareMain(repo, process.env, { recordedWorktrees: approvals });
  assert.equal(await hasUnknownBaseChanges(repo, []), true);
  await assert.rejects(prepareMain(repo, process.env), /npm ci оставил изменения/);
  assert.equal(await hasUnknownBaseChanges(repo, recordedProjectWorktrees([knownRow], 'other', repo)), true);
  fs.writeFileSync(path.join(worktree, 'base.txt'), 'retained changes');
  assert.equal(await hasUnknownBaseChanges(repo, approvals), false);
  assert.equal(fs.readFileSync(path.join(worktree, 'base.txt'), 'utf8'), 'retained changes');
  fs.writeFileSync(path.join(repo, child + '-nearby'), 'unrelated');
  assert.equal(await hasUnknownBaseChanges(repo, approvals), true);
  await assert.rejects(prepareMain(repo, process.env, { recordedWorktrees: approvals }), /npm ci оставил изменения/);
  fs.rmSync(path.join(repo, child + '-nearby'));
  fs.writeFileSync(path.join(repo, 'base.txt'), 'staged');
  git('add', 'base.txt');
  assert.equal(await hasUnknownBaseChanges(repo, approvals), true);
  git('restore', '--staged', '--worktree', 'base.txt');
  const relocated = path.join(repo, '.claude', 'relocated');
  fs.renameSync(worktree, relocated);
  fs.symlinkSync(relocated, worktree);
  assert.equal(await hasUnknownBaseChanges(repo, approvals), true);
});

const weekly = { command: 'node', args: ['scripts/workspaces.mjs', '--json'], everyMs: 604800000 };

function registry(t) {
  const stateDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'audit 994-')));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const projects = {},
    tasks = [];
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  function project(name) {
    const repo = path.join(stateDir, name);
    fs.mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    git(repo, 'commit', '--allow-empty', '-m', 'base');
    projects[name] = { repo };
    return repo;
  }
  function tree(name, status = 'completed') {
    const repo = projects[name].repo;
    const id = randomUUID(),
      short = id.replaceAll('-', '');
    const branch = 'feat/ocw-994-' + short.slice(0, 8) + '-1';
    const worktree = path.join(repo, '.claude/worktrees/ocw-' + short + '-1');
    git(repo, 'worktree', 'add', '-b', branch, worktree);
    tasks.push({ id, devId: 994, project: name, status, attempts: [{ number: 1, worktree, branch }] });
    return worktree;
  }
  return { config: { stateDir, projects }, tasks, git, project, tree };
}

test('один еженедельный обход реестра сохраняет деревья и изолирует ошибки Git', async (t) => {
  const { config, tasks, git, project, tree } = registry(t);
  const repo = project('first');
  const merged = tree('first');
  const active = tree('first', 'running');
  const resume = tree('first', 'failed');
  const dirty = tree('first');
  fs.writeFileSync(path.join(dirty, 'new.txt'), 'не удалять');
  const unmerged = tree('first');
  git(unmerged, 'commit', '--allow-empty', '-m', 'local');
  git(repo, 'worktree', 'lock', tree('first'));
  git(repo, 'worktree', 'add', '--detach', path.join(config.stateDir, 'external'));
  config.projects.alias = { repo };
  const broken = project('broken');
  git(broken, 'branch', '-m', 'other');
  project('last');
  tree('last');
  const snapshot = () => [
    git(repo, 'show-ref'),
    git(repo, 'worktree', 'list', '--porcelain'),
    ...[merged, active, resume, dirty, unmerged].map((dir) =>
      fs.readFileSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim()),
    ),
  ];
  const before = snapshot();
  const scheduler = new Scheduler(config, () => tasks);
  const job = scheduler.add({
    ...weekly,
    cwd: repo,
    args: ['scripts/workspaces.mjs', '--apply', '--remote', '--json'],
  });
  config.weeklyWorkspaceAuditJobId = job.id;
  const restart = new Scheduler(config, () => tasks);
  await Promise.all([restart.runDue(), restart.runDue()]);
  const reloaded = new Scheduler(config, () => tasks);
  await reloaded.runDue();
  assert.equal(reloaded.jobs.length, 1);
  const result = reloaded.get(job.id);
  assert.equal(result.runs, 1);
  assert.equal(result.status, 'scheduled');
  assert.equal(result.runAt >= result.lastRunAt + weekly.everyMs, true);
  assert.equal(result.lastResult.code, 1);
  assert.deepEqual(result.lastResult.audit, {
    dryRun: true,
    complete: false,
    projects: [
      { project: 'first', counts: { cleanMerged: 1, active: 1, resumable: 1, dirty: 1, unmerged: 1, protected: 2 } },
      { project: 'alias', aliasOf: 'first' },
      { project: 'broken', error: 'unavailable' },
      { project: 'last', counts: { cleanMerged: 1 } },
    ],
  });
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.readFileSync(path.join(dirty, 'new.txt'), 'utf8'), 'не удалять');
  assert.ok(!JSON.stringify(result.lastResult).includes(repo));
});

test('аудит не добавляет расписание, отказывает при дубликате и не запускает исходный скрипт', async (t) => {
  const { config, project } = registry(t);
  const repo = project('one');
  const scheduler = new Scheduler(config, () => []);
  await scheduler.runDue();
  assert.equal(scheduler.jobs.length, 0);
  const job = scheduler.add({ ...weekly, cwd: repo });
  config.weeklyWorkspaceAuditJobId = job.id;
  const duplicate = scheduler.add({ ...weekly, cwd: repo, at: Date.now() });
  await scheduler.runDue();
  assert.match(job.lastError, /одно известное/);
  assert.match(duplicate.lastError, /одно известное/);
  scheduler.cancel(duplicate.id);
  job.runAt = Date.now();
  await scheduler.runDue();
  assert.equal(job.lastResult.code, 0);
  assert.equal(job.lastResult.audit.complete, true);
});

test('недоступная история попыток и неизвестное задание не дают ложного успеха', async (t) => {
  const { config, project } = registry(t);
  const repo = project('one');
  const scheduler = new Scheduler(config, () => {
    throw new Error('закрытые сведения');
  });
  const job = scheduler.add({ ...weekly, cwd: repo });
  config.weeklyWorkspaceAuditJobId = 'wrong-id';
  await scheduler.runDue();
  assert.match(job.lastError, /одно известное/);
  config.weeklyWorkspaceAuditJobId = job.id;
  job.runAt = Date.now();
  await scheduler.runDue();
  assert.match(job.lastError, /Состояние попыток недоступно/);
  assert.doesNotMatch(JSON.stringify(job), /закрытые сведения/);
});

test('аудит не исполняет фильтр Git и сохраняет неизвестное дерево', async (t) => {
  const { config, project, tree, git, tasks } = registry(t);
  const repo = project('one');
  tree('one');
  git(repo, 'config', 'filter.local.clean', 'exit 1');
  git(repo, 'worktree', 'add', '-b', 'other', path.join(repo, '.claude/worktrees/other'));
  const scheduler = new Scheduler(config, () => tasks);
  const job = scheduler.add({ ...weekly, cwd: repo });
  config.weeklyWorkspaceAuditJobId = job.id;
  await scheduler.runDue();
  assert.deepEqual(job.lastResult.audit.projects[0].counts, { protected: 2 });
});

test('отключение и смена ID до первого запуска, после отчёта и после ошибки не возвращают --apply', async (t) => {
  const { config, project } = registry(t);
  const repo = project('one');
  fs.mkdirSync(path.join(repo, 'scripts'));
  fs.writeFileSync(
    path.join(repo, 'scripts/workspaces.mjs'),
    "import fs from 'node:fs'; fs.writeFileSync('called','marker');",
  );
  const setup = new Scheduler(config, () => []);
  const job = setup.add({ ...weekly, cwd: repo, args: ['scripts/workspaces.mjs', '--apply', '--remote', '--json'] });
  const file = path.join(config.stateDir, 'schedule.json');
  const schedule = fs.readFileSync(file);
  config.weeklyWorkspaceAuditJobId = job.id;
  new Scheduler(config, () => []);
  assert.deepEqual(fs.readFileSync(file), schedule);
  for (const id of [undefined, job.id, 'wrong-id', null, job.id, '']) {
    config.weeklyWorkspaceAuditJobId = id;
    const restarted = new Scheduler(config, () => []);
    const current = restarted.get(job.id);
    current.runAt = Date.now();
    await restarted.runDue();
    assert.equal(fs.existsSync(path.join(repo, 'called')), false);
    if (id === job.id) assert.equal(current.lastResult.audit.complete, true);
    else assert.match(current.lastError, /задани/);
    assert.deepEqual(current.args, job.args);
  }
});

test('альтернативный путь и другой исполняемый файл Node не обходят проверку дубликатов', async (t) => {
  const { config, project } = registry(t);
  const repo = project('one');
  const scheduler = new Scheduler(config, () => []);
  const job = scheduler.add({ ...weekly, cwd: repo });
  config.weeklyWorkspaceAuditJobId = job.id;
  const alias = scheduler.add({
    ...weekly,
    command: '/usr/bin/nodejs',
    args: ['./scripts//workspaces.mjs', '--apply', '--remote', '--json'],
    cwd: repo,
  });
  await scheduler.runDue();
  for (const entry of [job, alias]) assert.match(entry.lastError, /одно известное/);
});

test('подмодуль с собственным фильтром защищён без рекурсивного status', async (t) => {
  const { config, project, tree, git, tasks } = registry(t);
  const repo = project('one');
  const source = project('child');
  fs.writeFileSync(path.join(source, 'data'), 'base');
  fs.writeFileSync(path.join(source, '.gitattributes'), 'data filter=local\n');
  git(source, 'add', '.');
  git(source, 'commit', '-m', 'data');
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'sub');
  git(repo, 'commit', '-am', 'sub');
  const dir = tree('one');
  git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init');
  const sub = path.join(dir, 'sub');
  git(sub, 'config', 'filter.local.clean', 'touch FILTER_CALLED && cat');
  fs.writeFileSync(path.join(sub, 'data'), 'modified');
  const scheduler = new Scheduler(config, () => tasks);
  const job = scheduler.add({ ...weekly, cwd: repo });
  config.weeklyWorkspaceAuditJobId = job.id;
  await scheduler.runDue();
  assert.equal(fs.existsSync(path.join(sub, 'FILTER_CALLED')), false);
  assert.deepEqual(job.lastResult.audit.projects[0].counts, { protected: 1 });
});

test('скрытые изменения и игнорируемые данные не входят в чистые влитые деревья', async (t) => {
  const { config, tasks, git, project, tree } = registry(t);
  const repo = project('hidden');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'scratch/\n');
  fs.writeFileSync(path.join(repo, 'tracked'), 'original');
  git(repo, 'add', '.gitignore', 'tracked');
  git(repo, 'commit', '-m', 'base files');
  const ignored = tree('hidden'),
    skipped = tree('hidden'),
    assumed = tree('hidden');
  fs.mkdirSync(path.join(ignored, 'scratch'));
  const hidden = path.join(ignored, 'scratch', 'local-only');
  fs.writeFileSync(hidden, 'keep');
  for (const [dir, flag] of [
    [skipped, '--skip-worktree'],
    [assumed, '--assume-unchanged'],
  ]) {
    git(dir, 'update-index', flag, 'tracked');
    fs.writeFileSync(path.join(dir, 'tracked'), 'changed');
  }
  const clean = tree('hidden');
  const roots = [ignored, skipped, assumed, clean];
  const snapshot = () =>
    roots.map((dir) => fs.readFileSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim()));
  for (const dir of roots) assert.equal(git(dir, '--no-optional-locks', 'status', '--porcelain=v1'), '');
  const before = snapshot();
  const scheduler = new Scheduler(config, () => tasks);
  const job = scheduler.add({ ...weekly, cwd: repo });
  config.weeklyWorkspaceAuditJobId = job.id;
  await scheduler.runDue();
  const { audit } = scheduler.get(job.id).lastResult;
  assert.equal(audit.complete, true);
  assert.deepEqual(audit.projects, [{ project: 'hidden', counts: { cleanMerged: 1, protected: 2, dirty: 1 } }]);
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.readFileSync(hidden, 'utf8'), 'keep');
  for (const dir of [skipped, assumed]) assert.equal(fs.readFileSync(path.join(dir, 'tracked'), 'utf8'), 'changed');
  assert.ok(!JSON.stringify(audit).includes('local-only'));
});

test('предупреждение Git при нулевом коде не подтверждает чистоту и не блокирует соседний проект', async (t) => {
  const { config, tasks, git, project, tree } = registry(t);
  const repo = project('warning');
  tree('warning');
  const loop = path.join(repo, '.git', 'ignore-loop');
  fs.symlinkSync('ignore-loop', loop);
  git(repo, 'config', 'core.excludesFile', loop);
  project('healthy');
  tree('healthy');
  const scheduler = new Scheduler(config, () => tasks);
  const job = scheduler.add({ ...weekly, cwd: repo });
  config.weeklyWorkspaceAuditJobId = job.id;
  await scheduler.runDue();
  const result = scheduler.get(job.id).lastResult;
  assert.equal(result.audit.complete, false);
  assert.deepEqual(result.audit.projects, [
    { project: 'warning', counts: { unavailable: 1 } },
    { project: 'healthy', counts: { cleanMerged: 1 } },
  ]);
  assert.ok(!JSON.stringify(result).includes('ignore-loop'));
});

import { Store } from '../store.mjs';
import { createWorktreeQuarantine } from '../workspace-quarantine.mjs';

function completedFixture(t, delivery = 'pushed') {
  const { config, git, project } = registry(t);
  const repo = project('demo');
  const vault = path.join(config.stateDir, 'vault');
  fs.mkdirSync(vault, { mode: 0o700 });
  const store = new Store(path.join(config.stateDir, 'queue.sqlite'));
  t.after(() => store.close());
  const { id } = store.add('demo', 'Dev-задача #994', null, 7);
  const short = id.replaceAll('-', '');
  const branch = 'feat/ocw-994-' + short.slice(0, 8) + '-1';
  const source = path.join(repo, '.claude/worktrees/ocw-' + short + '-1');
  fs.writeFileSync(path.join(repo, 'tracked'), 'delivered');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'scratch/\n');
  git(repo, 'add', '.gitignore', 'tracked');
  git(repo, 'commit', '-m', 'delivered');
  git(repo, 'worktree', 'add', '-b', branch, source);
  const head = git(repo, 'rev-parse', 'HEAD').trim();
  const attempt = { number: 1, worktree: source, branch, outcome: 'completed' };
  store.update(id, { status: 'completed', attempts: [attempt] });
  store.finalizeAttempt(id, 1, {
    outcome: 'completed',
    result: { ok: true, branch, commits: [head], provenance: { queueId: id, queueGeneration: 7, attemptNumber: 1 } },
  });
  const origin = 'https://invalid.example/demo.git';
  git(repo, 'remote', 'add', 'origin', origin);
  store.recordAttemptReleaseIntent(id, 1, {
    project: 'demo',
    commit: head,
    ref: 'refs/heads/main',
    siteDeployRequested: false,
    originFingerprint: createHash('sha256')
      .update(repo + '\0' + origin)
      .digest('hex'),
  });
  store.recordAttemptRelease(id, 1, { ready: true, delivery, checks: 'passed', commit: head, ref: 'refs/heads/main' });
  const grants = new Map();
  const api = createWorktreeQuarantine({
    projects: config.projects,
    store,
    vault,
    consumeGrant: (request) => {
      const approved = grants.get(request.grantId);
      if (!approved) return false;
      grants.delete(request.grantId);
      assert.deepEqual(request, approved);
      return true;
    },
  });
  function grant(expected, archiveId) {
    const grantId = randomUUID().replaceAll('-', '');
    const request = {
      grantId,
      action: archiveId ? 'restore' : 'quarantine',
      plan: expected,
      ...(archiveId ? { archiveId } : {}),
    };
    grants.set(grantId, structuredClone(request));
    return { id, grantId, expected, action: request.action, archiveId };
  }
  return { id, git, repo, source, vault, store, attempt, api, grant, head };
}

test('отдельный допуск, восстановимый архив и обратимый перенос исходного дерева', async (t) => {
  const { id, git, repo, source, vault, store, api, grant, head } = completedFixture(t);
  const before = store.get(id);
  const refs = git(repo, 'show-ref');
  const plan = await api.plan(id);
  assert.deepEqual(fs.readdirSync(vault), []);
  const request = grant(plan);
  await assert.rejects(api.apply({ ...request, grantId: '0'.repeat(32) }));
  assert.deepEqual(fs.readdirSync(vault), []);
  const { archiveId, sha256 } = await api.apply(request);
  const dir = path.join(vault, archiveId);
  assert.match(sha256, /^[a-f0-9]{64}$/);
  assert.equal(git(path.join(dir, 'verified.git'), 'show', 'HEAD:tracked'), 'delivered');
  assert.equal(git(repo, 'show-ref'), refs);
  assert.equal(fs.existsSync(source), false);
  assert.equal(git(path.join(dir, 'tree'), 'rev-parse', 'HEAD').trim(), head);
  await assert.rejects(api.apply(request));
  const operationId = createHash('sha256').update(request.grantId).digest('hex');
  const held = await api.archiveReceipt(plan, 'quarantine', operationId);
  assert.equal(held.status, 'quarantined');
  assert.equal(held.sha256, sha256);
  assert.equal(held.queueId, id);
  await assert.rejects(api.archiveReceipt(plan, 'quarantine', 'a'.repeat(64)));
  const restore = grant(plan, archiveId);
  const receipt = await api.apply(restore);
  await assert.rejects(api.archiveReceipt(plan, 'quarantine', operationId));
  assert.equal(
    (await api.archiveReceipt(plan, 'restore', createHash('sha256').update(restore.grantId).digest('hex'))).status,
    'restored',
  );
  assert.equal(receipt.sha256, sha256);
  assert.equal(fs.readFileSync(path.join(source, 'tracked'), 'utf8'), 'delivered');
  assert.equal(git(repo, 'show-ref'), refs);
  assert.deepEqual(store.get(id), before);
});

test('без подтверждённой доставки перемещение невозможно', async (t) => {
  const { api, id } = completedFixture(t, 'deploy-unknown');
  await assert.rejects(api.plan(id));
});

test('изменение состояния после плана запрещает архив и перенос', async (t) => {
  for (const reason of ['active', 'resume', 'dirty', 'ignored', 'unmerged', 'locked', 'generation', 'busy']) {
    await t.test(reason, async (t) => {
      const { api, id, grant, git, repo, vault, source, store } = completedFixture(t);
      const plan = await api.plan(id);
      if (reason === 'active') store.update(id, { status: 'running' });
      if (reason === 'resume') store.update(id, { recovery: { worktree: source } });
      if (reason === 'dirty') fs.writeFileSync(path.join(source, 'tracked'), 'changed');
      if (reason === 'ignored') {
        fs.mkdirSync(path.join(source, 'scratch'));
        fs.writeFileSync(path.join(source, 'scratch', 'local'), 'keep');
      }
      if (reason === 'unmerged') git(source, 'commit', '--allow-empty', '-m', 'local');
      if (reason === 'locked') git(repo, 'worktree', 'lock', source);
      if (reason === 'generation') store.update(id, { queueGeneration: 8 });
      if (reason === 'busy') fs.mkdirSync(path.join(repo, '.git', 'ocw-main.lock'));
      await assert.rejects(api.apply(grant(plan)));
      assert.equal(fs.existsSync(source), true);
      assert.deepEqual(fs.readdirSync(vault), []);
    });
  }
});

test('сбой записи до переноса или после него сверяется по исходному номеру без повтора', async (t) => {
  for (const phase of ['manifest', 'changed', 'lock', 'done', 'restore', 'cancel', 'tamper']) {
    await t.test(phase, async (t) => {
      const { id, api, grant, store, vault, source, repo } = completedFixture(t);
      const plan = await api.plan(id);
      const dir = path.join(vault, plan.archiveId);
      const lock = path.join(repo, '.git', 'ocw-main.lock');
      const original = fs.openSync;
      const controller = new AbortController();
      let fault = false;
      const hook = t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
        if (typeof file === 'string' && file.startsWith(dir + path.sep) && flags === 'wx') {
          const name = path.basename(file);
          if (
            (phase === 'manifest' && name === 'manifest.json') ||
            (phase === 'done' && name.endsWith('.done')) ||
            (phase === 'restore' && name.startsWith('restore-') && name.endsWith('.intent'))
          ) {
            fault = true;
            throw Object.assign(new Error('нет места'), { code: 'ENOSPC' });
          }
          if (name.endsWith('.intent') && phase === 'cancel') {
            fault = true;
            controller.abort();
          }
          if (name.endsWith('.intent') && phase === 'tamper') {
            fault = true;
            fs.appendFileSync(path.join(dir, 'source.bundle'), 'corrupt');
          }
          if (name.endsWith('.intent') && phase === 'changed') {
            fault = true;
            fs.writeFileSync(path.join(source, 'late'), 'keep');
          }
          if (name.endsWith('.intent') && phase === 'lock') {
            fault = true;
            fs.renameSync(lock, lock + '.old');
            fs.mkdirSync(lock);
            fs.writeFileSync(path.join(lock, 'owner'), 'other');
          }
        }
        return original(file, flags, ...rest);
      });
      if (phase === 'restore') {
        await api.apply(grant(plan));
        await assert.rejects(api.apply(grant(plan, plan.archiveId)));
      } else await assert.rejects(api.apply(grant(plan), controller.signal));
      hook.mock.restore();
      assert.equal(fault, true);
      if (phase === 'lock') assert.equal(fs.readFileSync(path.join(lock, 'owner'), 'utf8'), 'other');
      if (phase === 'changed') assert.equal(fs.readFileSync(path.join(source, 'late'), 'utf8'), 'keep');
      if (['done', 'restore'].includes(phase)) {
        store.update(id, { notice: 'служебная запись' });
        assert.equal((await api.status(plan)).state, 'quarantined');
        await api.apply(grant(plan, plan.archiveId));
        assert.equal((await api.status(plan)).state, 'original');
      }
      assert.equal(fs.readFileSync(path.join(source, 'tracked'), 'utf8'), 'delivered');
    });
  }
});

test('откат не перезаписывает появившийся путь и отказывает при порче архива или правках в карантине', async (t) => {
  for (const reason of ['occupied', 'corrupt', 'modified', 'locked']) {
    await t.test(reason, async (t) => {
      const { id, api, grant, vault, source, git, repo } = completedFixture(t);
      const plan = await api.plan(id);
      const { archiveId } = await api.apply(grant(plan));
      const dir = path.join(vault, archiveId);
      const parked = path.join(dir, 'tree');
      if (reason === 'occupied') fs.writeFileSync(source, 'mine');
      if (reason === 'corrupt') fs.appendFileSync(path.join(dir, 'source.bundle'), 'corruption');
      if (reason === 'modified') fs.writeFileSync(path.join(parked, 'local'), 'keep');
      if (reason === 'locked') git(repo, 'worktree', 'lock', parked);
      await assert.rejects(api.apply(grant(plan, archiveId)));
      assert.equal(fs.existsSync(parked), true);
      if (reason === 'occupied') assert.equal(fs.readFileSync(source, 'utf8'), 'mine');
      if (reason === 'modified') assert.equal(fs.readFileSync(path.join(parked, 'local'), 'utf8'), 'keep');
    });
  }
});

test('уже влитый предок не заменяет точный результат попытки', async (t) => {
  const { id, git, source, api, vault } = completedFixture(t);
  git(source, 'reset', '--keep', 'HEAD~1');
  await assert.rejects(api.plan(id));
  assert.deepEqual(fs.readdirSync(vault), []);
});

import { withMainCloneLock } from '../workspaces.mjs';

test('при ENOSPC в начале захвата освобождается только собственный замок', async (t) => {
  for (const phase of ['open', 'partial', 'replaced']) {
    await t.test(phase, async (t) => {
      const { project } = registry(t);
      const repo = project('locked');
      const lock = path.join(repo, '.git', 'ocw-main.lock');
      const owner = path.join(lock, 'owner');
      let ownerFd;
      const open = fs.openSync,
        write = fs.writeFileSync;
      const full = () => {
        throw Object.assign(new Error('нет места'), { code: 'ENOSPC' });
      };
      const h1 = t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
        if (file !== owner || flags !== 'wx') return open(file, flags, ...rest);
        if (phase === 'open') full();
        ownerFd = open(file, flags, ...rest);
        return ownerFd;
      });
      const h2 = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
        if (typeof file !== 'number' || file !== ownerFd) return write(file, ...args);
        write(file, 'pid');
        if (phase === 'replaced') {
          fs.renameSync(owner, owner + '.old');
          write(owner, 'other');
        }
        full();
      });
      const options = { exactMain: true, timeoutMs: 0 };
      await assert.rejects(
        withMainCloneLock(repo, () => assert.fail('замок не получен'), options),
        { code: 'ENOSPC' },
      );
      h2.mock.restore();
      h1.mock.restore();
      if (phase === 'replaced') assert.equal(fs.readFileSync(owner, 'utf8'), 'other');
      else {
        assert.equal(fs.existsSync(lock), false);
        await withMainCloneLock(repo, (held) => held(), options);
        assert.equal(fs.existsSync(lock), false);
      }
    });
  }
});

test('merge-base с кодом 1 и диагностикой не доказывает невлитую ветку', async (t) => {
  const { config, tasks, project, tree } = registry(t);
  const repo = project('ambiguous');
  tree('ambiguous');
  project('healthy');
  tree('healthy');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-git-'));
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh
case "$7/$8" in
  */ambiguous/merge-base) echo "unverified-history" >&2; exit 1 ;;
esac
PATH=\${PATH#*:} exec git "$@"
`,
    { mode: 0o700 },
  );
  process.env.PATH = bin + path.delimiter + saved;
  const scheduler = new Scheduler(config, () => tasks);
  const job = scheduler.add({ ...weekly, cwd: repo });
  config.weeklyWorkspaceAuditJobId = job.id;
  await scheduler.runDue();
  const { audit } = scheduler.get(job.id).lastResult;
  assert.equal(audit.complete, false);
  assert.deepEqual(audit.projects, [
    { project: 'ambiguous', counts: { unavailable: 1 } },
    { project: 'healthy', counts: { cleanMerged: 1 } },
  ]);
  assert.ok(!JSON.stringify(audit).includes('unverified-history'));
});

test('после обрыва weekly сохраняет следующий срок без повтора и старого успеха', async (t) => {
  const { config, project } = registry(t);
  const repo = project('first');
  const setup = new Scheduler(config, () => []);
  const job = setup.add({ ...weekly, cwd: repo });
  const started = Date.now() - weekly.everyMs * 2 - 60000;
  config.weeklyWorkspaceAuditJobId = job.id;
  Object.assign(job, {
    status: 'running',
    runs: 3,
    lastRunAt: started,
    runAt: started - 500,
    lastResult: { code: 0, finishedAt: started - 1000, audit: { complete: true } },
  });
  setup.save();
  let called = false;
  const restarted = new Scheduler(config, () => {
    called = true;
    return [];
  });
  await restarted.runDue();
  const saved = restarted.get(job.id);
  assert.equal(saved.status, 'scheduled');
  assert.equal(saved.runAt, started + 3 * weekly.everyMs);
  assert.equal(saved.runs, 3);
  assert.equal(saved.lastResult.code, 1);
  assert.equal(saved.lastResult.audit, undefined);
  assert.equal(saved.lastResult.startedAt, started);
  assert.match(saved.lastError, /прервано/);
  assert.equal(called, false);
  assert.deepEqual(new Scheduler(config, () => []).list(), [saved]);
});

test('прерванные команды без однозначной привязки read-only не перезапускаются', async (t) => {
  for (const variant of ['apply', 'duplicate', 'other-id', 'no-id', 'bad-time', 'future', 'other-command', 'same-id']) {
    await t.test(variant, (t) => {
      const { config, project } = registry(t);
      const repo = project('first');
      const setup = new Scheduler(config, () => []);
      const job = setup.add({ ...weekly, cwd: repo });
      config.weeklyWorkspaceAuditJobId = job.id;
      Object.assign(job, { status: 'running', runs: 1, lastRunAt: Date.now() });
      if (variant === 'apply') job.args = ['scripts/workspaces.mjs', '--apply', '--remote', '--json'];
      if (variant === 'duplicate') setup.add({ ...weekly, cwd: repo });
      if (variant === 'same-id') setup.jobs.push({ ...job, status: 'cancelled' });
      if (variant === 'other-id') config.weeklyWorkspaceAuditJobId = 'sch-other';
      if (variant === 'no-id') delete config.weeklyWorkspaceAuditJobId;
      if (variant === 'bad-time') job.lastRunAt = null;
      if (variant === 'future') job.lastRunAt += 60000;
      if (variant === 'other-command') job.args = ['other.mjs', '--json'];
      setup.save();
      assert.equal(new Scheduler(config, () => []).get(job.id).status, 'failed');
    });
  }
});

import { weeklySnapshotJob } from '../weekly-workspace-audit.mjs';
import { workspaceTelemetry } from '../workspace-telemetry.mjs';
test('прямой Офис читает единственный внешний weekly и не запускает копию', async (t) => {
  const { config, project } = registry(t);
  const cwd = project('only');
  const id = 'sch-fixture';
  const scheduler = new Scheduler(config, () => assert.fail('повтор аудита'));
  const job = scheduler.add({ ...weekly, cwd });
  const source = {
    weeklyWorkspaceAuditJobId: id,
    stateDir: '/var/lib/ocworker/control',
    projects: { ...config.projects },
  };
  for (let i = 1; i < 19; i++) source.projects['repo' + i] = { repo: '/fixture/' + i };
  const rows = Object.keys(source.projects).map((project) => ({ project, counts: { dirty: 1 } }));
  const external = {
    ...job,
    id,
    lastResult: { finishedAt: 123, code: 0, audit: { complete: true, dryRun: true, projects: rows } },
  };
  const store = { version: 1, jobs: [external] };
  const read = (file) => (file === '/etc/ocw-direct/weekly.json' ? source : store);
  Object.assign(config, { strictDirectPanel: true, weeklyWorkspaceAuditJobId: id });
  const snapshot = () => weeklySnapshotJob(config, scheduler, read);
  assert.equal(snapshot(), null);
  assert.throws(() => scheduler.add({ ...weekly, cwd }), /таймер/);
  await scheduler.runDue();
  assert.match(job.lastError, /таймер/);
  scheduler.cancel(job.id);
  const before = JSON.stringify(store);
  const view = workspaceTelemetry({ job: snapshot(), jobId: id, tasks: [] });
  assert.equal(view.weekly.lastAudit.projectCount, 19);
  assert.equal(view.weekly.lastAudit.counts.dirty, 19);
  assert.equal(JSON.stringify(store), before);
  external.runAt++;
  assert.equal(snapshot().runAt, external.runAt);
  rows.pop();
  assert.equal(snapshot().lastResult, null);
  store.jobs.push({ ...external });
  assert.equal(snapshot(), null);
  store.jobs.pop();
  external.args = ['scripts/workspaces.mjs', '--apply', '--remote', '--json'];
  assert.equal(snapshot(), null);
  external.args = weekly.args;
  source.weeklyWorkspaceAuditJobId = 'sch-wrong';
  assert.equal(snapshot(), null);
  assert.equal(
    weeklySnapshotJob(config, scheduler, () => {
      throw Error('нет прав');
    }),
    null,
  );
});
