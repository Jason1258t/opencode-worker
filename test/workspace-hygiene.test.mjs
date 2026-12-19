import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWorkspaceHygiene, inspectMainHistory } from '../workspace-hygiene.mjs';

test('pre and post share lock; unresolved advice has no paths and never loops across slots', async () => {
  let now = 100;
  let lockDepth = 0;
  let dirty = true;
  const observe = createWorkspaceHygiene({
    clock: () => now,
    inspectHistory: async () => ({ finding: 'clear' }),
    lock: async (_repo, callback, options) => {
      assert.equal(options.staleMs, Infinity);
      assert.equal(lockDepth++, 0);
      try {
        return await callback();
      } finally {
        lockDepth--;
      }
    },
    inspect: async () => {
      assert.equal(lockDepth, 1);
      return dirty;
    },
  });
  const input = { task: { project: 'p' }, project: { repo: '/private/synthetic' }, rows: [] };
  const main = await observe({ ...input, phase: 'pre' });
  assert.equal(main.advisor.nextAction, 'review-exact-owner-provenance');
  const secondary = await observe({ ...input, phase: 'post' });
  assert.equal(secondary.finding, 'unresolved-base');
  assert.equal(secondary.advisor, undefined);
  assert.ok(!JSON.stringify(main).includes(input.project.repo));
  now += 60_000;
  assert.ok((await observe({ ...input, phase: 'pre' })).advisor);
  dirty = false;
  assert.equal((await observe({ ...input, phase: 'post' })).finding, 'clear');
});

test('only the exact #902 project preflight asks the bounded socket advisor', async () => {
  let socketChecks = 0;
  const observe = createWorkspaceHygiene({
    clock: () => 100,
    inspectHistory: async () => ({ finding: 'clear' }),
    lock: async (_repo, callback) => callback(),
    inspect: async () => false,
    inspectPrerequisite: async () => {
      socketChecks++;
      return 'socket-missing';
    },
  });
  const base = { project: { repo: '/private/synthetic' }, rows: [] };
  assert.equal(
    (await observe({ ...base, phase: 'pre', task: { project: 'wrong', devId: 902 } })).remediation,
    undefined,
  );
  const input = { ...base, task: { project: 'tfc-scripts', devId: 902 } };
  assert.equal((await observe({ ...input, phase: 'post' })).remediation, undefined);
  const first = await observe({ ...input, phase: 'pre' });
  assert.equal(first.remediation.nextAction, 'request-reviewed-package-install');
  assert.equal(first.remediation.requiresGrant, true);
  await observe({ ...input, phase: 'pre' });
  assert.equal(socketChecks, 1);
});

test('clean divergent main receives bounded advice while both local and cached-origin refs stay unchanged', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-diverged-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const commit = (text) =>
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', text);
  git('init', '-b', 'main');
  commit('base');
  assert.equal((await inspectMainHistory(repo)).finding, 'upstream-reference-unknown');
  git('branch', 'remote-side');
  commit('local');
  const mine = git('rev-parse', 'HEAD');
  git('switch', 'remote-side');
  commit('remote');
  const theirs = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', theirs);
  assert.equal((await inspectMainHistory(repo)).finding, 'base-not-main');
  git('switch', 'main');
  const observe = createWorkspaceHygiene();
  const report = await observe({ phase: 'pre', task: { project: 'fixture' }, project: { repo }, rows: [] });
  assert.equal(report.finding, 'local-main-diverged');
  assert.deepEqual(report.history, { ahead: 1, behind: 1, source: 'cached-origin-main' });
  assert.deepEqual(report.advisor, { nextAction: 'preserve-local-commits-and-review-divergence', requiresGrant: true });
  assert.equal(git('rev-parse', 'HEAD'), mine);
  assert.equal(git('rev-parse', 'refs/remotes/origin/main'), theirs);
  assert.equal(git('status', '--porcelain'), '');
  assert.ok(!JSON.stringify(report).includes(repo));
  assert.ok(!JSON.stringify(report).includes(mine));
});
