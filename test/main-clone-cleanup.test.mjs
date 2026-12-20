import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planMainCloneCleanup, applyMainCloneCleanup, observeOwnedMainFile } from '../main-clone-cleanup.mjs';
import { exportAttempt } from '../artifacts.mjs';
import { withMainCloneLock } from '../workspaces.mjs';

const git = (repo, ...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const hash = (content) => createHash('sha256').update(content).digest('hex');
const original = 'canonical source\n';
const trace = 'older served bytes\n';
const newPath = 'generated.txt';
const tracked = 'src/file.txt';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-owned-cleanup-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const bare = path.join(root, 'bare');
  const repo = path.join(root, 'repo');
  const logs = path.join(root, 'run');
  fs.mkdirSync(logs);
  git(root, 'init', '--bare', '--initial-branch=main', 'bare');
  git(root, 'clone', '--', bare, repo);
  git(repo, 'config', 'user.email', 'fixtures@example.invalid');
  git(repo, 'config', 'user.name', 'Fixture');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, tracked), original);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.claude/worktrees/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'push', 'origin', 'main');
  const worktree = path.join(repo, '.claude/worktrees/ocw-fixture-1');
  git(repo, 'worktree', 'add', '-b', 'feat/ocw-fixture-1', worktree, 'HEAD');
  fs.writeFileSync(path.join(worktree, tracked), trace);
  fs.writeFileSync(path.join(worktree, newPath), trace);
  git(worktree, 'add', '.');
  git(worktree, 'commit', '-m', 'fixture trace');
  fs.writeFileSync(path.join(repo, tracked), trace);
  fs.writeFileSync(path.join(repo, newPath), trace);
  const manifest = {
    version: 1,
    repo,
    worktree,
    baseHead: git(repo, 'rev-parse', 'HEAD'),
    sourceCommit: git(worktree, 'rev-parse', 'HEAD'),
    sourceTree: git(worktree, 'rev-parse', 'HEAD^{tree}'),
    files: [tracked, newPath].map((file) => observeOwnedMainFile(repo, file)),
  };
  return {
    root,
    repo,
    worktree,
    logs,
    manifest,
    plan: () => planMainCloneCleanup(repo, manifest),
    apply: (plan) => withMainCloneLock(repo, () => applyMainCloneCleanup(repo, manifest, plan, logs)),
    file: (file) => path.join(repo, file),
  };
}

test('точный след восстанавливается после сухого плана; индекс, HEAD и архив подтверждены', async (t) => {
  const f = fixture(t);
  const index = fs.readFileSync(f.file('.git/index'));
  const plan = f.plan();
  assert.equal(plan.files, 2);
  assert.deepEqual(fs.readdirSync(f.logs), []);
  assert.equal(fs.readFileSync(f.file(tracked), 'utf8'), trace);
  assert.equal(fs.readFileSync(f.file(newPath), 'utf8'), trace);
  assert.deepEqual(fs.readFileSync(f.file('.git/index')), index);
  assert.throws(() => applyMainCloneCleanup(f.repo, f.manifest, plan, f.logs));
  assert.equal(await f.apply(plan), 2);
  assert.equal(git(f.repo, 'status', '--porcelain'), '');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.manifest.baseHead);
  assert.equal(fs.readFileSync(f.file(tracked), 'utf8'), original);
  assert.equal(fs.existsSync(f.file(newPath)), false);
  assert.equal(fs.readFileSync(path.join(f.logs, fs.readdirSync(f.logs)[0], '0.before'), 'utf8'), trace);
  const archive = path.join(f.logs, fs.readdirSync(f.logs)[0]);
  const seal = JSON.parse(fs.readFileSync(path.join(archive, 'quarantine-manifest.json'), 'utf8'));
  assert.equal(seal.state, 'prepared');
  assert.equal(seal.files.length, 2);
  assert.equal(fs.statSync(archive).mode & 0o777, 0o700);
  for (const item of seal.files) {
    const backup = path.join(archive, item.backupName);
    assert.equal(hash(fs.readFileSync(backup)), item.sha256);
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(archive, 'quarantine-completed.json'))).state, 'applied');
  fs.writeFileSync(path.join(f.logs, 'result.json'), '{}');
  const tarball = path.join(f.root, 'public-attempt.tgz');
  await exportAttempt(f.logs, tarball, { includeArchive: true });
  const members = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' });
  assert.match(members, /result\.json/);
  assert.doesNotMatch(members, /owned-main-|quarantine-manifest|\.before/);
  assert.equal(await f.apply(f.plan()), 0);
});

test('чужие tracked/untracked, новый fingerprint и staged не приводят к частичной записи', async (t) => {
  const f = fixture(t);
  const initial = f.plan();
  fs.writeFileSync(f.file('mine.txt'), 'unrelated owner content');
  await assert.rejects(f.apply(initial));
  assert.equal(fs.readFileSync(f.file('mine.txt'), 'utf8'), 'unrelated owner content');
  fs.unlinkSync(f.file('mine.txt'));
  fs.writeFileSync(f.file(tracked), 'user changed tracked');
  assert.throws(f.plan, /отпечаток/);
  assert.equal(fs.readFileSync(f.file(newPath), 'utf8'), trace);
  fs.writeFileSync(f.file(tracked), trace);
  git(f.repo, 'add', tracked);
  await assert.rejects(f.apply(initial));
  assert.equal(git(f.repo, 'show', ':' + tracked), trace.trim());
  assert.equal(fs.readFileSync(f.file(tracked), 'utf8'), trace);
  assert.deepEqual(fs.readdirSync(f.logs), []);
});

test('другой HEAD/tree, подмена worktree, index.lock и имена вне клона отклоняются', (t) => {
  const f = fixture(t);
  const plan = f.plan();
  assert.throws(() => planMainCloneCleanup(f.repo, { ...f.manifest, sourceTree: 'a'.repeat(40) }));
  assert.throws(() => planMainCloneCleanup(f.repo, { ...f.manifest, baseHead: f.manifest.sourceCommit }));
  assert.throws(() => planMainCloneCleanup(f.repo, { ...f.manifest, worktree: f.root }));
  assert.throws(() =>
    planMainCloneCleanup(f.repo, {
      ...f.manifest,
      files: [...f.manifest.files, { path: '../outside', sha256: hash(trace) }],
    }),
  );
  fs.writeFileSync(f.file('.git/index.lock'), '');
  assert.throws(f.plan);
  assert.equal(fs.readFileSync(f.file(newPath), 'utf8'), trace);
  assert.equal(plan.files, 2);
});

test('symlink, symlink-родитель, hardlink и отдельный Git-корень не трогаются', async (t) => {
  const f = fixture(t);
  const safe = f.plan();
  const outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'file.txt'), trace);
  fs.unlinkSync(f.file(newPath));
  fs.symlinkSync(path.join(outside, 'file.txt'), f.file(newPath));
  await assert.rejects(f.apply(safe));
  assert.equal(fs.lstatSync(f.file(newPath)).isSymbolicLink(), true);
  fs.unlinkSync(f.file(newPath));
  fs.linkSync(path.join(outside, 'file.txt'), f.file(newPath));
  await assert.rejects(f.apply(safe));
  assert.equal(fs.readFileSync(path.join(outside, 'file.txt'), 'utf8'), trace);
  fs.unlinkSync(f.file(newPath));
  fs.writeFileSync(f.file(newPath), trace);
  fs.renameSync(f.file('src'), f.file('src-local'));
  fs.symlinkSync(outside, f.file('src'));
  await assert.rejects(f.apply(safe));
  assert.equal(fs.readFileSync(path.join(outside, 'file.txt'), 'utf8'), trace);
  fs.unlinkSync(f.file('src'));
  fs.renameSync(f.file('src-local'), f.file('src'));
  git(f.file('src'), 'init');
  await assert.rejects(f.apply(safe));
  assert.equal(fs.readFileSync(f.file(tracked), 'utf8'), trace);
  assert.deepEqual(fs.readdirSync(f.logs), []);
});

test('последующая правка предка или повторная запись прежних байтов отменяют старый план', async (t) => {
  const f = fixture(t);
  const plan = f.plan();
  fs.renameSync(f.file(tracked), f.file('src/hidden.txt'));
  fs.copyFileSync(f.file('src/hidden.txt'), f.file(tracked));
  fs.unlinkSync(f.file('src/hidden.txt'));
  await assert.rejects(f.apply(plan), /отпечаток|состояние изменилось/);
  assert.equal(fs.readFileSync(f.file(tracked), 'utf8'), trace);
  assert.deepEqual(fs.readdirSync(f.logs), []);
});

test('fresh proof permits restrictive regular-file permissions and leaves legacy manifests valid', async (t) => {
  const f = fixture(t);
  const legacy = { ...f.manifest, files: f.manifest.files.map(({ permissions: _permissions, ...row }) => row) };
  assert.equal(planMainCloneCleanup(f.repo, legacy).files, 2);
  fs.chmodSync(f.file(tracked), 0o600);
  f.manifest.files[0] = observeOwnedMainFile(f.repo, tracked);
  assert.equal(f.manifest.files[0].permissions, 0o600);
  assert.throws(() => planMainCloneCleanup(f.repo, legacy), /отпечаток/);
  const plan = f.plan();
  assert.equal(await f.apply(plan), 2);
  assert.equal(fs.readFileSync(f.file(tracked), 'utf8'), original);
  assert.equal(fs.statSync(f.file(tracked)).mode & 0o777, 0o600);
  const archive = path.join(f.logs, fs.readdirSync(f.logs)[0]);
  const backup = JSON.parse(fs.readFileSync(path.join(archive, 'quarantine-manifest.json'), 'utf8'));
  assert.equal(backup.files.find((entry) => entry.path === tracked).mode, 0o600);
});

test('matching proof never accepts added access, changed executable bits or stale chmod', async (t) => {
  const f = fixture(t);
  for (const mode of [0o664, 0o744]) {
    fs.chmodSync(f.file(tracked), mode);
    f.manifest.files[0] = observeOwnedMainFile(f.repo, tracked);
    assert.throws(f.plan, /отпечаток|манифест/);
  }
  fs.chmodSync(f.file(tracked), 0o4644);
  const observed = observeOwnedMainFile(f.repo, tracked);
  // Some sandboxes strip special bits during chmod; test rejection of the manifest regardless.
  f.manifest.files[0] = { ...observed, permissions: 0o4644 };
  assert.throws(f.plan, /манифест/);
  fs.chmodSync(f.file(tracked), 0o640);
  f.manifest.files[0] = observeOwnedMainFile(f.repo, tracked);
  const plan = f.plan();
  fs.chmodSync(f.file(tracked), 0o600);
  await assert.rejects(f.apply(plan), /отпечаток/);
  assert.equal(fs.readFileSync(f.file(tracked), 'utf8'), trace);
  assert.deepEqual(fs.readdirSync(f.logs), []);
});

test('failure to seal the full private backup does not alter any original file or index', async (t) => {
  const f = fixture(t);
  const plan = f.plan();
  const originalOpen = fs.openSync;
  const index = fs.readFileSync(f.file('.git/index'));
  const mock = t.mock.method(fs, 'openSync', (...args) => {
    if (typeof args[0] === 'string' && args[0].endsWith('/quarantine-manifest.json'))
      throw new Error('injected seal failure');
    return originalOpen(...args);
  });
  await assert.rejects(f.apply(plan), /injected seal failure/);
  mock.mock.restore();
  assert.equal(fs.readFileSync(f.file(newPath), 'utf8'), trace);
  assert.equal(fs.readFileSync(f.file(tracked), 'utf8'), trace);
  assert.deepEqual(fs.readFileSync(f.file('.git/index')), index);
  const archive = path.join(f.logs, fs.readdirSync(f.logs)[0]);
  assert.equal(fs.existsSync(path.join(archive, 'quarantine-completed.json')), false);
});
