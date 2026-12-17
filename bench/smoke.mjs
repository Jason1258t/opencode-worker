/**
 * Quality smoke: фиксированный holdout, машинная проверка результата с ожидаемым
 * по критериям теста, контроль бюджета (время/токены) и вердикт через
 * версионированного судью (bench/judge.mjs).
 * Нет внешних зависимостей — только встроенные модули Node.
 */
import createGateway from './gateway.mjs';
import fs from 'node:fs';
import path from 'node:path';

const BENCH_DIR = path.dirname(new URL(import.meta.url).pathname);
const DEFAULT_ADAPTER = path.join(BENCH_DIR, 'adapters', 'example.mjs');
const DEFAULT_HOLDOUT_PATH = path.join(BENCH_DIR, 'cases', 'example', 'holdout.json');
const DEFAULT_TIMEOUT_MS = 30000;
const POLL_INTERVAL_MS = 50;

function nowMs() {
  return Date.now();
}

/** Грубая оценка количества токенов по длине текста (без токенизатора). */
function estimateTokens(text) {
  if (typeof text !== 'string') return 0;
  return Math.ceil(text.length / 4);
}

/** Загрузить holdout-кейсы: явный массив в тесте, путь к файлу или фиксированный пример. */
function loadHoldout(test) {
  if (Array.isArray(test.holdout) && test.holdout.length) return test.holdout;
  if (typeof test.holdoutPath === 'string' && test.holdoutPath.trim()) {
    try {
      const data = JSON.parse(fs.readFileSync(path.resolve(test.holdoutPath), 'utf8'));
      return Array.isArray(data.cases) ? data.cases : Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }
  try {
    const data = JSON.parse(fs.readFileSync(DEFAULT_HOLDOUT_PATH, 'utf8'));
    return Array.isArray(data.cases) ? data.cases : [];
  } catch {
    return [];
  }
}

/** Машинное сравнение результата с ожидаемым: вхождение ожидаемого в вывод. */
function machineCompare(result, expected) {
  const output = String(result?.output ?? '');
  const exp = String(expected ?? '');
  const match = exp.length > 0 && output.toLowerCase().includes(exp.toLowerCase());
  const score = match ? 100 : output.length > 0 ? 40 : 0;
  return { match, score, output, expected: exp };
}

/** Подождать завершения прогона в шлюзе (опрос статуса, без выхода за таймаут). */
async function waitForResult(gateway, runId, timeoutMs) {
  const deadline = Date.now() + Math.max(timeoutMs, 1000);
  while (Date.now() < deadline) {
    const st = gateway.status({ runId });
    if (st.ok && ['completed', 'failed', 'timeout', 'cancelled'].includes(st.status)) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/** Один прогон через шлюз с ожиданием завершения. */
async function runViaGateway(gateway, { testId, adapter, input, timeoutMs }) {
  const resolvedTimeout = Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const run = gateway.run({
    testId,
    adapter,
    input,
    config: { timeoutMs: resolvedTimeout },
  });
  if (!run.ok) return { ok: false, error: run.error || 'прогон не запущен' };
  await waitForResult(gateway, run.runId, resolvedTimeout);
  return gateway.result({ runId: run.runId });
}

export async function runSmoke({ test, manifest, judge } = {}) {
  const budgets = (manifest && manifest.budgets) || {};
  const timeBudgetMs = Number.isFinite(budgets.timeMs) ? budgets.timeMs : Infinity;
  const tokenBudget = Number.isFinite(budgets.tokens) ? budgets.tokens : Infinity;
  const judgeVersion = (manifest && manifest.judge && manifest.judge.version) || (judge && judge.version) || '1.0.0';

  const started = nowMs();
  const gateway = createGateway();
  const criteria = [];
  const adapter = test && typeof test.adapter === 'string' ? path.resolve(test.adapter) : DEFAULT_ADAPTER;

  // Основной прогон теста (через шлюз) — отдельно от holdout.
  let mainResult = null;
  if (test && test.id) {
    mainResult = await runViaGateway(gateway, {
      testId: test.id,
      adapter,
      input: test.input,
      timeoutMs: budgets.timeMs,
    });
  }

  // Holdout: фиксированный отдельный набор, машинная проверка каждого кейса с ожидаемым.
  const holdoutCases = loadHoldout(test);
  const holdoutResults = [];
  for (const caze of holdoutCases) {
    const caseResult = await runViaGateway(gateway, {
      testId: `${test && test.id ? test.id : 'holdout'}.${caze.caseId}`,
      adapter,
      input: caze.input,
      timeoutMs: budgets.timeMs,
    });
    const comparison = machineCompare(caseResult, caze.expected);
    holdoutResults.push({
      caseId: caze.caseId,
      input: caze.input,
      expected: caze.expected,
      match: comparison.match,
      score: comparison.score,
      error: caseResult.error || null,
      result: caseResult,
    });
    criteria.push({
      name: `holdout.${caze.caseId}`,
      weight: 1,
      max: 100,
      score: comparison.score,
      passed: comparison.match,
      reason: comparison.match ? 'вывод совпадает с ожидаемым' : 'вывод не совпадает с ожидаемым',
    });
  }

  const finished = nowMs();
  const elapsedMs = finished - started;
  const totalTokens =
    estimateTokens(String(mainResult?.output ?? '')) +
    holdoutResults.reduce((sum, h) => sum + estimateTokens(String(h.result?.output ?? '')), 0);

  const withinBudget = elapsedMs <= timeBudgetMs && totalTokens <= tokenBudget;
  const budgetUsed = { elapsedMs, tokens: totalTokens, timeBudgetMs, tokenBudget };

  // Вердикт судьи над основным результатом (независимая проверка smoke-раннера).
  let judgeVerdict = { verdict: 'skipped', score: 0, reason: 'нет результата для оценки', judgeVersion };
  if (judge && typeof judge === 'function') {
    judgeVerdict = judge({ test, result: mainResult, judgeVersion, independentVerification: true });
  } else if (judge && typeof judge.evaluate === 'function') {
    judgeVerdict = judge.evaluate({ test, result: mainResult, judgeVersion, independentVerification: true });
  }

  const verdict = withinBudget ? judgeVerdict.verdict : 'failed';
  const score = withinBudget ? judgeVerdict.score : 0;
  const reason = withinBudget ? judgeVerdict.reason : `превышен бюджет (${elapsedMs}мс / ${totalTokens} токенов)`;

  return {
    verdict,
    score,
    reason,
    criteria,
    holdoutResult: { cases: holdoutResults, passed: holdoutResults.every((c) => c.match) },
    budgetUsed,
    withinBudget,
    judgeVersion,
  };
}
