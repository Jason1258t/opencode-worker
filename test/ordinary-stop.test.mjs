import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTerminalReconciliation } from '../terminal-reconciliation.mjs';

test('Раздельный отзыв v3 требует точного ответа и сверяет потерянную запись только чтением', async () => {
  const claimIdentity = randomUUID(),
    invocation = randomUUID();
  const receipt = {
    schema: 1,
    state: 'current',
    devId: 1,
    queueId: randomUUID(),
    generation: 1,
    attempt: 1,
    project: 'fixture',
    claimIdentity,
    holder: 'ocworker',
    committedRev: 2,
  };
  const capability = {
    version: 3,
    controlFence: 'server-cas-v1',
    launchFence: 'consume-once-v1',
    terminalReceipt: true,
    exactStartReceipt: true,
    evidence: 'signed-pair-v1',
    revokeOutcome: 'terminal-launch-v1',
  };
  const correct = { state: 'revoked', terminal: 'revoked', launch: { state: 'unused', claimIdentity, invocation } };
  let control = correct,
    posts = 0,
    reads = 0;
  const client = createTerminalReconciliation({
    enabled: true,
    orderedControl: true,
    exclusiveLaunch: true,
    signedEvidence: true,
    send: async (method, path) => {
      if (path === 'worker/reconciliation-capability') return { status: 200, body: { reconciliation: capability } };
      if (method === 'POST') {
        assert.equal(path, 'tasks/1/reconciliation-revoke');
        posts++;
        throw Error('Ответ потерян');
      }
      assert.equal(path, 'tasks/1/reconciliation-control?claimIdentity=' + claimIdentity);
      reads++;
      return { status: 200, body: { control } };
    },
  });
  assert.deepEqual(await client.revoke(receipt, invocation), correct);
  assert.equal(reads, 1);
  for (control of [
    { state: 'revoked' },
    { ...correct, terminal: 'committed' },
    { ...correct, state: 'stopped' },
    { ...correct, launch: { ...correct.launch, claimIdentity: randomUUID() } },
    { ...correct, launch: { ...correct.launch, invocation: randomUUID() } },
    { ...correct, launch: { ...correct.launch, state: 'consumed' } },
  ]) {
    assert.deepEqual(await client.revoke(receipt, invocation, true), { state: 'unknown' });
  }
  control = correct;
  delete capability.revokeOutcome;
  assert.deepEqual(await client.revoke(receipt, invocation, true), { state: 'unknown' });
  assert.equal(posts, 1);
});
