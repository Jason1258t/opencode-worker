/**
 * executor-assessment.mjs
 *
 * Оценка исполнителя (executor) для распределения задач — задача #683.
 *
 * Считает по executorConfig + harness + taskProfile и сложности, НЕ по общей средней
 * по модели. Для каждого исполнителя (provider + harness + версия конфига) и
 * task bucket (профиль задачи) отдельно:
 *   - first-pass acceptance — доля задач, подтверждённых приёмкой с первой попытки
 *   - regression/reopen — доля возвратов после приёмки
 *   - retries — среднее число попыток на задачу
 *   - queue/tool/model time — время в очереди, в инструментах, у модели
 *   - tokens/cost/time per accepted result — на один принятый результат
 *   - CI/coverage — прохождение проверок и покрытие
 *
 * Источники: telemetry #672 (generation_events: модель/endpoint/исполнитель/роль,
 * исход, токены, длительность, retry_index, origin) + исходы задач из трекера
 * (store attempt_results: outcome, attempts, firstAccepted, regression).
 * Неизвестное не превращается в 0/100 — статус measured/provisional/insufficient/stale
 * с n, coverage, confidence и dataAsOf. Оценки участвуют в decision trace #763.
 *
 * Читает только store.mjs и generación-события; не меняет store, не запускает задачи.
 * Политика порогов — стартовая v1 для shadow mode, конфигурируемая.
 */

/** Версия политики оценки исполнителя (входит в cache key и trace). */
export const EXECUTOR_ASSESSMENT_POLICY_VERSION = 'v1';

/** Минимальное число независимых наблюдений для измеренного значения (doc:118). */
const MIN_N_MEASURED = 30;

/** Порог покрытия, при котором значение считается provisional вместо insufficient. */
const MIN_N_PROVISIONAL = 3;

/** Качественные gate по профилю задачи (doc:118 «Матрица и назначение»). */
const QUALITY_GATE = {
  code: { qLocalLower: 70, rLower: 90 },
  interactive: { qLocalLower: 70, rLower: 90 },
  review: { qLocalLower: 80, rLower: 95 },
  research: { qLocalLower: 80, rLower: 95 },
};

/** Веса утилитарной функции U по профилю (doc:118). */
const UTILITY_WEIGHTS = {
  code: { q: 0.6, r: 0.25, s: 0.15 },
  interactive: { q: 0.5, r: 0.2, s: 0.3 },
  review: { q: 0.75, r: 0.2, s: 0.05 },
  research: { q: 0.6, r: 0.25, s: 0.15 },
};

/** Статус измерения исполнителя. */
export const ASSESS_STATUS = {
  measured: 'measured', // достаточно наблюдений, не устарело
  provisional: 'provisional', // мало наблюдений — только bootstrap/тестовые задания
  insufficient: 'insufficient', // нет данных
  stale: 'stale', // данные устарели (model/harness/config変更)
};

/** Текущее время (ms). */
function now() {
  return Date.now();
}

/** Скользящее среднее. */
function mean(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** Wilson 95% lower bound для доли успеха (doc:118). n>=30 — минимальная выборка. */
function wilsonLowerBound(successes, total, z = 1.96) {
  if (!total) return null;
  const phat = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = phat + (z * z) / (2 * total);
  const margin = (z / denominator) * Math.sqrt((phat * (1 - phat) + (z * z) / (4 * total)) / total);
  return Math.max(0, Math.min(1, (centre - margin) / denominator));
}

/** Нормализовать метрику в оценку 0..100 с anchors good/bad (lower-is-better). */
function lowerIsBetter(value, good, bad) {
  if (value === null || value === undefined) return null;
  return 100 * Math.min(1, Math.max(0, (bad - value) / (bad - good)));
}

/** Обрезать до 2 знаков. */
function round2(value) {
  if (value === null || value === undefined) return null;
  return Math.round(value * 100) / 100;
}

/**
 * Сырьё метрик исполнителя, собранное из телеметрии #672 и исходов задач.
 * @typedef {object} ExecutorRawMetrics
 * @property {string} executor — идентификатор исполнителя (provider+harness+configVersion)
 * @property {string} harness — 'opencode' и т.п.
 * @property {string} taskBucket — профиль задачи: code|interactive|review|research
 * @property {number} nTasks — число задач исполнителя
 * @property {number} nAccepted — число принятых приёмкой задач
 * @property {number} nFirstPass — число задач, принятых с первой попытки (без регрессии)
 * @property {number} nRegressed — число регрессий/реопенов после приёмки
 * @property {number} totalAttempts — всего попыток
 * @property {number[]} attemptCounts — число попыток по задачам
 * @property {number[]} queueMs — время в очереди по задачам (мс)
 * @property {number[]} toolMs — время работы инструментов по задачам (мс)
 * @property {number[]} modelMs — время модели по задачам (мс)
 * @property {number[]} tokensPerTask — токенов по задачам
 * @property {number} totalTokens — сумма токенов
 * @property {object} generationByOrigin — шаги генерации по origin: live|probe|benchmark
 * @property {object} generationByOutcome — шаги по исходу: completed|failed
 * @property {number} totalDurationMs — суммарное время шагов генерации (мс)
 * @property {number} totalErrors — ошибки шагов генерации
 * @property {number} totalRetries — сумма retry_index
 * @property {number} nSteps — число шагов генерации
 * @property {number} measuredAt — время сбора метрик
 * @property {string[]} sources — источники данных (telemetry#672, tracker, ci, coverage)
 */

/**
 * Собрать сырьё метрик исполнителя из store и опциональных внешних источников.
 * @param {object} params
 * @param {import('./store.mjs').Store} params.store — Store (generation_events, attempt_results)
 * @param {string} params.executor — исполнитель
 * @param {string} params.harness — harness
 * @param {string} params.taskBucket — профиль задачи
 * @param {string} params.configVersion — версия конфига исполнителя
 * @param {number} params.since — только события после этого времени (мс)
 * @param {object} params.ci — {passed, total} или null
 * @param {object} params.coverage — {lines, branches, functions} или null
 * @returns {ExecutorRawMetrics}
 */
function timings(values) {
  const valid = values.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const at = (p) => (valid.length ? valid[Math.ceil(p * valid.length) - 1] : null);
  return { n: valid.length, p50Ms: at(0.5), p90Ms: at(0.9) };
}

export function collectExecutorMetrics({
  store,
  executor,
  harness = null,
  taskBucket = null,
  configVersion = null,
  taskClass = null,
  executionProfile = null,
  since = 0,
  project = null,
  model = null,
  ci = null,
  coverage = null,
} = {}) {
  if (!store) throw new Error('collectExecutorMetrics: нужен store');
  const started = now();

  let attempts = [];
  if (typeof store.attemptResultsByExecutor === 'function') {
    attempts = store.attemptResultsByExecutor(executor);
  } else if (Array.isArray(store.allAttemptResults ? store.allAttemptResults() : null)) {
    attempts = store.allAttemptResults().filter((a) => a.result && a.result.executor === executor);
  }
  // generation_events агрегируются по executor (store.generationAggregations по executor).
  const genRows =
    typeof store.generationAggregates === 'function'
      ? store.generationAggregates({ executor, project, model, since })
      : [];

  let nTasks = 0;
  let nAccepted = 0;
  let nAcceptanceObserved = 0;
  let nFirstPassObserved = 0;
  let nRegressionObserved = 0;
  const stageOutcome = { runner: {}, check: {}, delivery: {}, acceptance: {} };
  const measure = (stage, value) => (stageOutcome[stage][value] = (stageOutcome[stage][value] ?? 0) + 1);
  let nFirstPass = 0;
  let nRegressed = 0;
  let totalAttempts = 0;
  const attemptCounts = [];
  const queueMs = [];
  const activeMs = [];
  const wallMs = [];
  const toolMs = [];
  const modelMs = [];
  const tokensPerTask = [];
  let totalTokens = 0;
  // Время самого свежего известного наблюдения (для статуса stale).
  let newestObserved = 0;

  for (const attempt of attempts) {
    if (since && attempt.finalizedAt && attempt.finalizedAt < since) continue;
    const result = attempt.result || {};
    if (
      (project && result.project !== project) ||
      (model && result.model !== model) ||
      (harness && result.harness !== harness) ||
      (taskBucket && result.taskBucket !== taskBucket) ||
      (configVersion && result.configVersion !== configVersion) ||
      (taskClass && result.taskClass !== taskClass) ||
      (executionProfile && result.executionProfile !== executionProfile)
    )
      continue;
    nTasks += 1;
    const accepted = result.accepted === true;
    const firstPass = result.firstAccepted === true;
    const regressed = result.regressed === true;
    if (typeof result.accepted === 'boolean') nAcceptanceObserved++;
    if (typeof result.firstAccepted === 'boolean') nFirstPassObserved++;
    if (typeof result.regressed === 'boolean') nRegressionObserved++;
    measure('runner', ['completed', 'failed'].includes(result.runnerOutcome) ? result.runnerOutcome : 'unknown');
    measure('check', typeof result.checkPassed === 'boolean' ? (result.checkPassed ? 'passed' : 'failed') : 'unknown');
    measure(
      'delivery',
      typeof result.delivered === 'boolean' ? (result.delivered ? 'delivered' : 'failed') : 'unknown',
    );
    measure('acceptance', typeof result.accepted === 'boolean' ? (accepted ? 'accepted' : 'rejected') : 'unknown');
    if (accepted) nAccepted += 1;
    if (firstPass) nFirstPass += 1;
    if (regressed) nRegressed += 1;
    const count = Number.isFinite(attempt.attempts) ? attempt.attempts : 1;
    totalAttempts += count;
    attemptCounts.push(count);
    if (result.queueTiming === 'observed-ready-v1' && Number.isFinite(result.queueMs) && result.queueMs >= 0)
      queueMs.push(result.queueMs);
    if (typeof result.activeMs === 'number') activeMs.push(result.activeMs);
    if (typeof result.wallMs === 'number') wallMs.push(result.wallMs);
    if (typeof result.toolMs === 'number') toolMs.push(result.toolMs);
    if (typeof result.modelMs === 'number') modelMs.push(result.modelMs);
    if (typeof result.tokens === 'number') {
      tokensPerTask.push(result.tokens);
      totalTokens += result.tokens;
    }
    if (Number.isFinite(attempt.finalizedAt) && attempt.finalizedAt > newestObserved)
      newestObserved = attempt.finalizedAt;
  }

  let genSteps = 0;
  let genRetries = 0;
  let genErrors = 0;
  let genDuration = 0;
  let genTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const generationByOrigin = { live: 0, probe: 0, benchmark: 0 };
  const generationByOutcome = { completed: 0, failed: 0, cancelled: 0, unknown: 0 };

  for (const row of genRows) {
    if (since && row.lastAt && row.lastAt < since) continue;
    if (
      (harness && row.harness !== harness) ||
      (taskBucket && row.taskBucket !== taskBucket) ||
      (configVersion && row.configVersion !== configVersion) ||
      (taskClass && row.taskClass !== taskClass) ||
      (executionProfile && row.executionProfile !== executionProfile)
    )
      continue;
    if (row.sampleKind !== 'physical-call' || row.origin !== 'live') continue;
    genSteps += row.samples || 0;
    genErrors += row.errors || 0;
    genRetries += row.retries || 0;
    genDuration += row.durationMs || 0;
    const t = row.tokens || {};
    genTokens.input += t.input || 0;
    genTokens.output += t.output || 0;
    genTokens.reasoning += t.reasoning || 0;
    genTokens.cacheRead += t.cacheRead || 0;
    genTokens.cacheWrite += t.cacheWrite || 0;
    generationByOrigin[row.origin || 'live'] = (generationByOrigin[row.origin || 'live'] || 0) + (row.steps || 0);
    for (const outcome of Object.keys(generationByOutcome)) generationByOutcome[outcome] += row[outcome] ?? 0;
    if (Number.isFinite(row.lastAt) && row.lastAt > newestObserved) newestObserved = row.lastAt;
  }

  const measuredAt = newestObserved || started;

  return {
    executor,
    harness,
    taskBucket,
    configVersion,
    taskClass,
    executionProfile,
    nTasks,
    nAccepted,
    nAcceptanceObserved,
    nFirstPassObserved,
    nRegressionObserved,
    stageOutcome,
    nFirstPass,
    nRegressed,
    totalAttempts,
    attemptCounts,
    queueMs,
    timings: { queue: timings(queueMs), active: timings(activeMs), wall: timings(wallMs) },
    toolMs,
    modelMs,
    tokensPerTask,
    totalTokens,
    generationByOrigin,
    generationByOutcome,
    nSteps: genSteps,
    totalDurationMs: genDuration,
    totalErrors: genErrors,
    totalRetries: genRetries,
    measuredAt,
    sources: [
      genSteps ? 'telemetry#672' : null,
      nAcceptanceObserved ? 'acceptance' : null,
      ci ? 'ci' : null,
      coverage ? 'coverage' : null,
    ].filter(Boolean),
    ci,
    coverage,
  };
}

/**
 * Оценка исполнителя из сырья метрик.
 * @param {ExecutorRawMetrics} raw
 * @param {object} opts — {taskProfile, complexity, freshnessMs, anchors}
 * @returns {object} оценка исполнителя
 */
export function assessExecutor(raw, opts = {}) {
  const { taskProfile = 'code', complexity = 3, freshnessMs = 24 * 60 * 60 * 1000, anchors = {} } = opts;
  const nowTs = now();
  const stale = raw.measuredAt && nowTs - raw.measuredAt > freshnessMs;

  // Базовые доли (неизвестное — null, не 0/100).
  const firstPassN = raw.nFirstPassObserved ?? 0;
  const acceptanceN = raw.nAcceptanceObserved ?? 0;
  const regressionN = raw.nRegressionObserved ?? 0;
  const firstPassRate = firstPassN ? raw.nFirstPass / firstPassN : null;
  const acceptanceRate = acceptanceN ? raw.nAccepted / acceptanceN : null;
  const regressionRate = regressionN ? raw.nRegressed / regressionN : null;
  const avgAttempts = raw.totalAttempts ? raw.totalAttempts / Math.max(1, raw.nTasks) : null;

  // Время и токены на принятый результат.
  const acceptedCount = raw.nAccepted || 0;
  const tokensPerAccepted = acceptedCount && raw.tokensPerTask.length ? raw.totalTokens / acceptedCount : null;
  const timePerAcceptedMs = acceptedCount && raw.nSteps ? raw.totalDurationMs / acceptedCount : null;

  // Оценка скорости (doc:118): S = 0.4·L + 0.3·T + 0.3·D.
  const avgModelMs = raw.modelMs.length ? mean(raw.modelMs) : null;
  const avgToolMs = raw.toolMs.length ? mean(raw.toolMs) : null;
  const avgQueueMs = raw.queueMs.length ? mean(raw.queueMs) : null;

  // Стабильность R = успешные/валидные физические вызовы (telemetry outcome completed).
  const completedCalls = genCompletedSafe(raw);
  const totalCalls = completedCalls + (raw.generationByOutcome?.failed ?? 0);
  const rRaw = totalCalls ? completedCalls / totalCalls : null;

  // Качество Qlocal = first-pass acceptance (production evidence #696).
  const qLocal = firstPassRate !== null ? firstPassRate * 100 : null;

  // Статус измерения.
  let status = ASSESS_STATUS.insufficient;
  if (firstPassN >= MIN_N_MEASURED && !stale) status = ASSESS_STATUS.measured;
  else if (firstPassN >= MIN_N_PROVISIONAL && !stale) status = ASSESS_STATUS.provisional;
  else if (stale && raw.nTasks > 0) status = ASSESS_STATUS.stale;

  // Confidence и coverage.
  const confidence = raw.nTasks ? Math.min(1, raw.nTasks / MIN_N_MEASURED) : 0;
  const coveragePct = raw.nTasks
    ? Math.min(100, Math.round((raw.nTasks / Math.max(MIN_N_MEASURED, raw.nTasks)) * 100))
    : 0;

  // Gate качества по профилю (doc:118).
  const gate = QUALITY_GATE[taskProfile] || QUALITY_GATE.code;
  const qLocalLower = qLocal !== null ? wilsonLowerBound(raw.nFirstPass, firstPassN) * 100 : null;
  const rLower = rRaw !== null ? wilsonLowerBound(completedCalls, totalCalls) * 100 : null;
  const passesGate = qLocalLower !== null ? qLocalLower >= gate.qLocalLower : false;
  const stableEnough = rLower !== null ? rLower >= gate.rLower : false;

  // Утилитарная функция U (doc:118).
  const weights = UTILITY_WEIGHTS[taskProfile] || UTILITY_WEIGHTS.code;
  const qNorm = qLocal !== null ? qLocal : 0;
  const rNorm = rRaw !== null ? rRaw * 100 : 0;
  const sNorm =
    avgModelMs !== null ? lowerIsBetter(avgModelMs, anchors.goodLatencyMs ?? 2000, anchors.badLatencyMs ?? 20000) : 0;
  const utility = weights.q * qNorm + weights.r * rNorm + weights.s * sNorm;

  return {
    policyVersion: EXECUTOR_ASSESSMENT_POLICY_VERSION,
    executor: raw.executor,
    harness: raw.harness,
    taskBucket: raw.taskBucket,
    configVersion: raw.configVersion,
    taskProfile,
    complexity,
    status,
    n: raw.nTasks,
    nAccepted: acceptedCount,
    nAcceptanceObserved: acceptanceN,
    nFirstPassObserved: firstPassN,
    stageOutcome: raw.stageOutcome ?? null,
    timings: raw.timings ?? null,
    nFirstPass: raw.nFirstPass,
    nRegressed: raw.nRegressed,
    firstPassRate: round2(firstPassRate !== null ? firstPassRate * 100 : null),
    acceptanceRate: round2(acceptanceRate !== null ? acceptanceRate * 100 : null),
    regressionRate: round2(regressionRate !== null ? regressionRate * 100 : null),
    avgAttempts: round2(avgAttempts),
    tokensPerAccepted: round2(tokensPerAccepted),
    timePerAcceptedMs: round2(timePerAcceptedMs),
    avgModelMs: round2(avgModelMs),
    avgToolMs: round2(avgToolMs),
    avgQueueMs: round2(avgQueueMs),
    qLocal: round2(qLocal),
    qLocalLower: round2(qLocalLower),
    rRaw: round2(rRaw !== null ? rRaw * 100 : null),
    rLower: round2(rLower),
    utility: round2(utility),
    passesGate,
    stableEnough,
    confidence: round2(confidence),
    coverage: coveragePct,
    measuredAt: raw.measuredAt,
    dataAsOf: raw.measuredAt,
    stale,
    sources: [...raw.sources],
    gate,
    weights,
  };
}

function genCompletedSafe(raw) {
  const v = raw.generationByOutcome && raw.generationByOutcome.completed;
  return typeof v === 'number' ? v : 0;
}

/**
 * Decision trace для #763: кандидаты, отказы с причинами, выбранный/fallback,
 * policyVersion, dataAsOf, неопределённость. Не скрывает gate агрегатом.
 * @param {object} params
 * @returns {object} trace
 */
export function executorTrace({
  candidates = [],
  selected = null,
  fallback = null,
  reason = '',
  dataAsOf = now(),
  uncertainty = '',
} = {}) {
  return {
    traceVersion: EXECUTOR_ASSESSMENT_POLICY_VERSION,
    dataAsOf,
    candidateCount: candidates.length,
    candidates: candidates.map((c) => ({
      executor: c.executor,
      tier: c.tier,
      utility: c.utility,
      passesGate: c.passesGate,
      stableEnough: c.stableEnough,
      status: c.status,
      n: c.n,
      confidence: c.confidence,
      rejectionReason: c.rejectionReason || null,
    })),
    selected: selected ? { executor: selected.executor, utility: selected.utility, tier: selected.tier } : null,
    fallback: fallback ? { executor: fallback.executor, utility: fallback.utility, tier: fallback.tier } : null,
    reason,
    uncertainty,
    policyVersion: EXECUTOR_ASSESSMENT_POLICY_VERSION,
  };
}

export { ASSESS_STATUS as status, EXECUTOR_ASSESSMENT_POLICY_VERSION as policyVersion };
