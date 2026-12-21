import test from 'node:test';
import assert from 'node:assert/strict';
import { claimOrdinaryBrief } from '../ordinary-tracker-admission.mjs';
import { BOUNDED_DOCS_PROFILE, PUBLIC_DOCS_AREA } from '../ordinary-execution.mjs';

const task = { id: 'one-queue', devId: 31, project: 'exact-project', queueGeneration: 7 };
const profile = { profile: BOUNDED_DOCS_PROFILE };
const attempt = { ordinaryAdmission: { trackerRev: 6, executorId: 'freellmapi', profileId: BOUNDED_DOCS_PROFILE } };
const row = {
  id: 31,
  project: 'exact-project',
  queueGeneration: 7,
  rev: 6,
  status: 'queued',
  workerMayTake: true,
  kind: 'docs',
  area: PUBLIC_DOCS_AREA,
  title: 'A public title',
  body: 'A public body',
  secretMetadata: 'not part of the brief',
};

function verifier(changes = {}, postError) {
  const calls = [];
  const tracker = {
    request: async (...args) => {
      calls.push(args);
      if (args[0] === 'GET') return { task: { ...row, ...changes } };
      if (postError) throw postError;
      return { write: 'private and intentionally excluded' };
    },
  };
  return { calls, run: () => claimOrdinaryBrief({ tracker, task, attempt, profile }) };
}

test('extracts only the bounded public brief after exact admission CAS', async () => {
  const { calls, run } = verifier();
  assert.equal(await run(), 'A public title\n\nA public body');
  assert.deepEqual(calls, [
    ['GET', 'tasks/31'],
    [
      'POST',
      'tasks/31/start',
      {
        executorAdmission: true,
        queueClaim: {
          id: task.id,
          generation: task.queueGeneration,
          admission: {
            devId: task.devId,
            project: task.project,
            rev: 6,
            executorId: 'freellmapi',
            profileId: BOUNDED_DOCS_PROFILE,
          },
        },
        note: 'Изолированное выполнение кода без публикации.',
      },
    ],
  ]);
});

test('rejects stale assignment, malformed public brief or unknown CAS without emitting work', async () => {
  for (const change of [{ rev: 7 }, { workerMayTake: false }, { queueGeneration: 8 }, { body: 'ж'.repeat(4097) }]) {
    const { calls, run } = verifier(change);
    await assert.rejects(run);
    assert.deepEqual(calls, [['GET', 'tasks/31']]);
  }
  const { calls, run } = verifier({}, new Error('unknown after send'));
  await assert.rejects(run, /unknown after send/);
  assert.deepEqual(
    calls.map(([method]) => method),
    ['GET', 'POST'],
  );
});
