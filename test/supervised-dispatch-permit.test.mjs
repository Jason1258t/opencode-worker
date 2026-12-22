import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { validateVerifiedConsumeReceipt, validateAuthorityClientConfig } from '../supervised-dispatch-permit.mjs';
import { taskAuthorityKeys, requestNoteKeys } from '../supervised-task-authority-config.mjs';
const key = generateKeyPairSync('ed25519').publicKey;
const der = key.export({ format: 'der', type: 'spki' });
const e = {
  devId: 1,
  admission: { devId: 1 },
  taskServiceOrigin: 'https://task.example',
  taskServiceStateVersion: 7,
  ref: 'opaque/task:1',
  request: { queueId: randomUUID(), note: 'Аудит' },
  supervisorControlPublicKey: key.export({ format: 'pem', type: 'spki' }),
};
const receipt = {
  schema: 1,
  protocol: 'task-authority/v1',
  kind: 'consumed',
  taskRef: e.ref,
  taskId: e.devId,
  verifiedRequest: e.request,
  stateVersion: 7,
  controllerSpkiDerBase64: der.toString('base64'),
  controllerSpkiSha256: createHash('sha256').update(der).digest('hex'),
  canonicalProofSha256: 'b'.repeat(64),
  canonicalReceiptSha256: 'c'.repeat(64),
};
test('authority normalized receipt binds full request/version and enrolled SPKI', () => {
  assert.deepEqual(validateVerifiedConsumeReceipt(receipt, e), receipt);
  for (const patch of [
    { schema: 2 },
    { protocol: 'other' },
    { kind: 'current' },
    { taskRef: 'other' },
    { taskId: 2 },
    { taskId: 0 },
    { taskId: '1' },
    { taskId: Number.MAX_SAFE_INTEGER + 1 },
    { verifiedRequest: { queueId: e.request.queueId } },
    { verifiedRequest: { ...e.request, note: 'Другой аудит' } },
    { stateVersion: 8 },
    { controllerSpkiDerBase64: der.toString('base64') + '=' },
    { controllerSpkiSha256: 'd'.repeat(64) },
    { canonicalProofSha256: 'bad' },
    { canonicalReceiptSha256: 'bad' },
    { extra: true },
  ])
    assert.throws(() => validateVerifiedConsumeReceipt({ ...receipt, ...patch }, e));
  assert.throws(() => validateVerifiedConsumeReceipt(receipt, { ...e, admission: { devId: 2 } }));
  const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
  assert.throws(() =>
    validateVerifiedConsumeReceipt(
      {
        ...receipt,
        controllerSpkiDerBase64: other.toString('base64'),
        controllerSpkiSha256: createHash('sha256').update(other).digest('hex'),
      },
      e,
    ),
  );
});
test('authority origin/version are an atomic canonical HTTPS pair; audit note exact and bounded', () => {
  assert.deepEqual(taskAuthorityKeys({}), []);
  assert.deepEqual(taskAuthorityKeys(e), ['taskServiceOrigin', 'taskServiceStateVersion']);
  for (const value of [
    { taskServiceOrigin: e.taskServiceOrigin },
    { taskServiceStateVersion: 7 },
    { ...e, taskServiceOrigin: 'http://task.example' },
    { ...e, taskServiceOrigin: 'https://task.example/' },
    { ...e, taskServiceOrigin: 'https://user:pass@task.example' },
    { ...e, taskServiceOrigin: 'https://TASK.example' },
    { ...e, taskServiceStateVersion: 0 },
  ])
    assert.throws(() => taskAuthorityKeys(value));
  assert.deepEqual(requestNoteKeys({}), []);
  assert.deepEqual(requestNoteKeys({ note: '' }), ['note']);
  for (const note of [null, 1, 'x'.repeat(2401)]) assert.throws(() => requestNoteKeys({ note }));
});

test('private authority credential format is exact and cannot inject a header', () => {
  const token = 'ocwu_' + 'a'.repeat(43);
  assert.deepEqual(validateAuthorityClientConfig({ schema: 1, token }), { schema: 1, token });
  for (const value of [
    { schema: 1, token: 'ocwu_short' },
    { schema: 1, token: token + '=' },
    { schema: 1, token: token + '\n' },
    { schema: 1, token: 'Bearer ' + token },
    { schema: 1, token: token + '\r\nInjected: yes' },
    { schema: 1, token: 'ocwu_' + 'x'.repeat(44) },
    { schema: 1, token: 12 },
    { schema: 2, token },
    { schema: 1, token, origin: 'https://other.invalid' },
  ])
    assert.throws(() => validateAuthorityClientConfig(value));
});
