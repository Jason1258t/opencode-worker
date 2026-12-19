import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkspaceManagerHandoff } from '../workspace-manager-handoff.mjs';

const now = 100_000;
const input = {
  task: { id: '34900c71-00e4-4718-bb9b-a5416860274c', queueGeneration: 3, secret: 'never-record' },
  audit: { finding: 'unresolved-base', repo: '/private/example', paths: ['private.txt'] },
  readiness: { provider: 'nvidia', ok: true, checkedAt: now - 1 },
};

test('manager handoff is default-off/manual and admits only opaque, exact, bounded findings', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.equal(createWorkspaceManagerHandoff(db)(input).reason, 'opt-in-disabled');
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='workspace_manager_review'").get().n,
      0,
    );
    const handoff = createWorkspaceManagerHandoff(db, { enabled: true, clock: () => now });
    assert.equal(
      handoff({ ...input, readiness: { provider: 'freellmapi', ok: true, checkedAt: now } }).reason,
      'verified-nvidia-not-ready',
    );
    assert.equal(handoff({ ...input, audit: { finding: 'raw-model-command' } }), null);
    const accepted = handoff(input);
    assert.equal(accepted.status, 'queued-review');
    assert.match(accepted.ref, /^[a-f0-9]{32}$/);
    const again = createWorkspaceManagerHandoff(db, { enabled: true, clock: () => now });
    assert.deepEqual(again(input), accepted);
    const rows = db.prepare('SELECT * FROM workspace_manager_review').all();
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]), ['ref', 'finding', 'queued_at', 'expires_at']);
    assert.ok(!JSON.stringify(rows).includes('private'));
    assert.ok(!JSON.stringify(rows).includes(input.task.id));
    for (let n = 4; n < 80; n++) handoff({ ...input, task: { ...input.task, queueGeneration: n } });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workspace_manager_review').get().n, 64);
    assert.equal(
      handoff({ ...input, task: { ...input.task, queueGeneration: 99 } }).reason,
      'review-queue-unavailable',
    );
  } finally {
    db.close();
  }
});
