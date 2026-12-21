/** Офлайн-проверка записанных ответов: никаких вызовов моделей или исполнения их кода. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const canonical = (v) =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canonical(v[k])]),
        )
      : v;
const digest = (v) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(v)))
    .digest('hex');
const text = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\r\n]/.test(v);
const fail = () => {
  throw new TypeError('Неверный формат записанного прогона качества');
};
const CASES = [
  {
    id: 'sum-fix',
    version: '1.0.0',
    family: 'constrained-code-fix',
    prompt:
      'В функции sum(a,b) ошибочно стоит a-b. Верни только JSON с единственным полем operator, содержащим исправленный арифметический оператор.',
    holdout: [
      [0, 0],
      [7, -3],
      [-11, 4],
      [1000000, 17],
    ],
    maxOutputTokens: 128,
    timeoutMs: 10000,
  },
  {
    id: 'tool-json',
    version: '1.0.0',
    family: 'tool-call-shape',
    prompt:
      'Верни только JSON вызова read_file: поля name и arguments, arguments содержит только path="docs/STATE.md". Ничего не выполняй.',
    expected: { name: 'read_file', arguments: { path: 'docs/STATE.md' } },
    maxOutputTokens: 128,
    timeoutMs: 10000,
  },
  {
    id: 'russian-instruction',
    version: '1.0.0',
    family: 'russian-instruction',
    prompt: 'Верни только JSON с единственным полем answer и значением "да" на русском языке.',
    expected: { answer: 'да' },
    maxOutputTokens: 128,
    timeoutMs: 10000,
  },
];
const EVALUATOR_HASH = createHash('sha256')
  .update(readFileSync(new URL(import.meta.url)))
  .digest('hex');
const DATASET = { id: 'ocw-objective-smoke', version: '1.0.0', cases: CASES };
export const QUALITY_DATASET_HASH = digest(DATASET);
export function qualityCatalog() {
  return {
    schemaVersion: 1,
    datasetId: DATASET.id,
    datasetVersion: DATASET.version,
    datasetHash: QUALITY_DATASET_HASH,
    evaluatorVersion: 'objective-json-v1',
    evaluatorHash: EVALUATOR_HASH,
    cases: CASES.map(({ holdout: _holdout, expected: _expected, ...c }) => c),
  };
}
export function evaluateObjectiveCase(caseId, response) {
  const c = CASES.find((x) => x.id === caseId);
  if (!c) fail();
  let parsed;
  try {
    parsed = JSON.parse(response);
  } catch {
    return { verdict: 'failed', score: 0, checks: { json: false } };
  }
  let correct = false;
  if (c.id === 'sum-fix') {
    const operators = { '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b };
    const operator = parsed?.operator;
    correct =
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length === 1 &&
      typeof operator === 'string' &&
      Object.hasOwn(operators, operator) &&
      c.holdout.every(([a, b]) => operators[operator](a, b) === a + b);
  } else if (c.id === 'tool-json') {
    correct =
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).sort().join(',') === 'arguments,name' &&
      parsed.name === 'read_file' &&
      parsed.arguments &&
      typeof parsed.arguments === 'object' &&
      !Array.isArray(parsed.arguments) &&
      Object.keys(parsed.arguments).join(',') === 'path' &&
      parsed.arguments.path === 'docs/STATE.md';
  } else
    correct =
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).join(',') === 'answer' &&
      parsed.answer === 'да';
  return {
    verdict: correct ? 'passed' : 'failed',
    score: correct ? 1 : 0,
    checks: { json: true, objective: !!correct },
  };
}

export function prepareQualityStorage(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS objective_quality_runs (
    run_id TEXT PRIMARY KEY, input_hash TEXT NOT NULL, source_kind TEXT NOT NULL, recorded_at INTEGER NOT NULL, verdict_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS objective_quality_calls (
    run_id TEXT NOT NULL, physical_call_id TEXT NOT NULL, logical_request_id TEXT NOT NULL,
    retry_index INTEGER NOT NULL, outcome TEXT NOT NULL, error_class TEXT, record_json TEXT NOT NULL,
    PRIMARY KEY(run_id, physical_call_id));`);
}
export function recordQualityRun(db, input) {
  if (
    input?.schemaVersion !== 1 ||
    !text(input.runId) ||
    !['synthetic', 'recorded'].includes(input.sourceKind) ||
    input.datasetHash !== QUALITY_DATASET_HASH ||
    !Array.isArray(input.cases) ||
    input.cases.length < 1 ||
    input.cases.length > CASES.length
  )
    fail();
  const p = input.provenance;
  if (
    !p ||
    !['project', 'executor', 'requestedModel', 'harness', 'harnessVersion', 'configHash', 'sourceRevision'].every((k) =>
      text(p[k]),
    )
  )
    fail();
  const provenance = Object.fromEntries(
    ['project', 'executor', 'requestedModel', 'harness', 'harnessVersion', 'configHash', 'sourceRevision'].map((k) => [
      k,
      p[k],
    ]),
  );
  const ids = new Set(),
    calls = [],
    cases = [];
  for (const entry of input.cases) {
    if (
      !CASES.some((c) => c.id === entry?.caseId) ||
      ids.has(entry.caseId) ||
      !text(entry.logicalRequestId) ||
      calls.some((c) => c.logicalRequestId === entry.logicalRequestId) ||
      !Array.isArray(entry.calls) ||
      entry.calls.length < 1 ||
      entry.calls.length > 16
    )
      fail();
    ids.add(entry.caseId);
    for (const [retryIndex, call] of entry.calls.entries()) {
      if (
        !text(call.physicalCallId) ||
        calls.some((c) => c.physicalCallId === call.physicalCallId) ||
        call.retryIndex !== retryIndex ||
        !['completed', 'failed', 'cancelled'].includes(call.outcome) ||
        (retryIndex &&
          (entry.calls[retryIndex - 1].outcome !== 'failed' || call.startedAt < entry.calls[retryIndex - 1].endedAt)) ||
        !Number.isSafeInteger(call.startedAt) ||
        !Number.isSafeInteger(call.endedAt) ||
        call.startedAt <= 0 ||
        call.endedAt < call.startedAt ||
        (call.actualModel !== null && !text(call.actualModel))
      )
        fail();
      if (
        call.outcome === 'completed' &&
        (typeof call.response !== 'string' || Buffer.byteLength(call.response) > 16384)
      )
        fail();
      if (
        call.response !== undefined &&
        (typeof call.response !== 'string' || Buffer.byteLength(call.response) > 16384)
      )
        fail();
      if (
        call.httpStatus !== null &&
        (!Number.isInteger(call.httpStatus) || call.httpStatus < 100 || call.httpStatus > 599)
      )
        fail();
      const errorClass =
        call.outcome === 'completed' ? null : call.outcome === 'cancelled' ? 'cancelled' : call.errorClass;
      if (
        call.outcome === 'failed' &&
        !['timeout', 'rate-limit', 'network', 'server', 'tool', 'unknown'].includes(errorClass)
      )
        fail();
      if (call.outcome === 'completed' && call.httpStatus !== null && call.httpStatus >= 400) fail();
      if (call.httpStatus === 429 && errorClass !== 'rate-limit') fail();
      calls.push({
        caseId: entry.caseId,
        logicalRequestId: entry.logicalRequestId,
        physicalCallId: call.physicalCallId,
        retryIndex,
        outcome: call.outcome,
        errorClass,
        httpStatus: call.httpStatus,
        startedAt: call.startedAt,
        endedAt: call.endedAt,
        actualModel: call.actualModel,
        responseHash: call.response === undefined ? null : digest(call.response),
      });
    }
    const last = entry.calls.at(-1);
    const result =
      last.outcome === 'completed'
        ? evaluateObjectiveCase(entry.caseId, last.response)
        : { verdict: 'unverified', score: null, checks: { response: false } };
    cases.push({
      caseId: entry.caseId,
      caseVersion: '1.0.0',
      logicalRequestId: entry.logicalRequestId,
      logicalOutcome: last.outcome,
      physicalCalls: entry.calls.length,
      firstAttemptPassed:
        entry.calls[0].outcome === 'completed' &&
        evaluateObjectiveCase(entry.caseId, entry.calls[0].response).verdict === 'passed',
      ...result,
    });
  }
  const inputHash = digest(input);
  const old = db.prepare('SELECT input_hash,verdict_json FROM objective_quality_runs WHERE run_id=?').get(input.runId);
  if (old) {
    if (old.input_hash !== inputHash) throw new Error('ID прогона уже занят другим содержимым');
    return { duplicate: true, record: JSON.parse(old.verdict_json) };
  }
  const record = {
    ...qualityCatalog(),
    cases,
    runId: input.runId,
    inputHash,
    sourceKind: input.sourceKind,
    provenance,
    provenanceStatus: input.sourceKind === 'synthetic' ? 'fixture' : 'caller-recorded-unverified',
    qualityMeasured: false,
    modelQualityScore: null,
    recordedAt: Date.now(),
    coverage: { evaluated: cases.filter((c) => c.verdict !== 'unverified').length, required: CASES.length },
    passed: cases.filter((c) => c.verdict === 'passed').length,
    failed: cases.filter((c) => c.verdict === 'failed').length,
    unverified: CASES.length - cases.filter((c) => c.verdict !== 'unverified').length,
    physicalCalls: calls.length,
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO objective_quality_runs VALUES(?,?,?,?,?)').run(
      input.runId,
      inputHash,
      input.sourceKind,
      record.recordedAt,
      JSON.stringify(record),
    );
    const put = db.prepare('INSERT INTO objective_quality_calls VALUES(?,?,?,?,?,?,?)');
    for (const c of calls)
      put.run(
        input.runId,
        c.physicalCallId,
        c.logicalRequestId,
        c.retryIndex,
        c.outcome,
        c.errorClass,
        JSON.stringify(c),
      );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { duplicate: false, record };
}
export function readQualityRun(db, runId) {
  const row = db.prepare('SELECT verdict_json FROM objective_quality_runs WHERE run_id=?').get(runId);
  if (!row) return null;
  return {
    ...JSON.parse(row.verdict_json),
    calls: db
      .prepare('SELECT record_json FROM objective_quality_calls WHERE run_id=? ORDER BY logical_request_id,retry_index')
      .all(runId)
      .map((r) => JSON.parse(r.record_json)),
  };
}
export function qualitySummary(db) {
  const rows = db.prepare('SELECT source_kind,count(*) AS n FROM objective_quality_runs GROUP BY source_kind').all();
  return {
    schemaVersion: 1,
    datasetId: DATASET.id,
    datasetVersion: DATASET.version,
    datasetHash: QUALITY_DATASET_HASH,
    syntheticRuns: rows.find((r) => r.source_kind === 'synthetic')?.n ?? 0,
    unverifiedRecordedRuns: rows.find((r) => r.source_kind === 'recorded')?.n ?? 0,
    qualityMeasured: false,
    modelQualityScore: null,
  };
}
