/**
 * Селектор тестов бенча: подбор применимых тестов по модели, ролям, задачам и среде.
 * Неподдерживаемый тест помечается skipped с причиной, но не обнуляет общий score.
 * Нет зависимостей — только встроенные модули Node.
 * Опирается на isCompatible из bench/registry.mjs (подзадача 1).
 */
import { isCompatible } from './registry.mjs';

/** Привести входной набор тестов к массиву тестов. */
function normalizeTests(manifest) {
  if (Array.isArray(manifest)) return manifest;
  if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) return [manifest];
  return [];
}

/**
 * Вычислить score результата одного теста в пределах metrics.range.
 * result — число или объект { score: number }. Значение клипсится в [min, max].
 * Без корректного диапазона или результата возвращает 0.
 */
export function testScore(test, result) {
  if (!test || typeof test !== 'object' || Array.isArray(test)) return 0;
  const metrics = test.metrics && typeof test.metrics === 'object' && !Array.isArray(test.metrics) ? test.metrics : {};
  const range =
    metrics.range && typeof metrics.range === 'object' && !Array.isArray(metrics.range) ? metrics.range : {};
  const min = Number.isFinite(range.min) ? range.min : 0;
  const max = Number.isFinite(range.max) ? range.max : 100;
  let value;
  if (typeof result === 'number') value = result;
  else if (result && typeof result === 'object' && typeof result.score === 'number') value = result.score;
  else return 0;
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, min), max);
}

/**
 * Подобрать применимые тесты.
 * manifest — массив тестов или один тест (объект манифеста/теста).
 * model — { capabilities[], role, tasks[] }; roles — допустимые роли; tasks — задачи модели;
 * environment — { network, files, worktree }.
 * Возвращает { selected: [{test, applicable, reason}], skipped: [{test, reason}], totalScore }.
 * Пропущенные тесты не учитываются в totalScore и не обнуляют его.
 */
export function selectTests({ manifest, model, roles, tasks, environment } = {}) {
  const tests = normalizeTests(manifest);
  const selected = [];
  const skipped = [];

  for (const test of tests) {
    if (!test || typeof test !== 'object' || Array.isArray(test)) continue;

    const result = isCompatible(test, { model, roles, tasks, environment });
    if (result.compatible) {
      selected.push({ test, applicable: true, reason: '' });
    } else {
      skipped.push({ test, reason: result.skipReason || 'тест не применим' });
    }
  }

  const totalScore = selected.reduce((sum, { test }) => {
    const max =
      test && test.metrics && test.metrics.range && Number.isFinite(test.metrics.range.max)
        ? test.metrics.range.max
        : 100;
    return sum + max;
  }, 0);

  return { selected, skipped, totalScore };
}
