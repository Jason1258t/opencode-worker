import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  ENGINEERING_PROFILE,
  canonicalEngineeringJson,
  engineeringDestination,
  engineeringDescriptor,
  engineeringSourcePath,
  validEngineeringFiles,
  validSybilRoute,
  validEngineeringRetryBudget,
} from '../common/index.mjs';

const deny = () => {
  throw Error('Protected engineering candidate held');
};
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const id = (v) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const hex40 = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const hex64 = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const repo = (v) =>
  typeof v === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(v) &&
  !v.includes('..') &&
  !v.endsWith('.git');
const hash = (v) => createHash('sha256').update(canonicalEngineeringJson(v)).digest('hex');
const unique = (v) => Array.isArray(v) && new Set(v).size === v.length;
const sorted = (v) => unique(v) && v.every((x, i) => !i || v[i - 1] < x);

/** Project-level allowlist: exact public source paths, canonical ref, named tests and admitted route IDs. */
export function validateEngineeringProjectPolicy(policy) {
  if (
    !exact(policy, ['schema', 'revision', 'registrySha256', 'projects']) ||
    policy.schema !== 1 ||
    !positive(policy.revision) ||
    !hex64(policy.registrySha256) ||
    !Array.isArray(policy.projects) ||
    !policy.projects.length ||
    policy.projects.length > 128 ||
    !unique(policy.projects.map((p) => p?.id))
  )
    deny();
  for (const p of policy.projects) {
    if (
      !exact(p, ['id', 'repository', 'sourceRef', 'allowedFiles', 'checks', 'routes', 'leaseMs']) ||
      !id(p.id) ||
      !repo(p.repository) ||
      p.sourceRef !== 'refs/heads/main' ||
      !sorted(p.allowedFiles) ||
      !p.allowedFiles.length ||
      p.allowedFiles.length > 1024 ||
      !p.allowedFiles.every(engineeringSourcePath) ||
      !Array.isArray(p.checks) ||
      !p.checks.length ||
      p.checks.length > 16 ||
      !sorted(p.checks.map((c) => c?.id)) ||
      p.checks.some(
        (c) =>
          !exact(c, ['id', 'tests', 'expectedNames']) ||
          !id(c.id) ||
          !sorted(c.tests) ||
          !c.tests.length ||
          c.tests.length > 8 ||
          !c.tests.every(engineeringSourcePath) ||
          !sorted(c.expectedNames) ||
          !c.expectedNames.length ||
          c.expectedNames.length > 1000 ||
          c.expectedNames.some((n) => typeof n !== 'string' || n.length < 1 || n.length > 120 || /[\r\n\0]/.test(n)),
      ) ||
      p.checks.every((c) => ['syntax', 'node-syntax-only', 'syntax-only'].includes(c.id)) ||
      !Array.isArray(p.routes) ||
      !p.routes.length ||
      p.routes.length > 32 ||
      !unique(p.routes.map((r) => JSON.stringify([r?.executorId, r?.modelId]))) ||
      p.routes.some(
        (r) =>
          !exact(r, ['executorId', 'modelId', 'networkProfile']) ||
          !id(r.executorId) ||
          !id(r.modelId) ||
          !id(r.networkProfile),
      ) ||
      !positive(p.leaseMs) ||
      p.leaseMs > 15 * 60 * 1000
    )
      deny();
  }
  return structuredClone(policy);
}

/** Candidate only. Inputs come from independent broker readers, not from task prose or model output.
 * V1 deliberately continues to require the existing historical migration gate and legacy wire IDs.
 * New arbitrary executor IDs will be enabled only with the server and broker's next wire revision.
 */
export function engineeringCandidateInput({
  policy,
  registrySha256,
  taskRef,
  task,
  row,
  source,
  files,
  route,
  evidence,
  migrationAllows,
  retryBudget,
  now,
}) {
  const validated = validateEngineeringProjectPolicy(policy);
  const p = validated.projects.find((x) => x.id === task?.project);
  const assignment = task?.queueAssignment;
  const assignmentActive = assignment?.queueGeneration === task?.queueGeneration;

  if (
    !p ||
    (retryBudget !== undefined && !validEngineeringRetryBudget(retryBudget, task?.queueGeneration, task?.id)) ||
    registrySha256 !== validated.registrySha256 ||
    typeof migrationAllows !== 'function' ||
    !migrationAllows(task, row) ||
    !positive(now) ||
    !uuid(task.id) ||
    !positive(task.devId) ||
    !positive(task.queueGeneration) ||
    task.status !== 'pending' ||
    task.recovery ||
    task.blockedReason ||
    task.cancelRequested ||
    task.waitNetwork ||
    (task.notBefore !== undefined && (!Number.isSafeInteger(task.notBefore) || task.notBefore > now)) ||
    !Array.isArray(task.attempts) ||
    task.attempts.length ||
    task.trackerQueueHold ||
    (assignmentActive &&
      (assignment.requiresPilot ||
        !['shared', route?.executorId].includes(assignment.executorId) ||
        !Number.isSafeInteger(assignment.revision) ||
        assignment.revision < 0)) ||
    row?.id !== task.devId ||
    row.project !== task.project ||
    row.queueGeneration !== task.queueGeneration ||
    row.status !== 'queued' ||
    row.workerMayTake !== true ||
    row.claimId !== null ||
    row.claimHolder !== null ||
    row.doneAt !== null ||
    row.result !== null ||
    !positive(row.rev) ||
    !positive(row.queuedAt) ||
    !exact(source, ['repository', 'ref', 'commit', 'verifiedAt']) ||
    source.repository !== p.repository ||
    source.ref !== p.sourceRef ||
    !hex40(source.commit) ||
    !positive(source.verifiedAt) ||
    source.verifiedAt > now ||
    now - source.verifiedAt > 60000 ||
    !validEngineeringFiles(files) ||
    files.some((f) => !p.allowedFiles.includes(f)) ||
    typeof taskRef !== 'string' ||
    !/^tfc:[\w.-]+\/[\w.-]+:[1-9]\d*$/.test(taskRef) ||
    !taskRef.endsWith(':' + task.devId) ||
    !route ||
    !p.routes.some(
      (r) =>
        r.executorId === route.executorId && r.modelId === route.modelId && r.networkProfile === route.networkProfile,
    ) ||
    !['main', 'freellmapi'].includes(route.executorId) ||
    route.taskTokenLimit !== 15000 ||
    !positive(route.freeUntil) ||
    !exact(evidence, [
      'registrySha256',
      'gatewayId',
      'providerId',
      'modelId',
      'networkProfile',
      'verifiedAt',
      'freeUntil',
      'tools',
      'freeOnly',
    ]) ||
    evidence.registrySha256 !== registrySha256 ||
    evidence.gatewayId !== route.gatewayId ||
    evidence.providerId !== route.providerId ||
    evidence.modelId !== route.modelId ||
    evidence.networkProfile !== route.networkProfile ||
    evidence.tools !== true ||
    evidence.freeOnly !== true ||
    !positive(evidence.verifiedAt) ||
    evidence.verifiedAt > now ||
    now - evidence.verifiedAt > 60000 ||
    !positive(evidence.freeUntil) ||
    evidence.freeUntil > route.freeUntil ||
    evidence.freeUntil <= now
  )
    deny();
  const providerRoute =
    route.providerId === 'sybil'
      ? {
          provider: 'sybil',
          model: 'sybil/' + route.upstreamModel,
          transport: 'opencode',
          freeUntil: route.freeUntil,
        }
      : null;
  if (
    providerRoute
      ? !validSybilRoute(providerRoute, route.executorId)
      : route.providerId !== 'nvidia' ||
        route.executorId !== 'main' ||
        !/^nvidia\/[a-zA-Z0-9][a-zA-Z0-9_:./-]*$/.test('nvidia/' + route.upstreamModel)
  )
    deny();
  return {
    key: hash([task.id, task.devId, task.queueGeneration, 1]),
    version: validated.revision,
    policySha256: hash(validated),
    registrySha256,
    taskRef,
    queueId: task.id,
    devId: task.devId,
    generation: task.queueGeneration,
    attempt: 1,
    project: task.project,
    expectedRev: row.rev,
    queuedAt: row.queuedAt,
    assignmentRevision: assignmentActive ? assignment.revision : 0,
    repository: p.repository,
    sourceCommit: source.commit,
    files: [...files],
    checks: structuredClone(p.checks),
    executorId: route.executorId,
    gatewayId: route.gatewayId,
    modelId: route.modelId,
    model: route.providerId + '/' + route.upstreamModel,
    networkProfile: route.networkProfile,
    ...(providerRoute && { providerRoute }),
    ...(retryBudget !== undefined && { retryBudget: structuredClone(retryBudget) }),
    expiresAt: Math.min(now + p.leaseMs, evidence.freeUntil),
  };
}

/** Mint the exact v1 profile/request; a candidate must be persisted before provisioning any units. */
export function mintEngineeringCandidate(input) {
  const invocation = randomUUID(),
    claimIdentity = randomUUID(),
    admissionId = randomBytes(16).toString('hex');
  const profile = {
    profile: ENGINEERING_PROFILE,
    route: null,
    dataPolicy: 'public-source-and-card',
    requiredTools: ['read', 'edit'],
    devId: input.devId,
    generation: input.generation,
    expectedRev: input.expectedRev,
    repository: input.repository,
    sourceCommit: input.sourceCommit,
    files: [...input.files],
    ...(input.providerRoute && { providerRoute: input.providerRoute }),
  };
  const request = {
    queueId: input.queueId,
    generation: input.generation,
    attempt: input.attempt,
    project: input.project,
    expectedRev: input.expectedRev,
    claimIdentity,
    executorId: input.executorId,
    profileId: ENGINEERING_PROFILE,
    invocation,
    note: 'Root project policy ' + input.version,
  };
  const destinationRef = engineeringDestination({ ...request, devId: input.devId });
  request.branch = destinationRef.slice('refs/heads/'.length);
  const descriptor = {
    schema: 1,
    profileId: ENGINEERING_PROFILE,
    taskRef: input.taskRef,
    project: input.project,
    repository: input.repository,
    sourceCommit: input.sourceCommit,
    destinationRef,
    executorId: input.executorId,
    queueId: input.queueId,
    generation: input.generation,
    attempt: input.attempt,
    expectedRev: input.expectedRev,
    claimIdentity,
    invocation,
    files: input.files,
    ...(input.providerRoute && { providerRoute: input.providerRoute }),
  };
  request.engineeringScope = {
    sourceCommit: input.sourceCommit,
    repository: input.repository,
    destinationRef,
    scopeSha256: hash(descriptor),
    ...(input.providerRoute && { providerRoute: input.providerRoute }),
  };
  engineeringDescriptor({ taskRef: input.taskRef, devId: input.devId, request, files: input.files });
  return {
    schema: 1,
    input: structuredClone(input),
    admission: {
      id: admissionId,
      project: input.project,
      devId: input.devId,
      generation: input.generation,
      attempt: input.attempt,
      version: 1,
      expiresAt: input.expiresAt,
    },
    request,
    profile,
  };
}

/** Replay only byte-equivalent intent; a changed/expired same incarnation cannot mint another scope. */
export function reusableEngineeringCandidate(existing, input, now) {
  if (
    !existing ||
    existing.schema !== 1 ||
    !existing.input ||
    !positive(now) ||
    existing.admission?.expiresAt !== existing.input.expiresAt ||
    existing.input.expiresAt <= now ||
    existing.input.expiresAt > input.expiresAt ||
    existing.admission?.project !== input.project ||
    existing.admission?.devId !== input.devId ||
    existing.admission?.generation !== input.generation ||
    existing.admission?.attempt !== input.attempt ||
    existing.request?.project !== input.project ||
    existing.request?.queueId !== input.queueId ||
    existing.request?.generation !== input.generation ||
    existing.request?.attempt !== input.attempt ||
    existing.request?.expectedRev !== input.expectedRev ||
    existing.request?.executorId !== input.executorId ||
    existing.request?.engineeringScope?.repository !== input.repository ||
    existing.request?.engineeringScope?.sourceCommit !== input.sourceCommit ||
    hash({ ...existing.input, expiresAt: input.expiresAt }) !== hash(input)
  )
    deny();
  engineeringDescriptor({ taskRef: input.taskRef, devId: input.devId, request: existing.request, files: input.files });
  return existing;
}
