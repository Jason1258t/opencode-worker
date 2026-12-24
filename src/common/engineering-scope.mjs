import { createHash } from 'node:crypto';

// A production wire descriptor, not a launch permission. Every caller must
// separately establish the authority and custody of the descriptor.
export const ENGINEERING_PROFILE = 'bounded-engineering-v1';
// Engineering source/result bounds do not alter the docs or ordinary protocol.
export const ENGINEERING_FILE_BYTES = 64 * 1024;
export const ENGINEERING_TOTAL_BYTES = 192 * 1024;
export const ENGINEERING_DOCUMENT_BYTES = 512 * 1024;
export const ENGINEERING_EVIDENCE_PAYLOAD_BYTES = 1280 * 1024;
export const ENGINEERING_EVIDENCE_BYTES = 2 * 1024 * 1024;
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const pos = (n) => Number.isSafeInteger(n) && n > 0;
const hex40 = /^[0-9a-f]{40}$/;
const hex64 = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const projectId = /^[a-z][a-z0-9-]{0,40}$/;
const repositoryId = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
const deny = () => {
  throw Error('Не подтверждён инженерный scope');
};
const hash = (x) => createHash('sha256').update(x).digest('hex');
export function canonicalEngineeringJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalEngineeringJson).join(',') + ']';
  if (v && typeof v === 'object')
    return (
      '{' +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonicalEngineeringJson(v[k]))
        .join(',') +
      '}'
    );
  return JSON.stringify(v);
}
// A drained physical failure is distinct from an unused reservation. The
// root lifecycle obtains this historical terminal observation independently;
// signed downstream roles verify its exact enrollment and manager identity.
export function validDispatchedEngineeringFailure(candidate, e) {
  const t = candidate?.failureEvidence;
  return (
    candidate?.dispatchedNoEffect === true &&
    candidate.dispatchedFailureNoResult === true &&
    exact(t, ['admission', 'invocation', 'boot', 'cgroup', 'phase', 'exit']) &&
    canonicalEngineeringJson(t.admission) === canonicalEngineeringJson(e?.admission) &&
    typeof e?.admission?.id === 'string' &&
    /^[a-f0-9]{32}$/.test(e.admission.id) &&
    t.invocation === candidate.invocation &&
    /^[a-f0-9]{32}$/.test(t.invocation ?? '') &&
    t.boot === candidate.boot &&
    uuid.test(t.boot ?? '') &&
    t.cgroup === '/system.slice/ocw-supervised-' + e.admission.id + '.service' &&
    t.phase === 'definitive-process-failure' &&
    Number.isSafeInteger(t.exit) &&
    t.exit > 0 &&
    t.exit <= 255 &&
    /^[1-9]\d*$/.test(String(candidate.pid)) &&
    exact(candidate.artifact, ['sourceCommit', 'changes']) &&
    candidate.artifact.sourceCommit === e.request?.engineeringScope?.sourceCommit &&
    Array.isArray(candidate.artifact.changes) &&
    candidate.artifact.changes.length === 0
  );
}
export function engineeringSourcePath(v) {
  return (
    typeof v === 'string' &&
    v.length <= 160 &&
    !v.includes('..') &&
    /^(?:[a-zA-Z0-9][a-zA-Z0-9_-]*\/)*[a-zA-Z0-9][a-zA-Z0-9_.-]*\.mjs$/.test(v) &&
    !/(?:^|[/.\-_])(?:secret|credential|private|token|key|password|opencode)(?:[/.\-_]|$)/i.test(v)
  );
}
export function validEngineeringFiles(v) {
  return (
    Array.isArray(v) &&
    v.length >= 1 &&
    v.length <= 6 &&
    v.every(engineeringSourcePath) &&
    v.every((file, i) => i === 0 || v[i - 1] < file)
  );
}
export function engineeringDestination({ project, devId, generation, attempt, invocation }) {
  if (!projectId.test(project ?? '') || ![devId, generation, attempt].every(pos) || !uuid.test(invocation ?? ''))
    deny();
  return 'refs/heads/ocw/' + project + '/' + [devId, generation, attempt, invocation.slice(0, 12)].join('-');
}
export const SYBIL_FREE_UNTIL = Date.parse('2026-12-31T10:00:00Z');
export const SYBIL_MODELS = Object.freeze([
  'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1214',
  'sybil/deepseek-ai/DeepSeek-V4.1-Flash-1017',
]);
export function validSybilRoute(route, executorId) {
  return (
    executorId === 'freellmapi' &&
    exact(route, ['provider', 'model', 'transport', 'freeUntil']) &&
    route.provider === 'sybil' &&
    SYBIL_MODELS.includes(route.model) &&
    route.transport === 'opencode' &&
    pos(route.freeUntil) &&
    route.freeUntil <= SYBIL_FREE_UNTIL
  );
}
export function validateEngineeringScope(request, devId) {
  const s = request?.engineeringScope;
  if (
    request?.profileId !== ENGINEERING_PROFILE ||
    !exact(s, [
      'sourceCommit',
      'repository',
      'destinationRef',
      'scopeSha256',
      ...(Object.hasOwn(s ?? {}, 'providerRoute') ? ['providerRoute'] : []),
    ]) ||
    (Object.hasOwn(s ?? {}, 'providerRoute') && !validSybilRoute(s.providerRoute, request.executorId)) ||
    !hex40.test(s.sourceCommit ?? '') ||
    !repositoryId.test(s.repository ?? '') ||
    s.repository.endsWith('.git') ||
    s.repository.includes('..') ||
    !hex64.test(s.scopeSha256 ?? '') ||
    s.destinationRef !== engineeringDestination({ ...request, devId }) ||
    request.branch !== s.destinationRef.slice('refs/heads/'.length)
  )
    deny();
  return {
    sourceCommit: s.sourceCommit,
    repository: s.repository,
    destinationRef: s.destinationRef,
    scopeSha256: s.scopeSha256,
    ...(s.providerRoute && {
      providerRoute: {
        provider: s.providerRoute.provider,
        model: s.providerRoute.model,
        transport: s.providerRoute.transport,
        freeUntil: s.providerRoute.freeUntil,
      },
    }),
  };
}
export function engineeringDescriptor({ taskRef, devId, request, files }) {
  const s = validateEngineeringScope(request, devId);
  const { project, executorId, queueId, generation, attempt, expectedRev, claimIdentity, invocation } = request;
  if (
    typeof taskRef !== 'string' ||
    !/^tfc:[\w.-]+\/[\w.-]+:[1-9]\d*$/.test(taskRef) ||
    !taskRef.endsWith(':' + devId) ||
    !['main', 'freellmapi'].includes(executorId) ||
    ![queueId, claimIdentity, invocation].every((x) => typeof x === 'string' && uuid.test(x)) ||
    !pos(expectedRev) ||
    !Number.isSafeInteger(expectedRev + 1) ||
    !validEngineeringFiles(files)
  )
    deny();
  const descriptor = {
    schema: 1,
    profileId: ENGINEERING_PROFILE,
    taskRef,
    project,
    repository: s.repository,
    sourceCommit: s.sourceCommit,
    destinationRef: s.destinationRef,
    executorId,
    queueId,
    generation,
    attempt,
    expectedRev,
    claimIdentity,
    invocation,
    files: [...files],
    ...(s.providerRoute && { providerRoute: s.providerRoute }),
  };
  if (hash(canonicalEngineeringJson(descriptor)) !== s.scopeSha256) deny();
  return descriptor;
}
// Producer's ordinary-review artifact JSON ordering is part of the production
// approval contract. Do not silently normalize it before calculating its hash.
export function engineeringArtifactHash(descriptor, artifact) {
  if (
    !exact(artifact, ['sourceCommit', 'changes']) ||
    artifact.sourceCommit !== descriptor.sourceCommit ||
    !Array.isArray(artifact.changes) ||
    artifact.changes.length < 1 ||
    artifact.changes.length > descriptor.files.length ||
    new Set(artifact.changes.map((c) => c?.file)).size !== artifact.changes.length
  )
    deny();
  let bytes = 0;
  for (const c of artifact.changes) {
    if (
      !exact(c, ['file', 'before', 'after', 'content']) ||
      !descriptor.files.includes(c.file) ||
      !hex64.test(c.before ?? '') ||
      !hex64.test(c.after ?? '') ||
      c.before === c.after ||
      typeof c.content !== 'string' ||
      c.content.includes('\0') ||
      Buffer.from(c.content).toString('utf8') !== c.content ||
      Buffer.byteLength(c.content) > ENGINEERING_FILE_BYTES ||
      hash(c.content) !== c.after
    )
      deny();
    bytes += Buffer.byteLength(c.content);
    if (bytes > ENGINEERING_TOTAL_BYTES) deny();
  }
  const serialized = JSON.stringify(artifact);
  if (Buffer.byteLength(serialized) > ENGINEERING_DOCUMENT_BYTES) deny();
  return hash(serialized);
}
export function validateEngineeringEffect(request, devId, descriptor, artifact, effect) {
  const s = validateEngineeringScope(request, devId);
  if (
    !exact(effect, [
      'kind',
      'repository',
      'destinationRef',
      'sourceCommit',
      'resultCommit',
      'artifactSha256',
      'scopeSha256',
    ]) ||
    effect.kind !== 'git-branch-created-v1' ||
    effect.repository !== s.repository ||
    effect.destinationRef !== s.destinationRef ||
    effect.sourceCommit !== s.sourceCommit ||
    effect.scopeSha256 !== s.scopeSha256 ||
    !hex40.test(effect.resultCommit ?? '') ||
    effect.resultCommit === s.sourceCommit ||
    effect.artifactSha256 !== engineeringArtifactHash(descriptor, artifact)
  )
    deny();
  return effect;
}
// Short physical-launch authorization is distinct from the root-approved
// engineering admission lease. It binds the independently verified consume
// receipt and never extends the absolute admission/free deadline.
export function validEngineeringLaunchAuthorization(value, absoluteExpiresAt, now = Date.now()) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === 'issuedAt,receiptSha256,validUntil' &&
    Number.isSafeInteger(value.issuedAt) &&
    Number.isSafeInteger(value.validUntil) &&
    Number.isSafeInteger(absoluteExpiresAt) &&
    Number.isSafeInteger(now) &&
    value.issuedAt > 0 &&
    value.issuedAt <= now &&
    value.validUntil > now &&
    value.validUntil <= absoluteExpiresAt &&
    value.validUntil - value.issuedAt <= 120000 &&
    typeof value.receiptSha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(value.receiptSha256)
  );
}
