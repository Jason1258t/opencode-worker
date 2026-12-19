import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signature } from '../loop.mjs';
import { staleLoopProgress } from '../stale-loop-recovery.mjs';

const original = { stage: 'tool', detail: 'webfetch', status: 'error' };
const recovery = { sessionId: 'root', worktree: '/exact/worktree', branch: 'feat/exact' };
const attempt4 = { number: 4, worktree: recovery.worktree, branch: recovery.branch };
const task = {
  id: 'exact-q',
  loop: { detected: true, attempts: [3], signature: signature(original) },
  attempts: [{ number: 3 }, attempt4],
};
const known = {
  result: {
    ok: true,
    provenance: { queueId: task.id, attemptNumber: 4, rootSessionId: 'root' },
    commits: ['a'.repeat(40)],
  },
};
const input = { task, recovery, loadResult: () => known, loadJournal: () => [] };

test('only later completed same-root outcome with exact commit provenance can lift loop', () => {
  assert.deepEqual(staleLoopProgress(input), { attemptNumber: 4, commits: known.result.commits });
  assert.equal(staleLoopProgress({ ...input, recovery: { ...recovery, sessionId: 'child' } }), null);
  assert.equal(staleLoopProgress({ ...input, loadResult: () => ({ result: { ...known.result, ok: false } }) }), null);
  assert.equal(staleLoopProgress({ ...input, loadResult: () => ({ result: { ...known.result, commits: [] } }) }), null);
});

test('different successful tools, preflight, or renewed failure do not release an active loop', () => {
  assert.equal(
    staleLoopProgress({
      ...input,
      loadResult: () => null,
      loadJournal: () => [
        { stage: 'tool', detail: 'shell', status: 'ok' },
        { stage: 'check', status: 'ok' },
      ],
    }),
    null,
  );
  assert.equal(staleLoopProgress({ ...input, loadJournal: () => [original] }), null);
  assert.equal(
    staleLoopProgress({
      ...input,
      loadJournal: () => [
        { stage: 'tool', detail: 'different repeated', status: 'error' },
        { stage: 'tool', detail: 'different repeated', status: 'error' },
      ],
    }),
    null,
  );
});
