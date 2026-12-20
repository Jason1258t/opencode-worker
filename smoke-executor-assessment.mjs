#!/usr/bin/env node
/**
 * Smoke-проверка оценки исполнителя (#683): executor-assessment.mjs.
 *
 * Проверяются метрики по executorConfig+harness+taskProfile и сложности (не общая средняя):
 *   first-pass acceptance, regression/reopen, retries, queue/tool/model time,
 *   tokens/cost/time per accepted result, CI/coverage, качественные gate,
 *   решение unknown → null (не 0/100), статус measured/provisional/insufficient/stale,
 *   decision trace для #763.
 *
 * Локально, без сети, без живой очереди worker: фиктивный store.
 *
 *   node smoke-executor-assessment.mjs [--json]
 */
import assert from 'node:assert/strict';
import {
  collectExecutorMetrics,
  assessExecutor,
  executorTrace,
  ASSESS_STATUS,
  EXECUTOR_ASSESSMENT_POLICY_VERSION,
} from './executor-assessment.mjs';

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');

const results = [];
let passed = 0;
let failed = 0;
async function step(group, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ group, name, ok: true, ms: Date.now() - started, detail: detail ?? '' });
    passed += 1;
  } catch (e) {
    results.push({ group, name, ok: false, ms: Date.now() - started, detail: e?.message ?? String(e) });
    failed += 1;
  }
}

/** Фиктивный store с generationAggregates + attemptResultsByExecutor. */
function makeStore(rows = [], attempts = []) {
  return {
    generationAggregates() {
      return rows.map((row) => ({ harness: 'opencode', taskBucket: 'code', configVersion: 'sv1', ...row }));
    },
    attemptResultsByExecutor(executor) {
      return attempts
        .filter((a) => a.result && a.result.executor === executor)
        .map((a) => ({
          ...a,
          result: {
            harness: 'opencode',
            taskBucket: 'code',
            configVersion: 'sv1',
            queueTiming: 'observed-ready-v1',
            ...a.result,
          },
        }));
    },
  };
}

async function main() {
  await step('метрики', 'собирает метрики из фиктивного store', () => {
    const store = makeStore(
      [
        {
          model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          executor: 'nvidia:opencode:sv1',
          origin: 'live',
          sampleKind: 'physical-call',
          samples: 10,
          steps: 10,
          retries: 1,
          completed: 9,
          failed: 1,
          errors: 1,
          durationMs: 50000,
          tokens: { input: 1000, output: 500 },
          lastAt: Date.now(),
        },
      ],
      [
        {
          taskId: 't1',
          number: 1,
          outcome: 'completed',
          reason: null,
          result: {
            executor: 'nvidia:opencode:sv1',
            accepted: true,
            firstAccepted: true,
            queueMs: 2000,
            toolMs: 8000,
            modelMs: 40000,
            tokens: 1500,
          },
          finalizedAt: Date.now(),
        },
        {
          taskId: 't2',
          number: 1,
          outcome: 'completed',
          reason: null,
          result: {
            executor: 'nvidia:opencode:sv1',
            accepted: true,
            firstAccepted: false,
            queueMs: 3000,
            toolMs: 9000,
            modelMs: 45000,
            tokens: 1600,
          },
          finalizedAt: Date.now(),
        },
        {
          taskId: 't3',
          number: 1,
          outcome: 'failed',
          reason: 'timeout',
          result: {
            executor: 'nvidia:opencode:sv1',
            accepted: false,
            queueMs: 10000,
            toolMs: 5000,
            modelMs: 30000,
            tokens: 800,
          },
          finalizedAt: Date.now(),
        },
      ],
    );
    const m = collectExecutorMetrics({
      store,
      executor: 'nvidia:opencode:sv1',
      harness: 'opencode',
      taskBucket: 'code',
      configVersion: 'sv1',
    });
    assert.strictEqual(m.executor, 'nvidia:opencode:sv1');
    assert.strictEqual(m.harness, 'opencode');
    assert.strictEqual(m.taskBucket, 'code');
    assert.strictEqual(m.nTasks, 3);
    assert.strictEqual(m.nAccepted, 2);
    assert.strictEqual(m.nFirstPass, 1);
    assert.strictEqual(m.nRegressed, 0);
    assert.strictEqual(m.totalAttempts, 3);
    assert.strictEqual(m.totalTokens, 3900);
    assert.strictEqual(m.generationByOrigin.live, 10);
    assert.ok(Array.isArray(m.sources) && m.sources.includes('telemetry#672'));
    return `nTasks=${m.nTasks} nAccepted=${m.nAccepted} nFirstPass=${m.nFirstPass}`;
  });

  await step('оценка', 'unknown не превращается в 0/100 (без данных → insufficient)', () => {
    const store = makeStore([], []);
    const m = collectExecutorMetrics({ store, executor: 'nvidia:opencode:sv1' });
    const a = assessExecutor(m, { taskProfile: 'code' });
    assert.strictEqual(a.status, ASSESS_STATUS.insufficient);
    assert.strictEqual(a.n, 0);
    assert.strictEqual(a.firstPassRate, null);
    assert.strictEqual(a.regressionRate, null);
    assert.strictEqual(a.utility, 0);
    assert.strictEqual(a.passesGate, false);
    assert.strictEqual(a.stableEnough, false);
    return `status=${a.status} n=${a.n}`;
  });

  await step('оценка', 'first-pass acceptance и regression считаются верно', () => {
    const store = makeStore(
      [],
      [
        {
          taskId: 't1',
          number: 1,
          attempts: 1,
          outcome: 'completed',
          result: {
            executor: 'x',
            accepted: true,
            firstAccepted: true,
            regressed: false,
            queueMs: 1000,
            toolMs: 1000,
            modelMs: 1000,
            tokens: 100,
          },
          finalizedAt: Date.now(),
        },
        {
          taskId: 't2',
          number: 1,
          attempts: 1,
          outcome: 'completed',
          result: {
            executor: 'x',
            accepted: true,
            firstAccepted: false,
            regressed: false,
            queueMs: 1000,
            toolMs: 1000,
            modelMs: 1000,
            tokens: 200,
          },
          finalizedAt: Date.now(),
        },
        {
          taskId: 't3',
          number: 2,
          attempts: 2,
          outcome: 'completed',
          result: {
            executor: 'x',
            accepted: true,
            firstAccepted: false,
            regressed: true,
            queueMs: 1000,
            toolMs: 1000,
            modelMs: 1000,
            tokens: 300,
          },
          finalizedAt: Date.now(),
        },
      ],
    );
    const m = collectExecutorMetrics({ store, executor: 'x', taskBucket: 'code' });
    const a = assessExecutor(m, { taskProfile: 'code' });
    assert.strictEqual(a.n, 3);
    assert.strictEqual(a.nFirstPass, 1);
    assert.strictEqual(a.nRegressed, 1);
    assert.strictEqual(a.firstPassRate, 33.33);
    assert.strictEqual(a.regressionRate, 33.33);
    assert.strictEqual(a.avgAttempts, 1.33);
    assert.strictEqual(a.tokensPerAccepted, 200);
    return `firstPass=${a.firstPassRate} regression=${a.regressionRate} tokensPerAccepted=${a.tokensPerAccepted}`;
  });

  await step('оценка', 'качественные gate и утилита по профилю', () => {
    const store = makeStore(
      [],
      Array.from({ length: 40 }, (_, i) => ({
        taskId: `t${i}`,
        number: 1,
        outcome: 'completed',
        result: {
          executor: 'x',
          accepted: true,
          firstAccepted: true,
          queueMs: 1000,
          toolMs: 1000,
          modelMs: 1500,
          tokens: 100,
        },
        finalizedAt: Date.now(),
      })),
    );
    const m = collectExecutorMetrics({ store, executor: 'x', taskBucket: 'code' });
    const aCode = assessExecutor(m, { taskProfile: 'code' });
    const aReview = assessExecutor(m, { taskProfile: 'review' });
    assert.ok(aCode.status === 'measured' || aCode.status === 'provisional');
    assert.ok(aCode.qLocal > 0);
    assert.ok(aCode.qLocalLower !== null);
    assert.ok(aCode.utility > 0);
    // review требует выше gate (q>=80, r>=95) — с 100% first pass проходит code, review тоже при 100%.
    assert.strictEqual(aCode.passesGate, true);
    assert.strictEqual(aReview.passesGate, true);
    assert.ok(aCode.utility > 0 && aReview.utility > 0, 'утилита положительна для обоих профилей');
    return `code U=${aCode.utility} review U=${aReview.utility} passesGate=${aCode.passesGate}`;
  });

  await step('trace', 'executorTrace формирует decision trace (#763)', () => {
    const c1 = {
      executor: 'nvidia:opencode:sv1',
      tier: 'S',
      utility: 85,
      passesGate: true,
      stableEnough: true,
      status: 'measured',
      n: 40,
      confidence: 1,
    };
    const c2 = {
      executor: 'nvidia:opencode:sv1',
      tier: 'A',
      utility: 60,
      passesGate: false,
      stableEnough: false,
      status: 'insufficient',
      n: 2,
      confidence: 0.05,
      rejectionReason: 'недостаточно данных',
    };
    const trace = executorTrace({
      candidates: [c1, c2],
      selected: c1,
      fallback: null,
      reason: 'выбран executor nvidia:opencode:sv1',
      dataAsOf: Date.now(),
      uncertainty: 'мало наблюдений для резервного кандидата',
    });
    assert.strictEqual(trace.policyVersion, EXECUTOR_ASSESSMENT_POLICY_VERSION);
    assert.strictEqual(trace.candidateCount, 2);
    assert.strictEqual(trace.selected.executor, 'nvidia:opencode:sv1');
    assert.strictEqual(trace.candidates[1].rejectionReason, 'недостаточно данных');
    assert.ok(trace.dataAsOf);
    assert.ok(trace.uncertainty);
    return `trace candidates=${trace.candidateCount} selected=${trace.selected.executor}`;
  });

  await step('статусы', 'статус по n и давности: measured/provisional/stale/insufficient', () => {
    const nowTs = Date.now();
    const oldStore = makeStore(
      [],
      Array.from({ length: 40 }, (_, i) => ({
        taskId: `t${i}`,
        number: 1,
        outcome: 'completed',
        result: {
          executor: 'x',
          accepted: true,
          firstAccepted: true,
          queueMs: 1000,
          toolMs: 1000,
          modelMs: 1000,
          tokens: 100,
        },
        finalizedAt: nowTs - 48 * 60 * 60 * 1000, // старше TTL 24ч
      })),
    );
    const mOld = collectExecutorMetrics({ store: oldStore, executor: 'x' });
    const aOld = assessExecutor(mOld, { freshnessMs: 24 * 60 * 60 * 1000 });
    assert.strictEqual(aOld.status, ASSESS_STATUS.stale);

    const fewStore = makeStore(
      [],
      Array.from({ length: 5 }, (_, i) => ({
        taskId: `t${i}`,
        number: 1,
        outcome: 'completed',
        result: {
          executor: 'x',
          accepted: true,
          firstAccepted: true,
          queueMs: 1000,
          toolMs: 1000,
          modelMs: 1000,
          tokens: 100,
        },
        finalizedAt: Date.now(),
      })),
    );
    const mFew = collectExecutorMetrics({ store: fewStore, executor: 'x' });
    const aFew = assessExecutor(mFew);
    assert.strictEqual(aFew.status, ASSESS_STATUS.provisional);
    return `stale=${aOld.status} few=${aFew.status}`;
  });

  if (asJson) {
    process.stdout.write(JSON.stringify({ ok: failed === 0, passed, failed, results }, null, 2));
  } else {
    console.log(`\nsmoke-executor-assessment: ${passed} пройдено, ${failed} не пройдено`);
    for (const r of results) {
      console.log(`${r.ok ? '✓' : '✗'} ${r.group}/${r.name} (${r.ms} ms)${r.ok ? '' : ' — ' + r.detail}`);
    }
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('smoke-executor-assessment: фатальная ошибка', e);
  process.exit(1);
});
