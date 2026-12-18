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
  const pkg = { name: 'exact-worktree-fixture', version: '1.0.0' };
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(
    path.join(repo, 'package-lock.json'),
    JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }),
  );
  git('add', 'base.txt', 'package.json', 'package-lock.json');
  assert.equal(await hasUnknownBaseChanges(repo, approvals), true);
  git('restore', '--staged', '--worktree', 'base.txt');
  const relocated = path.join(repo, '.claude', 'relocated');
  fs.renameSync(worktree, relocated);
  fs.symlinkSync(relocated, worktree);
  assert.equal(await hasUnknownBaseChanges(repo, approvals), true);
});
