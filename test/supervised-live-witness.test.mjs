import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { validateLiveWitnessRequest } from '../supervised-live-witness.mjs';
test('live protocol binds exact operation, enrollment and fresh nonce format', () => {
  const id = 'a'.repeat(32);
  const value = { protocol: 'ocw-live-witness/v1', id, nonce: randomUUID(), op: 'live-launch' };
  assert.deepEqual(validateLiveWitnessRequest(value, id), value);
  for (const changed of [
    { ...value, id: 'b'.repeat(32) },
    { ...value, nonce: 'stale' },
    { ...value, nonce: [randomUUID()] },
    { ...value, op: 'stop' },
    { ...value, extra: true },
    { ...value, protocol: 'other' },
  ])
    assert.throws(() => validateLiveWitnessRequest(changed, id));
});
