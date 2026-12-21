/**
 * Сквозной прогон-конвейер бенча (подзадача 6).
 *
 * Конвейер для одного теста:
 *   загрузить/валидировать манифест → проверить совместимость (isCompatible)
 *   → отобрать тесты (selectTests) → для каждого теста:
 *     проверить кеш (cache.get) → при промахе gateway.run → дождаться gateway.result
 *     → сохранить в кеш (cache.set) → оценить судьёй (judge.judge) → проверить smoke (runSmoke).
 *
 * Сбор результата: вердикты по тестам, итоговый verdict (passed/failed/unverified/skipped),
 * score, evidence, артефакты. Изменение prompt/config/dataset даёт новый ключ кеша.
 * cancel/ошибка/недоступность не дают вердикта passed.
 *
 * Нет внешних зависимостей — только встроенные модули Node.
 */

import { validateManifest } from './manifest.mjs';
import { isCompatible } from './registry.mjs';
import { selectTests } from './selector.mjs';
import { cacheKey } from './cache.mjs';
import { version as judgeVersion } from './judge.mjs';
import { runSmoke } from './smoke.mjs';

const POLL_INTERVAL_MS = 50;

function nowIso() {
  return new Date().toISOString();
}

/**
 * Подождать завершения прогона в шлюзе (опрос статуса, без выхода за таймаут).
 * Проверяет сигнал отмены на каждой итерации. Возвращает результат
 * gateway.result({ runId }) или отмену/ошибку таймаута.
 */
async function waitForResult(gateway, runId, timeoutMs, signal) {
  const deadline = Date.now() + Math.max(timeoutMs, 1000);
  let lastStatus = null;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) {
      return { ok: false, status: 'cancelled', error: 'отменено', lastStatus };
    }
    const st = gateway.status({ runId });
    if (st.ok) lastStatus = st.status;
    if (st.ok && ['completed', 'failed', 'timeout', 'cancelled'].includes(st.status)) {
      return gateway.result({ runId });
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return { ok: false, status: lastStatus || 'timeout', error: 'превышен таймаут ожидания результата', lastStatus };
}

/** Проверить, не отменён ли прогон по сигналу. */
function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    const error = new Error('прогон отменён');
    error.name = 'AbortError';
    throw error;
  }
}

/**
 * Запустить один тест через конвейер с учётом кеша.
 * Возвращает { test, cached, runResult, judgeVerdict, smokeVerdict, error }.
 */
async function runTestThroughPipeline({
  test,
  gateway,
  cache,
  modelRevision,
  provider,
  harness,
  config,
  sampling,
  seed,
  datasetVersion,
  judgeFn,
  smokeOpts,
  smokeFn,
  signal,
}) {
  throwIfAborted(signal);

  const adapterPath = test && typeof test.adapter === 'string' ? test.adapter : undefined;
  const input = test && test.input !== undefined ? test.input : {};
  const testId = test && test.id ? String(test.id) : 'unknown';

  // Ключ кеша включает вход (prompt/текст), ревизию модели, провайдера, шлюз,
  // harness/config, sampling, seed и версию датасета — изменение любого из
  // этих компонентов инвалидирует старый кеш.
  const key = cacheKey({
    promptOrInput: input,
    modelRevision,
    provider,
    gateway: 'gateway',
    harness,
    config,
    sampling,
    seed,
    datasetVersion,
  });

  // 1. Проверить кеш.
  const cachedEntry = cache ? cache.get(key) : null;
  if (cachedEntry) {
    const runResult = {
      ok: true,
      status: 'completed',
      score: cachedEntry.value && cachedEntry.value.score !== undefined ? cachedEntry.value.score : cachedEntry.value,
      output:
        cachedEntry.value && cachedEntry.value.output !== undefined ? cachedEntry.value.output : cachedEntry.value,
      artifact: cachedEntry.rawArtifact ?? null,
      error: cachedEntry.value && cachedEntry.value.error !== undefined ? cachedEntry.value.error : null,
    };
    const judgeVerdict = judgeFn
      ? judgeFn({ test, result: runResult, judgeVersion, independentVerification: true })
      : { verdict: 'skipped', score: 0, reason: 'судья не задан', judgeVersion };
    let smokeVerdict = { verdict: 'skipped', score: 0, reason: 'smoke не запущен' };
    try {
      smokeVerdict = await smokeFn({ ...smokeOpts, test, judge: judgeFn });
    } catch (error) {
      smokeVerdict = { verdict: 'failed', score: 0, reason: `smoke ошибка: ${error.message}` };
    }
    return { test, cached: true, key, runResult, judgeVerdict, smokeVerdict };
  }

  throwIfAborted(signal);

  // 2. Промах кеша — запустить адаптер через шлюз.
  if (!adapterPath) {
    const runResult = { ok: false, status: 'failed', error: 'адаптер теста не указан' };
    const judgeVerdict = judgeFn
      ? judgeFn({ test, result: runResult, judgeVersion, independentVerification: true })
      : { verdict: 'failed', score: 0, reason: 'судья не задан', judgeVersion };
    return {
      test,
      cached: false,
      key,
      runResult,
      judgeVerdict,
      smokeVerdict: { verdict: 'failed', score: 0, reason: 'адаптер не указан' },
    };
  }

  let started;
  try {
    started = gateway.run({
      testId,
      adapter: adapterPath,
      input,
      config: { timeoutMs: config && config.timeoutMs ? config.timeoutMs : 30000 },
    });
  } catch (error) {
    const runResult = { ok: false, status: 'failed', error: `ошибка запуска адаптера: ${error.message}` };
    const judgeVerdict = judgeFn
      ? judgeFn({ test, result: runResult, judgeVersion, independentVerification: true })
      : { verdict: 'failed', score: 0, reason: 'судья не задан', judgeVersion };
    return {
      test,
      cached: false,
      key,
      runResult,
      judgeVerdict,
      smokeVerdict: { verdict: 'failed', score: 0, reason: `запуск: ${error.message}` },
    };
  }

  if (!started.ok) {
    const runResult = { ok: false, status: 'failed', error: started.error || 'прогон не запущен' };
    const judgeVerdict = judgeFn
      ? judgeFn({ test, result: runResult, judgeVersion, independentVerification: true })
      : { verdict: 'failed', score: 0, reason: 'судья не задан', judgeVersion };
    return {
      test,
      cached: false,
      key,
      runResult,
      judgeVerdict,
      smokeVerdict: { verdict: 'failed', score: 0, reason: started.error || 'прогон не запущен' },
    };
  }

  throwIfAborted(signal);

  // 3. Дождаться результата.
  const timeoutMs = config && Number.isFinite(config.timeoutMs) ? config.timeoutMs : 30000;
  const result = await waitForResult(gateway, started.runId, timeoutMs, signal);

  throwIfAborted(signal);

  if (result.status === 'cancelled') {
    return {
      test,
      cached: false,
      key,
      runResult: { ok: false, status: 'cancelled', error: result.error || 'отменено' },
      judgeVerdict: { verdict: 'unverified', score: 0, reason: 'прогон отменён', judgeVersion },
      smokeVerdict: { verdict: 'skipped', score: 0, reason: 'прогон отменён' },
    };
  }

  // 4. Сохранить в кеш при успешном завершении.
  if (cache && result.ok && result.status === 'completed') {
    try {
      cache.set(
        key,
        { score: result.score, output: result.output, error: result.error },
        {
          modelRevision,
          provider,
          gateway: 'gateway',
          harness,
          config,
          sampling,
          seed,
          datasetVersion,
          evaluatorVersion: judgeVersion,
          createdAt: nowIso(),
        },
        result.artifact ?? null,
      );
    } catch {
      // запись в кеш не должна ломать прогон
    }
  }

  const runResult = {
    ok: result.ok && result.status === 'completed',
    status: result.status,
    score: result.score,
    output: result.output,
    artifact: result.artifact ?? null,
    error: result.error || null,
  };

  // 5. Оценить судьёй.
  const judgeVerdict = judgeFn
    ? judgeFn({ test, result: runResult, judgeVersion, independentVerification: true })
    : { verdict: 'failed', score: 0, reason: 'судья не задан', judgeVersion };

  // 6. Проверить smoke.
  let smokeVerdict = { verdict: 'skipped', score: 0, reason: 'smoke не запущен' };
  try {
    smokeVerdict = await smokeFn({ ...smokeOpts, test, judge: judgeFn });
  } catch (error) {
    smokeVerdict = { verdict: 'failed', score: 0, reason: `smoke ошибка: ${error.message}` };
  }

  return { test, cached: false, key, runResult, judgeVerdict, smokeVerdict };
}

/**
 * Агрегировать вердикты тестов в итоговый вердикт и score.
 * passed — все применимые тесты passed; failed — хотя бы один failed;
 * unverified — есть unverified и нет failed; skipped — все skipped.
 * При отмене итоговый вердикт не может быть passed.
 */
function aggregateVerdicts(testResults, cancelled = false) {
  const verdicts = testResults.map((r) => r.judgeVerdict.verdict);
  const scores = testResults.map((r) => r.judgeVerdict.score || 0);
  const maxScores = testResults.map((r) => {
    const max =
      r.test && r.test.metrics && r.test.metrics.range && Number.isFinite(r.test.metrics.range.max)
        ? r.test.metrics.range.max
        : 100;
    return max;
  });

  let verdict;
  let reason;
  if (cancelled) {
    verdict = 'unverified';
    reason = 'прогон отменён — итоговый вердикт не может быть passed';
  } else if (verdicts.includes('failed')) {
    verdict = 'failed';
    reason = 'хотя бы один тест не прошёл проверку';
  } else if (verdicts.includes('unverified')) {
    verdict = 'unverified';
    reason = 'есть неподтверждённые результаты, требуется независимая проверка';
  } else if (verdicts.includes('skipped') && !verdicts.includes('passed')) {
    verdict = 'skipped';
    reason = 'все тесты пропущены';
  } else if (verdicts.every((v) => v === 'passed')) {
    verdict = 'passed';
    reason = 'все применимые тесты прошли проверку';
  } else {
    verdict = 'unverified';
    reason = 'смешанные результаты тестов';
  }

  const total = maxScores.reduce((sum, m) => sum + m, 0);
  const earned = scores.reduce((sum, s) => sum + s, 0);
  const score = total > 0 ? Math.round((earned / total) * 100) : 0;

  return { verdict, reason, score, total, earned };
}

/**
 * Сквозной прогон бенча.
 *
 * Параметры:
 *  - manifest — манифест бенча (валидируется через validateManifest);
 *  - test — один тест для прогона (если не задан, берутся тесты из manifest.tests);
 *  - model — { capabilities[], role, tasks[] };
 *  - modelRevision, provider, harness, config, sampling, seed, datasetVersion — компоненты ключа кеша;
 *  - gateway — шлюз выполнения (createGateway);
 *  - cache — кеш (createCache), опционален;
 *  - judgeFn — функция судьи (judge из bench/judge.mjs), опциональна;
 *  - smokeFn — доверенная функция smoke, по умолчанию runSmoke; JSON не задаёт функции;
 *  - environment — { network, files, worktree };
 *  - signal — AbortSignal для отмены прогона.
 *
 * Возвращает { verdict, reason, score, evidence, artifacts, cached, testResults, skipped }.
 */
export async function runPipeline({
  manifest,
  test,
  model,
  modelRevision = '',
  provider = '',
  gateway,
  harness = {},
  config = {},
  sampling = {},
  seed = '',
  datasetVersion = '',
  judgeFn,
  smokeFn = runSmoke,
  cache,
  environment,
  signal,
} = {}) {
  const evidence = { steps: [], manifestErrors: [], compatibility: null, cacheKeys: [] };
  const artifacts = [];
  let cancelled = false;

  // 1. Загрузить и валидировать манифест.
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      verdict: 'failed',
      reason: 'манифест не задан',
      score: 0,
      evidence: { ...evidence, manifestErrors: ['манифест не задан'] },
      artifacts,
      cached: false,
      testResults: [],
      skipped: [],
    };
  }

  const manifestValidation = validateManifest(manifest);
  evidence.manifestErrors = manifestValidation.errors;
  if (!manifestValidation.ok) {
    return {
      verdict: 'failed',
      reason: 'манифест не прошёл валидацию',
      score: 0,
      evidence: { ...evidence, compatibility: null },
      artifacts,
      cached: false,
      testResults: [],
      skipped: [],
    };
  }

  // 2. Проверить совместимость манифеста с моделью/средой.
  const compatibility = isCompatible(manifest, {
    model,
    roles: manifest.role ? [manifest.role] : [],
    tasks: Array.isArray(model && model.tasks) ? model.tasks : [],
    environment,
  });
  evidence.compatibility = compatibility;
  if (!compatibility.compatible) {
    return {
      verdict: 'skipped',
      reason: compatibility.skipReason || 'бенч не применим к данной модели/среде',
      score: 0,
      evidence,
      artifacts,
      cached: false,
      testResults: [],
      skipped: [],
    };
  }

  // 3. Отобрать тесты. test — один тест или массив тестов; иначе — manifest.tests.
  const testsToRun = Array.isArray(test) ? test : test ? [test] : Array.isArray(manifest.tests) ? manifest.tests : [];
  const { selected, skipped, totalScore } = selectTests({
    manifest: testsToRun,
    model,
    roles: manifest.role ? [manifest.role] : [],
    tasks: Array.isArray(model && model.tasks) ? model.tasks : [],
    environment,
  });

  if (selected.length === 0) {
    return {
      verdict: 'skipped',
      reason: 'нет применимых тестов для прогона',
      score: 0,
      evidence: { ...evidence, totalScore },
      artifacts,
      cached: false,
      testResults: [],
      skipped,
    };
  }

  const smokeOpts = {
    manifest,
    budgets: manifest.budgets || {},
    judge: judgeFn,
  };

  // 4. Прогнать каждый отобранный тест через конвейер.
  const testResults = [];
  for (const { test: t } of selected) {
    throwIfAborted(signal);
    let result;
    try {
      result = await runTestThroughPipeline({
        test: t,
        gateway,
        cache,
        modelRevision,
        provider,
        harness,
        config,
        sampling,
        seed,
        datasetVersion,
        judgeFn,
        smokeOpts,
        smokeFn,
        signal,
      });
    } catch (error) {
      if (error && error.name === 'AbortError') {
        cancelled = true;
        break;
      }
      throw error;
    }
    evidence.cacheKeys.push(result.key);
    if (result.runResult.artifact) artifacts.push({ testId: t.id, artifact: result.runResult.artifact });
    testResults.push(result);
    if (signal && signal.aborted) {
      cancelled = true;
      break;
    }
  }

  // 5. Итоговый вердикт.
  const aggregated = aggregateVerdicts(testResults, cancelled);

  return {
    verdict: aggregated.verdict,
    reason: aggregated.reason,
    score: aggregated.score,
    evidence: {
      ...evidence,
      totalScore,
      selectedCount: selected.length,
      skippedCount: skipped.length,
    },
    artifacts,
    cached: testResults.every((r) => r.cached) && testResults.length > 0,
    testResults,
    skipped,
  };
}

export default { runPipeline };
