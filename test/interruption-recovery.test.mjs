import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createToolRecoveryEvidence, safeStreamRecovery } from '../interruption-recovery.mjs';

test('only exact no-tools NVIDIA stream interruption may resume once', () => {
  const attempt = { number: 1, provider: 'nvidia', model: 'nvidia/test' };
  const task = { id: 'synthetic', attempts: [attempt] };
  const result = {
    ok: false,
    agentStarted: true,
    resumeable: true,
    toolUsed: false,
    sessionId: 'root',
    provenance: { queueId: task.id, attemptNumber: 1, rootSessionId: 'root' },
  };
  assert.equal(safeStreamRecovery(task, attempt, result), true);
  for (const unsafe of [{ toolUsed: undefined }, { toolUsed: true }, { provenance: null }, { sessionId: 'child' }])
    assert.equal(safeStreamRecovery(task, attempt, { ...result, ...unsafe }), false);
  assert.equal(safeStreamRecovery(task, { ...attempt, provider: 'freellmapi' }, result), false);
  assert.equal(
    safeStreamRecovery({ ...task, attempts: [{ ...attempt, recovery: { note: 'verified-stream' } }] }, attempt, result),
    false,
  );
});

test('a completed native read is distinguishable from unknown or active actions', () => {
  const evidence = createToolRecoveryEvidence();
  evidence.observe({ k: 'tool', id: 'one', name: 'read', status: 'running' });
  assert.equal(evidence.completedReadOnly(), false);
  evidence.observe({ k: 'tool', id: 'one', name: 'read', status: 'completed' });
  assert.equal(evidence.completedReadOnly(), true);
  evidence.observe({ k: 'tool', id: 'two', name: 'shell', status: 'completed' });
  assert.equal(evidence.completedReadOnly(), false);
});
