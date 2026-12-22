import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  validateDispatchEnrollment,
  verifyBrokerEnvelope,
  brokerSigningBytes,
  dispatchScopeHash,
} from '../supervised-broker.mjs';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const id = 'a'.repeat(32);
const expectedBoot = '00000000-0000-4000-8000-000000000001';
const enrollment = {
  admission: { id, project: 'example', devId: 1, generation: 1, attempt: 1, version: 1, expiresAt: Date.now() + 10000 },
  ref: 'tfc:pack/example:1',
  devId: 1,
  request: {
    queueId: randomUUID(),
    generation: 1,
    attempt: 1,
    project: 'example',
    expectedRev: 1,
    claimIdentity: randomUUID(),
    executorId: 'main',
    profileId: 'example',
    branch: 'fixture/example',
    invocation: randomUUID(),
  },
  controllerUid: 1001,
  runnerUid: 1002,
  witnessUid: 1003,
  witnessReadGid: 1100,
  supervisorControlGid: 1200,
  unitSha256: 'b'.repeat(64),
  unitCommandSha256: 'c'.repeat(64),
  supervisorControlPublicKey: publicKey.export({ format: 'pem', type: 'spki' }),
};
test('dispatch profile pins roles, exact scope and separate public authority key', () => {
  assert.deepEqual(validateDispatchEnrollment(enrollment, id), enrollment);
  for (const change of [
    { runnerUid: 1001 },
    { supervisorControlGid: 1100 },
    { request: { ...enrollment.request, expectedRev: Number.MAX_SAFE_INTEGER } },
    { request: { ...enrollment.request, command: 'id' } },
    { unitSha256: 'bad' },
    { supervisorControlPublicKey: privateKey.export({ format: 'pem', type: 'pkcs8' }) },
    { supervisorControlPublicKey: { key: enrollment.supervisorControlPublicKey } },
    { supervisorControlPublicKey: enrollment.supervisorControlPublicKey.trim() },
  ])
    assert.throws(() => validateDispatchEnrollment({ ...enrollment, ...change }, id));
});
test('signed requests bind operation, identity, expiry, nonce and mode', () => {
  const now = Date.now();
  const value = {
    protocol: 'ocw-supervisor/v1',
    id,
    scopeHash: dispatchScopeHash(enrollment),
    boot: expectedBoot,
    nonce: randomUUID(),
    op: 'reserve',
    mode: null,
    expiresAt: now + 10000,
  };
  value.signature = sign(null, brokerSigningBytes(id, value), privateKey).toString('base64');
  assert.deepEqual(verifyBrokerEnvelope(enrollment, id, value, now, expectedBoot), value);
  for (const change of [
    { op: 'start' },
    { id: 'c'.repeat(32) },
    { nonce: randomUUID() },
    {
      nonce: {
        toString() {
          return value.nonce;
        },
      },
    },
    { mode: 'normal' },
    { expiresAt: now - 1 },
    { signature: value.signature + '=' },
    { extra: true },
  ])
    assert.throws(() => verifyBrokerEnvelope(enrollment, id, { ...value, ...change }, now, expectedBoot));
});

test('same signing key cannot retarget profile scope or boot', () => {
  const now = Date.now();
  const value = {
    protocol: 'ocw-supervisor/v1',
    id,
    scopeHash: dispatchScopeHash(enrollment),
    boot: expectedBoot,
    nonce: randomUUID(),
    op: 'reserve',
    mode: null,
    expiresAt: now + 10000,
  };
  for (const changed of [
    { ...value, scopeHash: 'f'.repeat(64) },
    { ...value, boot: randomUUID() },
  ]) {
    changed.signature = sign(null, brokerSigningBytes(id, changed), privateKey).toString('base64');
    assert.throws(() => verifyBrokerEnvelope(enrollment, id, changed, now, expectedBoot));
  }
});
