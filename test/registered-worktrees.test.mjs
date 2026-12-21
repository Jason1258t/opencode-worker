import { randomUUID } from 'node:crypto';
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
