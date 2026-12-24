import { validSybilRoute, validEngineeringRequestTimeout, validEngineeringRetryBudget } from './src/common/index.mjs';
import {
  isBoundedDocs,
  isBoundedEngineering,
  ordinaryProfileAssessment,
  ordinaryScopeDigest,
  qualifiesBoundedDocs,
  validatedOrdinaryProfile,
} from './ordinary-execution.mjs';
import { FREE_LLM_QUOTA_RESERVE } from './assessment.mjs';
import { queueAssignmentState } from './queue-assignment.mjs';

const positive = (n) => Number.isSafeInteger(n) && n > 0;
const identifier = (s) => typeof s === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(s);
const modelId = (s) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:./-]{0,127}$/.test(s);
const exact = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const grantKeys = [
  'version',
  'executorId',
  'model',
  'transport',
  'scopeDigest',
  'queueId',
  'devId',
  'project',
  'generation',
  'trackerRev',
  'expiresAt',
];
const quotaKeys = [
  'executorId',
  'model',
  'transport',
  'trust',
  'unknown',
  'remainingTokens',
  'observedAt',
  'expiresAt',
];
const reject = (reason) => ({ ok: false, reason });

/** Явное решение владельца, не наблюдение остатка провайдера и не разрешение запуска. */
export function validateNvidiaUnlimitedAdmission(policy) {
  if (policy === undefined || policy === null) return null;
  if (
    !exact(policy, ['model', 'transport']) ||
    !modelId(policy.model) ||
    !/^nvidia\/[a-zA-Z0-9][a-zA-Z0-9_:./-]*$/.test(policy.model) ||
    !identifier(policy.transport)
  )
    throw new Error('nvidiaUnlimitedAdmission: нужны точные NVIDIA model и transport');
  return policy;
}

export function validateSybilFreeAdmission(policy) {
  if (policy === undefined || policy === null) return null;
  if (
    !exact(policy, ['model', 'transport', 'freeUntil']) ||
    !validSybilRoute({ provider: 'sybil', ...policy }, 'freellmapi')
  )
    throw Error('sybilFreeAdmission: exact free route required');
  return policy;
}

/** Локальный бюджет задачи FreeLLMAPI, не оставшаяся квота upstream. */
export function validateFreellmapiTaskBudgetAdmission(policy) {
  if (policy === undefined || policy === null) return null;
  if (
    !exact(policy, ['transport', 'maxTaskTokens']) ||
    !identifier(policy.transport) ||
    !Number.isSafeInteger(policy.maxTaskTokens) ||
    policy.maxTaskTokens < 1 ||
    policy.maxTaskTokens > 15000
  )
    throw new Error('freellmapiTaskBudgetAdmission: нужны точный transport и maxTaskTokens от1 до15000');
  return policy;
}

/**
 * Чистая проверка согласованности доверенных входов, без подключения к запуску.
 * Не подтверждает происхождение grant/quota, не резервирует бюджет и не выполняет CAS.
 * Transport — непрозрачный идентификатор: здесь нет URL, ключей или сетевого адаптера.
 */
export function checkBoundedExecutorAdmission({
  config,
  project,
  task,
  row,
  executor,
  grant,
  quota,
  retryBudget,
  now,
} = {}) {
  let profile;
  try {
    profile = validatedOrdinaryProfile(task?.project, project, config);
  } catch {
    return reject('scope');
  }
  const engineering = isBoundedEngineering(profile);
  if (!isBoundedDocs(profile) && !engineering) return reject('scope');
  if (
    retryBudget !== undefined &&
    (!engineering || !validEngineeringRetryBudget(retryBudget, task?.queueGeneration, task?.id))
  )
    return reject('quota');
  if (
    !positive(now) ||
    typeof task?.id !== 'string' ||
    !task.id ||
    !identifier(task.project) ||
    !positive(task.devId) ||
    !positive(task.queueGeneration) ||
    task.status !== 'pending' ||
    !Array.isArray(task.attempts) ||
    task.attempts.length !== 0 ||
    task.recovery ||
    task.blockedReason ||
    task.trackerQueueHold ||
    task.cancelRequested ||
    task.waitNetwork ||
    (task.notBefore !== undefined && (!Number.isSafeInteger(task.notBefore) || task.notBefore > now)) ||
    row?.id !== task.devId ||
    row.project !== task.project ||
    row.queueGeneration !== task.queueGeneration ||
    !positive(row.rev) ||
    row.status !== 'queued' ||
    row.blockedReason ||
    row.workerMayTake !== true ||
    (engineering
      ? task.devId !== profile.devId || task.queueGeneration !== profile.generation || row.rev !== profile.expectedRev
      : !qualifiesBoundedDocs(row))
  )
    return reject('task');
  if (
    !exact(executor, ['id', 'model', 'transport', 'enabled', 'ready', 'busy']) ||
    !identifier(executor.id) ||
    !['main', 'freellmapi'].includes(executor.id) ||
    !modelId(executor.model) ||
    (engineering &&
      (executor.transport !== 'opencode' ||
        (profile.providerRoute
          ? executor.id !== 'freellmapi' || executor.model !== profile.providerRoute.model
          : !executor.model.startsWith('nvidia/')))) ||
    !identifier(executor.transport) ||
    executor.enabled !== true ||
    executor.ready !== true ||
    executor.busy !== false
  )
    return reject('executor');
  const assignment = queueAssignmentState(task);
  if (assignment.requiresPilot || !['shared', executor.id].includes(assignment.executorId)) return reject('assignment');
  const scopeDigest = ordinaryScopeDigest(task.project, profile);
  if (
    !exact(grant, grantKeys) ||
    grant.version !== 1 ||
    grant.executorId !== executor.id ||
    grant.model !== executor.model ||
    grant.transport !== executor.transport ||
    grant.scopeDigest !== scopeDigest ||
    grant.queueId !== task.id ||
    grant.devId !== task.devId ||
    grant.project !== task.project ||
    grant.generation !== task.queueGeneration ||
    grant.trackerRev !== row.rev ||
    !positive(grant.expiresAt) ||
    grant.expiresAt <= now
  )
    return reject('grant');
  const reserveTokens = ordinaryProfileAssessment(profile, {}).budget.tokens[0] * FREE_LLM_QUOTA_RESERVE;
  let unlimited = false;
  let sybil = false;
  let taskBudget = false;
  const budget = ordinaryProfileAssessment(profile, {}).budget;
  if (engineering && !validEngineeringRequestTimeout(config.engineeringRequestTimeoutMs)) return reject('quota');
  try {
    const policy = validateNvidiaUnlimitedAdmission(config.nvidiaUnlimitedAdmission);
    const nvidia = executor.model.startsWith('nvidia/');
    const sybilPolicy = validateSybilFreeAdmission(config.sybilFreeAdmission);
    sybil =
      engineering &&
      !!profile.providerRoute &&
      executor.id === 'freellmapi' &&
      sybilPolicy?.model === executor.model &&
      sybilPolicy.transport === executor.transport &&
      sybilPolicy.freeUntil === profile.providerRoute.freeUntil &&
      now < sybilPolicy.freeUntil &&
      grant.expiresAt <= sybilPolicy.freeUntil;
    unlimited = nvidia && policy?.model === executor.model && policy?.transport === executor.transport;
    const freePolicy = validateFreellmapiTaskBudgetAdmission(config.freellmapiTaskBudgetAdmission);
    taskBudget =
      profile.route !== null &&
      config.freellmapiEnabled === true &&
      freePolicy?.transport === executor.transport &&
      executor.model === 'freellmapi/' + profile.route &&
      config.boundedFreellmapiRoutes?.includes(profile.route) &&
      freePolicy.maxTaskTokens >= budget.tokens[1];
    if (
      (nvidia && !unlimited) ||
      (profile.route === null && !unlimited && !sybil) ||
      (executor.model.startsWith('sybil/') && !sybil) ||
      (executor.model.startsWith('freellmapi/') && !taskBudget)
    )
      return reject('quota');
  } catch {
    return reject('quota');
  }
  if (
    !unlimited &&
    !taskBudget &&
    !sybil &&
    (!exact(quota, quotaKeys) ||
      quota.executorId !== executor.id ||
      quota.model !== executor.model ||
      quota.transport !== executor.transport ||
      quota.trust !== 'known' ||
      quota.unknown !== false ||
      !Number.isSafeInteger(quota.remainingTokens) ||
      quota.remainingTokens < reserveTokens ||
      !positive(quota.observedAt) ||
      quota.observedAt > now ||
      !positive(quota.expiresAt) ||
      quota.expiresAt <= now ||
      quota.expiresAt - quota.observedAt > 30000)
  )
    return reject('quota');
  return {
    ok: true,
    executorId: executor.id,
    model: executor.model,
    transport: executor.transport,
    scopeDigest,
    reserveTokens: unlimited || taskBudget || sybil ? budget.tokens[1] : reserveTokens,
    ...(retryBudget !== undefined && { retryBudget: structuredClone(retryBudget) }),
    ...(engineering &&
      config.engineeringRequestTimeoutMs !== undefined && { requestTimeoutMs: config.engineeringRequestTimeoutMs }),
    ...((unlimited || taskBudget || sybil) && { taskBudget: { tokens: budget.tokens[1], timeMs: budget.timeMs[1] } }),
    ...(taskBudget && { budgetBasis: 'owner-task-budget' }),
    ...(unlimited && { budgetBasis: 'owner-unlimited' }),
    ...(sybil && { budgetBasis: 'owner-sybil-free', providerRoute: profile.providerRoute }),
    expiresAt: unlimited || taskBudget || sybil ? grant.expiresAt : Math.min(grant.expiresAt, quota.expiresAt),
  };
}
