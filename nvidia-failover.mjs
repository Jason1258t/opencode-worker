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

/** Native failure may degrade a route without certifying a replay of its task. */
export function nvidiaRouteFault({ task, attempt, result, now = Date.now() } = {}) {
  const full = attempt?.model;
  const tier = Object.keys(modelTiers).find((key) => sameNvidiaTier(full, key));
  const observed = result?.nvidiaNativeTransient;
  const native =
    observed?.source === 'opencode-durable' &&
    observed.sessionId === result?.sessionId &&
    observed.model === full &&
    Number.isSafeInteger(observed.stepSeq) &&
    observed.stepSeq > 0 &&
    Number.isSafeInteger(observed.eventSeq) &&
    observed.eventSeq > observed.stepSeq &&
    failureClasses.has(observed.status) &&
    time(observed.observedAt) &&
    observed.observedAt <= result.finishedAt &&
    time(attempt?.startedAt) &&
    observed.observedAt >= attempt.startedAt
      ? observed
      : null;
  if (
    !tier ||
    attempt.provider !== provider ||
    attempt.executorId !== 'main' ||
    attempt.pilot ||
    attempt.ordinaryAdmission ||
    task?.cancelRequested ||
    task?.attempts?.at(-1)?.number !== attempt.number ||
    result?.ok !== false ||
    [401, 403, 429].includes(result.network?.status) ||
    result?.agentStarted !== true ||
    typeof result.sessionId !== 'string' ||
    !result.sessionId.startsWith('ses') ||
    result.provenance?.rootSessionId !== result.sessionId ||
    result.provenance?.queueId !== task.id ||
    !Number.isSafeInteger(task.queueGeneration) ||
    task.queueGeneration < 1 ||
    result.provenance?.queueGeneration !== task.queueGeneration ||
    result.provenance?.attemptNumber !== attempt.number ||
    !time(result.finishedAt) ||
    !time(now) ||
    result.finishedAt > now ||
    now - result.finishedAt > maxEvidenceAgeMs ||
    !native
  )
    return null;
  const after = time(result.retryAfterMs) ? result.retryAfterMs : 0;
  const observedAt = native.observedAt;
  return {
    model: full,
    tier,
    observedAt,
    notBefore: Math.min(Number.MAX_SAFE_INTEGER, observedAt + Math.max(60_000, Math.min(24 * 60 * 60_000, after))),
  };
}

/** Future untouched admission only; consumes existing readiness and never probes. */
export function planNvidiaUntouchedAdmission({
  task,
  modelSource,
  requestedTier,
  selectedModel,
  faults,
  availability,
  now = Date.now(),
} = {}) {
  if (
    modelSource !== 'auto' ||
    !ownTier(requestedTier) ||
    !Array.isArray(task?.attempts) ||
    task.attempts.length !== 0 ||
    task.recovery ||
    task.cancelRequested ||
    !time(now)
  )
    return null;
  const valid = (Array.isArray(faults) ? faults : []).filter(
    (row) =>
      row?.tier === requestedTier &&
      sameNvidiaTier(row.model, requestedTier) &&
      time(row.observedAt) &&
      row.observedAt <= now &&
      time(row.notBefore) &&
      row.notBefore >= row.observedAt &&
      now < Math.max(row.notBefore, row.observedAt + maxEvidenceAgeMs),
  );
  if (!valid.length) return null;
  const ids = modelTiers[requestedTier];
  const fresh = new Map();
  for (const id of ids) {
    const matches = (Array.isArray(availability) ? availability : [])
      .filter(
        (row) =>
          row?.id === id &&
          row.provider === provider &&
          row.tier === requestedTier &&
          time(row.checkedAt) &&
          row.checkedAt <= now &&
          now - row.checkedAt < maxEvidenceAgeMs,
      )
      .sort((a, b) => b.checkedAt - a.checkedAt);
    const top = matches[0];
    if (
      top?.status === AVAILABILITY_STATUS.available &&
      top.offered?.includes(provider) &&
      !matches.some((x) => x.checkedAt === top.checkedAt && x.status !== AVAILABILITY_STATUS.available)
    )
      fresh.set(providerModel(id), top);
  }
  const unrecovered = valid.filter((row) => {
    const evidence = fresh.get(row.model);
    return !evidence || evidence.checkedAt < row.notBefore || evidence.checkedAt <= row.observedAt;
  });
  if (!unrecovered.length) return null;
  const blocked = new Set(unrecovered.map((row) => row.model));
  const from = unrecovered.find((row) => row.model === selectedModel) ?? unrecovered[0];
  for (const id of ids) {
    const model = providerModel(id);
    if (!blocked.has(model) && fresh.has(model))
      return {
        action: 'retry',
        reason: 'future-untouched-admission',
        model,
        fromModel: from.model,
        tier: requestedTier,
        provider,
      };
  }
  return { action: 'hold', reason: 'no-fresh-same-tier-reserve' };
}

/** Positively observe allowed provider failures from the authenticated native SSE only. */
export function observeNvidiaNativeTransient({ sessionId, model } = {}) {
  let step = null;
  let latest = null;
  return {
    accept(event) {
      const row = event?.data;
      const seq = event?.durable?.seq;
      if (
        !sessionId?.startsWith('ses') ||
        row?.sessionID !== sessionId ||
        event.durable?.aggregateID !== sessionId ||
        event.durable.version !== 1 ||
        !Number.isSafeInteger(seq) ||
        seq < 1 ||
        !time(event.created) ||
        typeof row.assistantMessageID !== 'string' ||
        row.assistantMessageID.length > 120
      )
        return;
      if (event.type === 'session.step.started') {
        step =
          row.model?.providerID === provider && providerModel(row.model?.id) === model
            ? { id: row.assistantMessageID, seq, at: event.created }
            : null;
      } else if (
        ['session.retry.scheduled', 'session.step.failed'].includes(event.type) &&
        step?.id === row.assistantMessageID &&
        seq > step.seq &&
        event.created >= step.at &&
        failureClasses.has(row.error?.status) &&
        ['provider.internal', 'provider.overloaded'].includes(row.error?.type) &&
        (!latest || seq > latest.eventSeq)
      ) {
        latest = {
          source: 'opencode-durable',
          sessionId,
          model,
          stepSeq: step.seq,
          eventSeq: seq,
          status: row.error.status,
          observedAt: event.created,
        };
      }
    },
    read() {
      return latest;
    },
  };
}
