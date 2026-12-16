/**
 * Судья (оценщик) результатов теста 벤ча.
 * Версионирован и не принимает самоподтверждение без независимой проверки.
 * Нет внешних зависимостей — только встроенные модули Node.
 */

const JUDGE_VERSION = '1.0.0';

function clip(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * Оценить результат теста.
 *
 * Параметры:
 *  - test — манифест/тест (с metrics.range и skipReason);
 *  - result — результат прогона ({ score, output, error, ok });
 *  - judgeVersion — версия оценщика, произведшего результат;
 *  - independentVerification — независимая проверка (флаг отдельного evaluates).
 *
 * Возвращает { verdict: passed|failed|unverified|skipped, score, reason, evidence, judgeVersion }.
 *
 * Самоподтверждение той же версией судьи не принимается без независимой проверки:
 * при judgeVersion === judge.version и independentVerification === false вердикт не может быть 'passed'.
 */
function judge({ test, result, judgeVersion, independentVerification = false } = {}) {
  const version = String(judgeVersion ?? JUDGE_VERSION);
  const selfEvaluation = version === JUDGE_VERSION && !independentVerification;

  const baseEvidence = { selfEvaluation };

  if (!test || typeof test !== 'object' || Array.isArray(test)) {
    return {
      verdict: 'skipped',
      score: 0,
      reason: 'тест не задан',
      evidence: baseEvidence,
      judgeVersion: version,
    };
  }

  if (test.skipReason && typeof test.skipReason === 'string' && test.skipReason.trim()) {
    return {
      verdict: 'skipped',
      score: 0,
      reason: test.skipReason.trim(),
      evidence: baseEvidence,
      judgeVersion: version,
    };
  }

  if (!result || result.error || result.ok === false) {
    return {
      verdict: 'failed',
      score: 0,
      reason: result && result.error ? String(result.error) : 'результат не получен',
      evidence: { ...baseEvidence, result },
      judgeVersion: version,
    };
  }

  const metrics = test.metrics && typeof test.metrics === 'object' && !Array.isArray(test.metrics) ? test.metrics : {};
  const range =
    metrics.range && typeof metrics.range === 'object' && !Array.isArray(metrics.range) ? metrics.range : {};
  const min = Number.isFinite(range.min) ? range.min : 0;
  const max = Number.isFinite(range.max) ? range.max : 100;

  const rawScore = typeof result.score === 'number' && Number.isFinite(result.score) ? result.score : 0;
  const score = clip(rawScore, min, max);

  const passThreshold = max * 0.8;
  const machinePassed = score >= passThreshold;

  let verdict;
  let reason;

  if (selfEvaluation) {
    verdict = 'unverified';
    reason = machinePassed
      ? 'результат подтверждён той же версией судьи, требуется независимая проверка'
      : 'результат не прошёл машинную проверку';
  } else if (machinePassed) {
    verdict = 'passed';
    reason = 'результат соответствует критериям теста';
  } else {
    verdict = 'failed';
    reason = `результат ниже порога прохождения ${passThreshold}`;
  }

  return {
    verdict,
    score,
    reason,
    evidence: { ...baseEvidence, passThreshold, machinePassed, result },
    judgeVersion: version,
  };
}

judge.version = JUDGE_VERSION;
judge.pinned = true;

export { judge };
export default judge;
export { JUDGE_VERSION as version };
