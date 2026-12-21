import assert from 'node:assert/strict';
import test from 'node:test';
import { adviseWorkspaceRemediation, createWorkspaceRemediationGate } from '../workspace-remediation-policy.mjs';
test('advisor emits only fixed vocabulary and does not attest capture', () => {
  assert.deepEqual(
    adviseWorkspaceRemediation({ prerequisite: 'chromium-screenshot', finding: 'socket-active', secret: 'never' }),
    {
      prerequisite: 'chromium-screenshot',
      finding: 'socket-active',
      nextAction: 'verify-approved-capture',
      requiresGrant: false,
    },
  );
  assert.equal(
    adviseWorkspaceRemediation({ prerequisite: 'shell', finding: 'socket-inactive' }).nextAction,
    'manual-review',
  );
});
test('exact authenticated one-shot approval and reviewed inactive release required', async () => {
  const grantId = 'a'.repeat(32),
    action = 'start-protected-screenshot-socket';
  let finding = 'socket-inactive',
    reviewedRelease = false,
    consumed = false,
    starts = 0;
  const run = createWorkspaceRemediationGate({
    inspect: async () => ({ finding, reviewedRelease }),
    consumeGrant: async (req) => {
      if (consumed || req.grantId !== grantId || req.action !== action) return false;
      consumed = true;
      return true;
    },
    startSocket: async (...args) => {
      assert.equal(args.length, 0);
      starts++;
      finding = 'socket-active';
    },
  });
  assert.equal((await run({ grantId, action })).status, 'denied');
  reviewedRelease = true;
  assert.equal((await run({ grantId, action: 'install' })).status, 'denied');
  assert.equal((await run({ grantId: 'b'.repeat(32), action })).status, 'denied');
  assert.equal((await run({ grantId, action })).status, 'socket-active');
  finding = 'socket-inactive';
  assert.equal((await run({ grantId, action })).status, 'denied');
  assert.equal(starts, 1);
});

import './workspace-tools-cases.mjs';
