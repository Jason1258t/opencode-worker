import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyAttemptStage } from '../attempt-stage.mjs';

test('a lost or ambiguous claim response is not a read-side or definite denial', () => {
  for (const status of [null, 408, 429, 502]) {
    assert.deepEqual(classifyAttemptStage('tracker-claim', { operation: 'tracker POST', status }), {
      stage: 'tracker-claim',
      claimOutcomeUncertain: true,
    });
  }
  for (const status of [401, 403, 409, 422])
    assert.deepEqual(classifyAttemptStage('tracker-claim', { operation: 'tracker POST', status }), {
      stage: 'tracker-claim',
    });
  assert.deepEqual(classifyAttemptStage('tracker-read', { operation: 'tracker GET' }), { stage: 'tracker-read' });
  assert.deepEqual(classifyAttemptStage('model', { operation: 'tracker POST' }), { stage: 'model' });
  assert.deepEqual(classifyAttemptStage('raw external content', null), { stage: 'unknown' });
});
