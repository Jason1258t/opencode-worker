import { AVAILABILITY_STATUS } from './model-availability.mjs';
import { catalogId, providerModel } from './model.mjs';
import { modelTiers } from './model-tiers.mjs';
import { retryDelay } from './retry.mjs';

const provider = 'nvidia';
const maxEvidenceAgeMs = 15 * 60_000;
const ownTier = (tier) => typeof tier === 'string' && Object.hasOwn(modelTiers, tier);
const time = (value) => Number.isSafeInteger(value) && value >= 0;
const allowedTimeouts = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'TimeoutError']);
const failureClasses = new Set([502, 503, 504]);

function sameNvidiaTier(currentModel, tier) {
  if (!ownTier(tier) || typeof currentModel !== 'string' || !currentModel.startsWith(provider + '/')) return false;
  const id = catalogId(currentModel);
  return providerModel(id) === currentModel && modelTiers[tier].includes(id);
}

function classifyNetwork(network, rateLimitScope) {
  if (network?.operation !== 'model') return null;
  if (network.status === 429) return rateLimitScope === 'model' ? 'model-rate-limit' : 'provider-rate-limit';
  if (failureClasses.has(network.status)) return 'gateway-capacity';
  if (network.status == null && allowedTimeouts.has(network.cause?.code)) return 'model-response-timeout';
  return null;
}

/**
 * Plans a different NVIDIA model for a NEW automatic retry only.
 * Trusted caller must pass the native result belonging to the current terminal
 * attempt, signed/validated release disposition, and actual current config.
 * This module performs no probing, writes, model choice persistence, or retries.
 */
export function planNvidiaSameTierRetry({
  task,
  attempt,
  result,
  disposition,
  modelSource,
  requestedTier,
  availability,
  cooldownByModel = {},
  rateLimitScope = null,
  retryConfig = { retryBaseMs: 30_000, retryMaxMs: 300_000 },
  evidenceAgeMs = maxEvidenceAgeMs,
  now = Date.now(),
  random = Math.random,
} = {}) {
  const triedModel = attempt?.model;
  const prev = task?.attempts?.at(-1);
  if (
    disposition !== 'fresh-retry' ||
    modelSource !== 'auto' ||
    attempt?.provider !== provider ||
    attempt?.executorId !== 'main' ||
    attempt?.pilot ||
    attempt?.ordinaryAdmission ||
    attempt?.recovery ||
    task?.recovery ||
    task?.cancelRequested ||
    !prev ||
    prev.number !== attempt.number ||
    prev.model !== triedModel ||
    typeof task?.id !== 'string' ||
    !task.id ||
    !sameNvidiaTier(triedModel, requestedTier) ||
    result?.ok !== false ||
    result?.retryable !== true ||
    result?.resumeable === true ||
    result?.agentStarted !== false ||
    result?.toolUsed !== false ||
    result?.setupBlocked ||
    result?.dependencyBlocked ||
    result?.falseBlocker ||
    result?.sessionId ||
    result?.provenance?.rootSessionId ||
    result?.provenance?.queueId !== task.id ||
    result?.provenance?.attemptNumber !== attempt.number ||
    !time(now) ||
    !time(result?.finishedAt) ||
    result.finishedAt > now ||
    !time(task.retryCount ?? 0) ||
    !time(retryConfig.maxAttempts) ||
    (task.retryCount ?? 0) + 1 >= retryConfig.maxAttempts ||
    !time(retryConfig.retryBaseMs) ||
    !time(retryConfig.retryMaxMs)
  )
    return { action: 'unchanged' };
  const problem = classifyNetwork(result.network, rateLimitScope);
  if (!problem) return { action: 'unchanged' };

  const after = time(result.retryAfterMs) ? result.retryAfterMs : 0;
  const delay = retryDelay(retryConfig, Math.min(20, task.retryCount ?? 0), after, random());
  const notBefore = Math.max(
    time(task.notBefore) ? task.notBefore : 0,
    Math.min(Number.MAX_SAFE_INTEGER, result.finishedAt + delay),
  );
  const held = (reason) => ({ action: 'hold', reason, notBefore });
  // Unattributed 429 can be account-wide. Do not hop models to evade it.
  if (problem === 'provider-rate-limit') return held(problem);
  const tried = new Set(task.attempts.filter((a) => a.provider === provider).map((a) => a.model));
  const age = Number.isFinite(evidenceAgeMs) && evidenceAgeMs > 0 ? Math.min(evidenceAgeMs, maxEvidenceAgeMs) : 0;
  const targetTime = Math.max(now, notBefore);
  const evidence = Array.isArray(availability) ? availability : [];
  for (const id of modelTiers[requestedTier]) {
    const model = providerModel(id);
    if (model === triedModel || tried.has(model) || (cooldownByModel[model] ?? 0) > targetTime) continue;
    const records = evidence
      .filter(
        (entry) =>
          entry?.id === id &&
          entry.provider === provider &&
          entry.tier === requestedTier &&
          time(entry.checkedAt) &&
          entry.checkedAt <= now,
      )
      .sort((a, b) => b.checkedAt - a.checkedAt);
    const record = records[0];
    if (
      !record ||
      record.status !== AVAILABILITY_STATUS.available ||
      !record.offered?.includes(provider) ||
      targetTime - record.checkedAt >= age ||
      records.some((item) => item.checkedAt === record.checkedAt && item.status !== AVAILABILITY_STATUS.available)
    )
      continue;
    return {
      action: 'retry',
      reason: problem,
      model,
      fromModel: triedModel,
      tier: requestedTier,
      provider,
      notBefore,
      checkedAt: record.checkedAt,
      validUntil: record.checkedAt + age,
    };
  }
  return held('no-fresh-same-tier-reserve');
}

/** Re-evaluate the planner at dispatch too; this guard only binds shape/predecessor. */
export function sameTierRetryOverride(plan, { task, provider: lane, now = Date.now() } = {}) {
  const prev = task?.attempts?.at(-1);
  return plan?.action === 'retry' &&
    lane === provider &&
    plan.provider === lane &&
    prev?.provider === lane &&
    prev.model === plan.fromModel &&
    prev.executorId === 'main' &&
    !task.recovery &&
    !task.cancelRequested &&
    time(now) &&
    time(plan.notBefore) &&
    time(plan.validUntil) &&
    plan.notBefore <= now &&
    now < plan.validUntil &&
    plan.model !== plan.fromModel &&
    sameNvidiaTier(plan.model, plan.tier) &&
    sameNvidiaTier(plan.fromModel, plan.tier)
    ? plan.model
    : null;
}
