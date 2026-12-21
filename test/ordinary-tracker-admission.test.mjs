import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { claimOrdinaryBrief } from '../ordinary-tracker-admission.mjs';
import { TfcPlansTracker } from '../tracker-tfc-plans.mjs';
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
      return { task: { ...row, status: 'doing', rev: row.rev + 1 }, write: 'private and intentionally excluded' };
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

test('точный receipt проходит через штатный адаптер, чужой scope/revision после POST удерживает brief', async () => {
  for (const change of [
    null,
    { project: 'other-private-marker' },
    { rev: row.rev },
    { rev: row.rev + 2 },
    { kind: 'feature' },
    { area: 'agents' },
  ]) {
    const calls = [];
    const tracker = new TfcPlansTracker({
      url: 'https://fixture.invalid',
      token: 'synthetic-only',
      agentName: 'OCWorker',
    });
    tracker.transport = async (_url, init) => {
      calls.push(init.method);
      const current = init.method === 'GET' ? row : { ...row, status: 'doing', rev: row.rev + 1, ...change };
      return Response.json({ task: current });
    };
    const run = () => claimOrdinaryBrief({ tracker, task, attempt, profile });
    if (!change) assert.equal(await run(), 'A public title\n\nA public body');
    else
      await assert.rejects(run, (error) => {
        assert.equal(error.code, 'ORDINARY_ADMISSION_INVALID_RECEIPT');
        assert.equal(error.delivery, 'unknown');
        assert.equal(error.definite, undefined);
        assert.ok(!error.message.includes('other-private-marker'));
        return true;
      });
    assert.deepEqual(calls, ['GET', 'POST']);
  }
});

test('переполнение ожидаемой ревизии отклоняется до отправки claim', async () => {
  const calls = [];
  await assert.rejects(
    claimOrdinaryBrief({
      tracker: {
        request: async (method) => {
          calls.push(method);
          return { task: { ...row, rev: Number.MAX_SAFE_INTEGER } };
        },
      },
      task,
      profile,
      attempt: { ordinaryAdmission: { ...attempt.ordinaryAdmission, trackerRev: Number.MAX_SAFE_INTEGER } },
    }),
    /устарела/,
  );
  assert.deepEqual(calls, ['GET']);
});

test('настоящий runner сохраняет unknown claim без pre-proof и нового допуска после restart', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL('./ordinary-native-fixture.mjs', import.meta.url))],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        PATH: process.env.PATH,
        OPENCODE_TEST_BIN: process.execPath,
        OCW_TEST_BOUNDED_DOCS: '1',
        OCW_TEST_BAD_ADMISSION_RECEIPT: '1',
      },
      timeout: 35000,
    },
  );
  assert.match(stdout, /PASS неопределённый bounded claim/);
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
