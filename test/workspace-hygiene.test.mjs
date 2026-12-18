import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkspaceHygiene } from '../workspace-hygiene.mjs';

test('pre and post share lock; unresolved advice has no paths and never loops across slots', async () => {
  let now = 100;
  let lockDepth = 0;
  let dirty = true;
  const observe = createWorkspaceHygiene({
    clock: () => now,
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
