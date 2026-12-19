import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from '../worker.mjs';
import { automaticReleaseOwnsDelivery } from '../project-profiles.mjs';

const git = (repo, ...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-release-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const bare = path.join(temp, 'origin.git');
  const repo = path.join(temp, 'working');
  const worktree = path.join(temp, 'attempt');
  git(temp, 'init', '--bare', '--initial-branch=main', bare);
  git(temp, 'init', '--initial-branch=main', repo);
  git(repo, 'config', 'user.email', 'fixture@example.com');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'commit', '--allow-empty', '-m', 'base');
  git(repo, 'push', 'origin', 'main');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-b', 'attempt', worktree, 'main');
  git(worktree, 'commit', '--allow-empty', '-m', 'change 1');
  git(worktree, 'commit', '--allow-empty', '-m', 'change 2');
  const commits = git(worktree, 'log', '--format=%H', 'main..HEAD').split('\n');
  const project = { repo, profile: 'preparation' };
  const ctx = Object.assign(Object.create(Worker.prototype), { config: { projects: { example: project } } });
  ctx.serialRelease = async (fn) => fn();
  const task = { id: 'fixture', project: 'example' };
  const attempt = { number: 5, worktree, branch: 'attempt' };
  const release = () => ctx.releaseStage({ task, attempt, result: { ok: true, commits } });
  return { repo, bare, worktree, commits, release, base, project, ctx };
}

test('removed worktree: independently confirms both exact ancestor commits without claiming checks or deploy', async (t) => {
  const { repo, bare, worktree, release, project } = fixture(t);
  project.profile = 'site';
  project.autoDeploySite = true;
  git(repo, 'merge', '--no-ff', 'attempt', '-m', 'manual ship');
  git(repo, 'push', 'origin', 'main');
  const head = git(bare, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'remove', worktree);
  const receipt = await release();
  assert.equal(receipt.delivery, 'git-confirmed');
  assert.equal(receipt.checks, 'not-run');
  assert.equal(receipt.ready, false);
  assert.equal(receipt.commit, head);
  assert.equal(git(bare, 'rev-parse', 'HEAD'), head);
});

test('removed worktree: local objects without remote ancestry do not count as delivered', async (t) => {
  const { repo, bare, worktree, release, base, commits } = fixture(t);
  git(repo, 'push', 'origin', `${commits[1]}:refs/heads/main`);
  git(repo, 'worktree', 'remove', worktree);
  const receipt = await release();
  assert.equal(receipt.delivery, 'blocked');
  assert.match(receipt.reason, /не все коммиты/);
  assert.equal(git(bare, 'rev-parse', 'HEAD'), commits[1]);
  assert.notEqual(git(bare, 'rev-parse', 'HEAD'), base);
});

test('removed worktree: unreachable remote cannot imply absence or delivery', async (t) => {
  const { repo, worktree, release, base } = fixture(t);
  git(repo, 'worktree', 'remove', worktree);
  git(repo, 'remote', 'set-url', 'origin', path.join(repo, 'missing-origin'));
  const receipt = await release();
  assert.equal(receipt.delivery, 'blocked');
  assert.match(receipt.reason, /не удалось подтвердить/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
});

test('existing worktree uses the ordinary pre-release path and honors push opt-out', async (t) => {
  const { bare, release, base, ctx } = fixture(t);
  ctx.observeReleaseWithoutWorktree = () => assert.fail('unexpected fallback');
  const receipt = await release();
  assert.equal(receipt.delivery, 'push-hold');
  assert.equal(git(bare, 'rev-parse', 'HEAD'), base);
});

test('automatic owner is only enabled by the matching protected profile flag; absent means manual', () => {
  for (const flags of [{}, { autoDeploySite: false }, { autoPushMain: true }])
    assert.equal(automaticReleaseOwnsDelivery('tfc-plans', flags), false);
  assert.equal(automaticReleaseOwnsDelivery('tfc-plans', { autoDeploySite: true }), true);
  assert.equal(automaticReleaseOwnsDelivery('example', { autoDeploySite: true }), false);
  assert.equal(automaticReleaseOwnsDelivery('example', { autoPushMain: true }), true);
});
