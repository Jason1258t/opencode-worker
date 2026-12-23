import test from 'node:test';
import assert from 'node:assert/strict';
import {
  engineeringCandidateInput,
  mintEngineeringCandidate,
  reusableEngineeringCandidate,
} from '../src/tasks/index.mjs';
import { engineeringDescriptor } from '../src/common/index.mjs';
const now = 1760000000000;
const fixture = () => ({
  policy: {
    schema: 1,
    revision: 1,
    registrySha256: 'a'.repeat(64),
    projects: [
      {
        id: 'sample',
        repository: 'example/repo',
        sourceRef: 'refs/heads/main',
        allowedFiles: ['src/a.mjs', 'src/b.mjs'],
        checks: [{ id: 'unit', tests: ['test/a.mjs'], expectedNames: ['works'] }],
        routes: [{ executorId: 'main', modelId: 'model-a', networkProfile: 'tunnel' }],
        leaseMs: 300000,
      },
    ],
  },
  registrySha256: 'a'.repeat(64),
  taskRef: 'tfc:example/project:42',
  now,
  task: {
    id: '00000000-0000-4000-8000-000000000001',
    devId: 42,
    project: 'sample',
    status: 'pending',
    queueGeneration: 7,
    attempts: [],
    trackerQueueHold: false,
  },
  row: {
    id: 42,
    project: 'sample',
    queueGeneration: 7,
    status: 'queued',
    workerMayTake: true,
    rev: 8,
    queuedAt: now,
    claimId: null,
    claimHolder: null,
    doneAt: null,
    result: null,
  },
  source: { repository: 'example/repo', ref: 'refs/heads/main', commit: 'b'.repeat(40), verifiedAt: now },
  files: ['src/a.mjs'],
  route: {
    executorId: 'main',
    modelId: 'model-a',
    networkProfile: 'tunnel',
    gatewayId: 'nvidia-api',
    providerId: 'nvidia',
    upstreamModel: 'nvidia/model',
    taskTokenLimit: 15000,
    freeUntil: now + 600000,
  },
  evidence: {
    registrySha256: 'a'.repeat(64),
    modelId: 'model-a',
    gatewayId: 'nvidia-api',
    providerId: 'nvidia',
    networkProfile: 'tunnel',
    verifiedAt: now,
    freeUntil: now + 600000,
    tools: true,
    freeOnly: true,
  },
  migrationAllows: () => true,
});
test('root project allowlist materializes exact scoped candidate for successive canonical incarnations', () => {
  const data = fixture();
  const input = engineeringCandidateInput(data);
  const candidate = mintEngineeringCandidate(input);
  assert.equal(candidate.profile.repository, 'example/repo');
  assert.equal(candidate.request.queueId, data.task.id);
  assert.equal(candidate.request.generation, 7);
  assert.equal(candidate.request.expectedRev, 8);
  assert.ok(engineeringDescriptor({ taskRef: data.taskRef, devId: 42, request: candidate.request, files: data.files }));
  const fresh = fixture();
  fresh.row.queueGeneration = fresh.task.queueGeneration = 8;
  fresh.row.rev = 9;
  fresh.task.id = '00000000-0000-4000-8000-000000000002';
  const next = engineeringCandidateInput(fresh);
  assert.notEqual(input.key, next.key);
  assert.notEqual(candidate.request.invocation, mintEngineeringCandidate(next).request.invocation);
  const replay = engineeringCandidateInput({ ...data, now: now + 1 });
  assert.equal(
    reusableEngineeringCandidate(candidate, replay, now + 1).request.claimIdentity,
    candidate.request.claimIdentity,
  );
  assert.throws(() => reusableEngineeringCandidate(candidate, next, now));
  assert.throws(() => reusableEngineeringCandidate(candidate, input, candidate.admission.expiresAt));
});
test('no candidate for historical holds, unknown claims, stale source/evidence, unapproved file or paid route', () => {
  for (const edit of [
    (x) => (x.migrationAllows = () => false),
    (x) => (x.task.trackerQueueHold = true),
    (x) => (x.task.attempts = [{}]),
    (x) =>
      (x.task.queueAssignment = { queueGeneration: 7, revision: 1, executorId: 'freellmapi', requiresPilot: false }),
    (x) => (x.row.rev = 0),
    (x) => (x.row.claimId = 'unknown'),
    (x) => (x.row.queueGeneration = 9),
    (x) => (x.source.verifiedAt = now - 60001),
    (x) => (x.source.repository = 'other/repo'),
    (x) => (x.files = ['src/private.mjs']),
    (x) => (x.evidence.freeOnly = false),
    (x) => (x.evidence.tools = false),
    (x) => (x.evidence.verifiedAt = now - 60001),
    (x) => (x.route.networkProfile = 'direct'),
    (x) => (x.policy.registrySha256 = 'b'.repeat(64)),
  ]) {
    const data = fixture();
    edit(data);
    assert.throws(() => engineeringCandidateInput(data));
  }
});
