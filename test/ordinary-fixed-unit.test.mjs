import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { validateEnrollment } from '../ordinary-fixed-unit.mjs';

const id = '1'.repeat(16);
const text = 'Approved public Markdown\n';
const base = {
  schema: 1,
  scope: { id, queueId: 'exact-queue-31', project: 'fixture', devId: 31, generation: 1, attempt: 1, trackerRev: 4 },
  controllerUid: 1001,
  runnerUid: 1002,
  runnerGid: 1002,
  expiresAt: 1800000000000,
  sourceCommit: 'a'.repeat(40),
  expectedFile: 'review.md',
  route: 'auto:test-docs',
  files: [{ path: 'docs/public.md', text, sha256: createHash('sha256').update(text).digest('hex') }],
  brief: 'Write the public Markdown candidate.',
};
test('fixed enrollment admits only reviewed public docs, scope and model id', () => {
  assert.deepEqual(validateEnrollment(base, id), base);
  for (const change of [
    { ...base, environmentFile: '/bad' },
    { ...base, controllerUid: base.runnerUid },
    { ...base, expectedFile: '../review.md' },
    { ...base, files: [...base.files, base.files[0]] },
    { ...base, files: [{ ...base.files[0], text: 'wrong content' }] },
    { ...base, files: [{ ...base.files[0], path: 'review.md' }] },
    { ...base, files: [{ ...base.files[0], path: 'docs/../../../public.md' }] },
    { ...base, scope: { ...base.scope, path: '../other' } },
    { ...base, scope: { ...base.scope, queueId: '../other' } },
    { ...base, brief: 'ж'.repeat(4097) },
  ])
    assert.throws(() => validateEnrollment(change, id), /Rejected/);
  assert.throws(() => validateEnrollment(base, '2'.repeat(16)), /Rejected/);
});

test('Отдельный 32-значный допуск не открывает вход CI и связывает обе линии с документами', async () => {
  const { validateSupervisedDocuments } = await import('../ordinary-fixed-unit.mjs');
  for (const executorId of ['main', 'freellmapi']) {
    const scope = { ...base.scope, id: '1'.repeat(32) };
    const route = executorId === 'main' ? 'synthetic/docs' : 'auto:test-docs';
    const spec = {
      scopeHash: '2'.repeat(64),
      scopeDigest: '3'.repeat(64),
      gateUid: 1050,
      documents: { ...base, scope, route },
      descriptor: {
        executorId,
        profileId: 'bounded-docs-review-v1',
        transport: 'opencode',
        model: (executorId === 'main' ? 'nvidia/' : 'freellmapi/') + route,
      },
    };
    const e = {
      admission: { id: scope.id, devId: scope.devId, expiresAt: base.expiresAt },
      runnerUid: base.runnerUid,
      controllerUid: base.controllerUid,
      witnessUid: 1051,
      request: {
        executorId,
        profileId: spec.descriptor.profileId,
        project: scope.project,
        queueId: scope.queueId,
        expectedRev: scope.trackerRev,
        attempt: scope.attempt,
        generation: scope.generation,
        note: base.brief,
      },
    };
    assert.equal(validateSupervisedDocuments(spec, e), spec.documents);
    assert.throws(() => validateEnrollment(spec.documents, scope.id));
    for (const alter of [
      (x) => (x.gateUid = e.witnessUid),
      (x) => x.documents.scope.generation++,
      (x) => (x.documents.brief = ''),
      (x) => (x.descriptor.executorId = 'other'),
      (x) => (x.documents.files[0].text += '!'),
      (x) => x.documents.scope.trackerRev++,
    ]) {
      const changed = structuredClone(spec);
      alter(changed);
      assert.throws(() => validateSupervisedDocuments(changed, e));
    }
  }
});
