import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { git } from '../process.mjs';
import { Worker } from '../worker.mjs';
import { Store, SLOT_FREELLM, SLOT_NVIDIA } from '../store.mjs';
import { planReadyDispatch } from '../assessment.mjs';
import {
  LOCAL_CODE_PROFILE,
  BOUNDED_DOCS_PROFILE,
  PUBLIC_DOCS_AREA,
  ordinaryProfileAssessment,
  ordinaryContract,
  ordinaryScopeDigest,
  ordinaryRouteFingerprint,
  ordinarySourcePath,
  probeOrdinaryToolRoute,
  validatedOrdinaryProfile,
} from '../ordinary-execution.mjs';
import { ordinaryWorkspace, verifyOrdinaryEdits } from '../ordinary-runtime.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw-ordinary-test-'));
const repo = path.join(root, 'repo');
const attemptDir = path.join(root, 'attempt');
const filename = 'src/public.ts';
const key = 'fixture-inference-only-credential';
const route = 'auto:ocworker-free';
let store;
try {
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.mkdir(attemptDir);
  await fs.writeFile(path.join(repo, filename), 'export const answer = 41;\n');
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'add', '.');
  await git(
    repo,
    '-c',
    'user.name=Synthetic',
    '-c',
    'user.email=synthetic@invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Initial fixture',
  );
  const sourceCommit = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
  await fs.writeFile(path.join(repo, filename), 'DIRTY NOT FOR MODEL');
  await fs.writeFile(path.join(repo, '.env.local'), 'SECRET NOT FOR MODEL');
  const profile = {
    profile: LOCAL_CODE_PROFILE,
    dataPolicy: 'public-source-and-card',
    route,
    sourceCommit,
    requiredTools: ['read', 'edit', 'grep'],
    files: [filename],
  };
  const project = { repo, profile: 'preparation', ordinaryFree: profile };
  const config = {
    agentName: 'OCWorker',
    model: 'freellmapi/' + route,
    freellmapiEnabled: true,
    freellmapiModelTier: 'A',
    projects: { fixture: project, legacy: { repo }, unknown: { repo } },
    freellmapiPilotDevIds: [103],
    freellmapiModelAllowlist: [route],
    freellmapiPilotFiles: {
      103: { project: 'legacy', files: ['doc.md'], expectedFile: 'review.md', prompt: 'Summarize synthetic docs' },
    },
  };
  assert.equal(validatedOrdinaryProfile('fixture', project, config), profile);
  for (const name of ['.env.local', '../secret.js', '.github/config.ts', 'src/opencode.ts', 'src/api-key.ts'])
    assert.equal(ordinarySourcePath(name), false, name);
  for (const tools of [
    ['read', 'edit', 'bash'],
    ['read', 'edit', 'ship'],
    ['read', 'edit', 'publish'],
    ['read', 'edit', 'mcp'],
  ])
    assert.throws(() =>
      validatedOrdinaryProfile('fixture', { ...project, ordinaryFree: { ...profile, requiredTools: tools } }, config),
    );
  assert.equal(
    await probeOrdinaryToolRoute({
      url: 'http://127.0.0.1:33333',
      route,
      key,
      fetchImpl: async (_url, init) => {
        assert.match(init.body, /local_probe/);
        assert.ok(!init.body.includes(filename));
        return Response.json({
          choices: [{ message: { tool_calls: [{ function: { name: 'local_probe', arguments: '{"ready":true}' } }] } }],
        });
      },
    }),
    true,
  );
  assert.equal(
    await probeOrdinaryToolRoute({
      url: 'https://synthetic.invalid',
      route,
      key,
      fetchImpl: async () => Response.json({ choices: [{ message: { content: 'ready' } }] }),
    }),
    false,
  );

  const snap = await ordinaryWorkspace({ project, attempt: { dir: attemptDir }, profile });
  assert.equal(await fs.readFile(path.join(snap.workspace, filename), 'utf8'), 'export const answer = 41;\n');
  await assert.rejects(fs.access(path.join(snap.workspace, '.env.local')));
  await fs.writeFile(path.join(snap.workspace, filename), 'export const answer = 42;\n');
  assert.equal((await verifyOrdinaryEdits(snap)).changes[0].content, 'export const answer = 42;\n');
  await fs.symlink(path.join(repo, '.env.local'), path.join(snap.workspace, 'outside.ts'));
  await assert.rejects(verifyOrdinaryEdits(snap), /неподтверждённый/);
  assert.equal(await fs.readFile(path.join(repo, filename), 'utf8'), 'DIRTY NOT FOR MODEL');

  store = new Store(path.join(root, 'queue.db'));
  const row = (id, name, extra = {}) => {
    const t = store.add(name, `Dev-задача #${id}: compact change`, Date.now() + id, 9);
    return store.update(t.id, extra);
  };
  row(100, 'fixture', { blockedReason: 'unresolved' });
  const plain = row(101, 'unknown');
  const ordinary = row(102, 'fixture');
  const pilot = row(103, 'legacy');
  const proof = {
    queueId: ordinary.id,
    devId: ordinary.devId,
    project: ordinary.project,
    generation: ordinary.queueGeneration,
    trackerRev: 5,
    executorId: SLOT_FREELLM,
    profileId: profile.profile,
    digest: ordinaryScopeDigest(ordinary.project, profile),
    routeFingerprint: ordinaryRouteFingerprint(profile.route, key),
  };
  assert.equal(
    ordinaryContract({
      config,
      project,
      task: ordinary,
      attempt: { ordinaryAdmission: proof },
      slot: SLOT_FREELLM,
      key,
    }),
    profile,
  );
  assert.throws(() =>
    ordinaryContract({
      config,
      project,
      task: ordinary,
      attempt: { ordinaryAdmission: { ...proof, generation: 8 } },
      slot: SLOT_FREELLM,
      key,
    }),
  );
  assert.throws(
    () =>
      ordinaryContract({
        config,
        project,
        task: ordinary,
        attempt: { ordinaryAdmission: proof },
        slot: SLOT_FREELLM,
        key: 'synthetic-rotated-another-profile',
      }),
    /точный защищённый допуск/,
  );
  const fp = ordinaryRouteFingerprint(route, key);
  const worker = Object.assign(Object.create(Worker.prototype), {
    config,
    store,
    dispatchProbes: new Map(),
    ordinaryRouteState: () => ({ key, cacheKey: `ordinary-free:${route}:${fp}` }),
  });
  const uncertain = store.add('fixture', 'Dev-задача #305: uncertain', Date.now() - 4000, 2);
  store.update(uncertain.id, {
    status: 'failed',
    attempts: [{ number: 1, ordinaryAdmission: { claimIdentity: 'previous' } }],
  });
  store.finalizeAttempt(uncertain.id, 1, {
    outcome: 'failed',
    result: { agentStarted: false, pre: true, stageEvidence: { claimOutcomeUncertain: true } },
  });
  assert.ok(worker.ordinaryFreeCandidate({ ...ordinary, devId: 305 }));
  config.ordinaryTaskService = { project: 'fixture' };
  assert.equal(worker.ordinaryFreeCandidate({ ...ordinary, devId: 305 }), null);
  delete config.ordinaryTaskService;
  const primary = {
    name: SLOT_NVIDIA,
    enabled: true,
    key: true,
    ready: true,
    slot: 0,
    catalog: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
  };
  const secondary = {
    name: SLOT_FREELLM,
    enabled: true,
    key: true,
    ready: true,
    slot: 1,
    tier: 'A',
    catalog: [route],
    exactModels: [route],
    pilotDevIds: [pilot.devId],
  };
  const next = (provider, skipped) =>
    worker.nextReady({
      provider,
      providers: [primary, secondary],
      quotas: { freellmapi: { unknown: false, estimatedRemainingTokens: 1000000 } },
      dispatchOnly: true,
      taskFilter: (task) => task.id !== skipped,
    });
  assert.equal(
    (await next(SLOT_FREELLM)).task.id,
    pilot.id,
    'pilot unchanged; no tool-capability proof means ordinary held',
  );
  worker.dispatchProbes.set(`ordinary-free:${route}:${fp}`, { value: true, at: Date.now() });
  assert.equal((await next(SLOT_FREELLM)).task.id, ordinary.id);
  assert.equal((await next(SLOT_NVIDIA)).task.id, plain.id);
  const plan = await planReadyDispatch([primary, secondary], (provider, excluded) => next(provider.name, excluded));
  assert.deepEqual(
    plan.map((p) => p.selected.task.id),
    [plain.id, ordinary.id],
  );
  assert.equal(new Set(plan.map((p) => p.selected.task.id)).size, 2);
  store.update(ordinary.id, {
    queueAssignment: { executorId: 'main', requiresPilot: false, queueGeneration: 9, revision: 1 },
  });
  assert.equal((await next(SLOT_FREELLM)).task.id, pilot.id, 'pin to main not overridden');
  store.update(ordinary.id, {
    queueAssignment: { executorId: 'freellmapi', requiresPilot: false, queueGeneration: 9, revision: 2 },
  });
  assert.equal((await next(SLOT_FREELLM)).task.id, ordinary.id, 'protected non-pilot task can be pinned to Free');
  assert.equal(store.get(ordinary.id).attempts.length, 0);
  // Exact production-shaped route remains tier C. It can only admit the protected Markdown
  // class, not main's generic code, faux labels in a title, old tasks, or unknown quota.
  const bounded = {
    ...profile,
    profile: BOUNDED_DOCS_PROFILE,
    files: ['MODEL-TIERS.md'],
    requiredTools: ['read', 'edit'],
    expectedFile: 'review.md',
  };
  config.projects.docs = { repo, profile: 'preparation', ordinaryFree: bounded };
  config.freellmapiModelTier = 'C';
  const shaped = { trackerKind: 'docs', trackerArea: PUBLIC_DOCS_AREA };
  const known = { freellmapi: { unknown: false, estimatedRemainingTokens: 10000 } };
  const unknown = { freellmapi: { unknown: true } };
  const previous = store.add('docs', 'Dev-задача #220: public docs', Date.now() - 4000, 2);
  store.update(previous.id, { status: 'completed', attempts: [{ number: 1, pilot: true }] });
  store.finalizeAttempt(previous.id, 1, { outcome: 'completed', result: { agentStarted: true } });
  const replay = row(220, 'docs', shaped);
  const oldPre = store.add('docs', 'Dev-задача #221: public docs', Date.now() - 3000, 2);
  store.update(oldPre.id, { status: 'failed', attempts: [{ number: 1, pilot: true }] });
  store.finalizeAttempt(oldPre.id, 1, { outcome: 'failed', result: { agentStarted: false, pre: true } });
  const retry = row(221, 'docs', shaped);
  const oldUnproven = store.add('docs', 'Dev-задача #222: public docs', Date.now() - 2000, 2);
  store.update(oldUnproven.id, { status: 'failed', attempts: [{ number: 1, pilot: true }] });
  store.finalizeAttempt(oldUnproven.id, 1, { outcome: 'failed', result: { agentStarted: false } });
  const unproven = row(222, 'docs', shaped);
  const mislabeled = row(223, 'docs', { trackerKind: 'feature', trackerArea: PUBLIC_DOCS_AREA });
  const noLabel = row(224, 'docs', { trackerKind: 'docs', trackerArea: null });
  const clear = row(225, 'docs', shaped);
  const boundedOptions = (task, quotas = known) => ({
    provider: SLOT_FREELLM,
    providers: [primary, { ...secondary, tier: 'C' }],
    quotas,
    dispatchOnly: true,
    taskFilter: (t) => t.id === task.id,
  });
  for (const unavailable of [ordinary, replay, unproven, mislabeled, noLabel])
    assert.equal(await worker.nextReady(boundedOptions(unavailable)), null);
  assert.equal(await worker.nextReady(boundedOptions(clear, unknown)), null);
  assert.equal(
    worker.queueAssignmentAllowsProvider(clear, SLOT_NVIDIA),
    false,
    'review-only grant cannot fall into primary publishing workflow',
  );
  assert.equal(
    worker.queueAssignmentAllowsProvider(noLabel, SLOT_NVIDIA),
    true,
    'without the authoritative class marker default primary routing is unchanged',
  );

  assert.equal((await worker.nextReady(boundedOptions(clear))).task.id, clear.id);
  assert.equal((await worker.nextReady(boundedOptions(retry))).task.id, retry.id);
  assert.equal(ordinaryProfileAssessment(profile, { tier: 'A', requiresS: false }).tier, 'A');
  assert.equal(ordinaryProfileAssessment(bounded, { tier: 'A' }).tier, 'C');
  assert.throws(() =>
    validatedOrdinaryProfile('docs', { repo, ordinaryFree: { ...bounded, files: [filename] } }, config),
  );
  assert.throws(() =>
    validatedOrdinaryProfile('docs', { repo, ordinaryFree: { ...bounded, route: 'auto:another-route' } }, config),
  );
} finally {
  store?.close();
  await fs.rm(root, { force: true, recursive: true });
}
console.log(
  'PASS protected ordinary profile, local edit artifact, real SQLite mixed matching, exact tool capability, pin/pilot regression',
);
