/** Штатный pipeline с единственным локальным transport и судьёй по журналу SQLite. */
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runPipeline } from './pipeline.mjs';
import { runQualityFixture } from '../quality-runner.mjs';
import { qualityCatalog, readQualityRun, hashQualityEvidence as hash } from '../quality-cases.mjs';

const bridgeHash = createHash('sha256')
  .update(readFileSync(new URL(import.meta.url)))
  .digest('hex');
const ADAPTER = 'ocw:local-quality-fixture';
const TEST = 'objective-fixture-suite';

/** Балл adapter не используется; ссылка должна указывать на сохранённый результат этого запуска. */
export function judgeQualityFixtureJournal(db, { result, expected }) {
  const unknown = { verdict: 'unverified', score: 0, reason: 'нет связанного доверенного журнала фикстуры' };
  if (!result?.ok || result.status !== 'completed' || !expected) return unknown;
  const ref = result.artifact;
  if (!ref || Object.keys(expected).some((key) => ref[key] !== expected[key])) return unknown;
  let record;
  try {
    record = readQualityRun(db, expected.runId);
  } catch {
    return unknown;
  }
  const catalog = qualityCatalog();
  if (
    !record ||
    record.provenanceStatus !== 'runner-observed-fixture' ||
    record.sourceKind !== 'synthetic' ||
    record.qualityMeasured !== false ||
    record.modelQualityScore !== null ||
    record.datasetHash !== catalog.datasetHash ||
    record.evaluatorHash !== catalog.evaluatorHash ||
    record.journalHash !== expected.journalHash ||
    record.inputHash !== expected.inputHash ||
    record.cases.length !== catalog.cases.length ||
    catalog.cases.some((c) => !record.cases.some((r) => r.caseId === c.id && r.caseVersion === c.version))
  )
    return unknown;
  const verdict = record.runCancelled
    ? 'unverified'
    : record.failed
      ? 'failed'
      : record.unverified
        ? 'unverified'
        : 'passed';
  return {
    verdict,
    score: record.passed,
    reason: 'объективный вердикт сохранённого журнала фикстуры',
    evidence: { ...expected, physicalCalls: record.physicalCalls, sourceKind: record.sourceKind },
    qualityMeasured: false,
    modelQualityScore: null,
  };
}

export async function runQualityFixturePipeline(db, { scenario, runId = randomUUID(), signal } = {}) {
  // Собственная копия исключает изменение сценария вызывающим кодом после начала HTTP.
  const localScenario = structuredClone(scenario);
  const catalog = qualityCatalog();
  const manifest = {
    id: 'ocw-objective-pipeline-fixture',
    version: '1.0.0',
    datasetHash: catalog.datasetHash,
    license: 'private-fixture',
    role: 'fixture',
    capabilities: [],
    budgets: { timeMs: 15000, tokens: 768 },
    tests: [
      {
        id: TEST,
        adapter: ADAPTER,
        input: { datasetHash: catalog.datasetHash },
        metrics: { direction: 'more', range: { min: 0, max: catalog.cases.length } },
      },
    ],
  };
  let task,
    captured,
    failure,
    expected,
    state = 'queued';
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  const gateway = {
    run({ testId, adapter, input }) {
      if (task || testId !== TEST || adapter !== ADAPTER || hash(input) !== hash(manifest.tests[0].input))
        throw new Error('В gateway допускается только фиксированный набор локальной фикстуры');
      state = 'running';
      task = runQualityFixture(db, { scenario: localScenario, runId, signal: controller.signal }).then(
        (value) => {
          captured = value;
          expected = {
            runId,
            journalHash: value.record.journalHash,
            inputHash: value.record.inputHash,
            manifestHash: hash(manifest),
            bridgeHash,
          };
          state = value.record.runCancelled ? 'cancelled' : 'completed';
        },
        (error) => {
          failure = error;
          state = 'failed';
        },
      );
      return { ok: true, runId, status: state };
    },
    status({ runId: id }) {
      return { ok: id === runId, status: state };
    },
    result({ runId: id }) {
      return { ok: id === runId && state === 'completed', status: state, artifact: expected ? { ...expected } : null };
    },
    cancel() {
      cancel();
    },
  };
  try {
    const pipeline = await runPipeline({
      manifest,
      gateway,
      model: { role: 'fixture', capabilities: [] },
      modelRevision: 'fixture/requested-model',
      provider: 'fixture-only',
      datasetVersion: catalog.datasetVersion,
      config: { timeoutMs: 15000 },
      environment: { network: false, files: false, worktree: false },
      judgeFn: ({ result }) => judgeQualityFixtureJournal(db, { result, expected }),
      // Holdout уже проверен evaluator на том же ответе. Второй gateway не запускается.
      smokeFn: async () => ({
        verdict: 'skipped',
        score: 0,
        reason: 'проверка того же ответа уже сохранена в журнале; дополнительных отправок нет',
      }),
    });
    if (failure) throw failure;
    if (!captured || !expected) throw new Error('Pipeline не получил журнал локального runner');
    return {
      ...captured,
      pipeline,
      binding: { ...expected },
      sourceKind: 'synthetic',
      qualityMeasured: false,
      modelQualityScore: null,
    };
  } finally {
    cancel();
    // Даже при ошибке pipeline не оставляем выполняющийся transport с открытым SQLite.
    if (task) await task;
    signal?.removeEventListener('abort', cancel);
  }
}
