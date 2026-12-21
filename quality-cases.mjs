/** Офлайн-проверка записанных ответов: никаких вызовов моделей или исполнения их кода. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { decodeQualityHttpObservation, QUALITY_HTTP_OBSERVATION } from './quality-http-observation.mjs';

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
export const hashQualityEvidence = digest;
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
    PRIMARY KEY(run_id, physical_call_id));
    CREATE TABLE IF NOT EXISTS objective_quality_capture_runs (
      run_id TEXT PRIMARY KEY, context_json TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS objective_quality_journal (
      run_id TEXT NOT NULL, call_id TEXT NOT NULL, phase TEXT NOT NULL, event_json TEXT NOT NULL,
      PRIMARY KEY(run_id,call_id,phase));`);
}
export function recordQualityRun(db, input) {
  if (input?.runId && db.prepare('SELECT 1 FROM objective_quality_capture_runs WHERE run_id=?').get(input.runId))
    throw new Error('ID принадлежит журналу runner; импорт не может его заменить');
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
  persistQualityRecord(db, record, calls);
  return { duplicate: false, record };
}
function persistQualityRecord(db, record, calls) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO objective_quality_runs VALUES(?,?,?,?,?)').run(
      record.runId,
      record.inputHash,
      record.sourceKind,
      record.recordedAt,
      JSON.stringify(record),
    );
    const put = db.prepare('INSERT INTO objective_quality_calls VALUES(?,?,?,?,?,?,?)');
    for (const c of calls)
      put.run(
        record.runId,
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
}

/** Журнал принадлежит приложению; импорт JSON не имеет пути записи событий runner. */
export function openQualityFixtureJournal(db, { runId, configHash, runnerHash, wireFormat = 'openai-json' }) {
  if (
    !text(runId) ||
    !text(configHash) ||
    !text(runnerHash) ||
    !QUALITY_HTTP_OBSERVATION.wireFormats.includes(wireFormat)
  )
    fail();
  const old = db.prepare('SELECT context_json,status FROM objective_quality_capture_runs WHERE run_id=?').get(runId);
  if (old) {
    const context = JSON.parse(old.context_json);
    if (
      context.configHash !== configHash ||
      context.wireFormat !== wireFormat ||
      context.datasetHash !== QUALITY_DATASET_HASH ||
      context.runnerHash !== runnerHash ||
      context.observationContract?.decoderHash !== QUALITY_HTTP_OBSERVATION.decoderHash
    )
      throw new Error('ID runner уже занят другой конфигурацией');
    const record = readQualityRun(db, runId);
    if (record) return { duplicate: true, record };
    throw new Error('Прогон не завершён: используйте quality recover, повторная отправка запрещена');
  }
  if (db.prepare('SELECT 1 FROM objective_quality_runs WHERE run_id=?').get(runId))
    throw new Error('ID занят импортированным прогоном');
  const catalog = qualityCatalog();
  const context = {
    ...catalog,
    cases: catalog.cases.map((c) => ({ id: c.id, version: c.version })),
    runId,
    configHash,
    runnerHash,
    observationContract: QUALITY_HTTP_OBSERVATION,
    wireFormat,
    ownerPid: process.pid,
    startedAt: Date.now(),
  };
  db.prepare('INSERT INTO objective_quality_capture_runs VALUES(?,?,?)').run(runId, JSON.stringify(context), 'running');
  const active = new WeakMap();
  const append = (callId, phase, event) =>
    db
      .prepare('INSERT INTO objective_quality_journal VALUES(?,?,?,?)')
      .run(runId, callId, phase, JSON.stringify(event));
  return {
    duplicate: false,
    begin(caseId, retryIndex) {
      if (
        !catalog.cases.some((c) => c.id === caseId) ||
        !Number.isInteger(retryIndex) ||
        retryIndex < 0 ||
        retryIndex > 1
      )
        fail();
      if (
        db.prepare('SELECT status FROM objective_quality_capture_runs WHERE run_id=?').get(runId)?.status !== 'running'
      )
        throw new Error('Журнал уже завершён');
      const previous = db
        .prepare('SELECT phase,event_json FROM objective_quality_journal WHERE run_id=?')
        .all(runId)
        .map((row) => ({ ...JSON.parse(row.event_json), phase: row.phase }))
        .filter((row) => row.caseId === caseId);
      if (previous.filter((row) => row.phase === 'start').length !== retryIndex) fail();
      if (
        retryIndex &&
        !previous.some(
          (row) =>
            row.phase === 'end' &&
            row.retryIndex === retryIndex - 1 &&
            row.outcome === 'failed' &&
            ['timeout', 'network', 'rate-limit', 'server'].includes(row.errorClass),
        )
      )
        fail();
      const handle = {};
      const event = {
        caseId,
        logicalRequestId: runId + ':' + caseId,
        physicalCallId: randomUUID(),
        retryIndex,
        startedAt: Date.now(),
      };
      append(event.physicalCallId, 'start', event);
      active.set(handle, { start: event, monotonic: performance.now() });
      return handle;
    },
    dispatch(handle) {
      const state = active.get(handle);
      if (!state || state.dispatched) throw new Error('Нет новой отправки этого журнала');
      if (
        db.prepare('SELECT status FROM objective_quality_capture_runs WHERE run_id=?').get(runId)?.status !== 'running'
      )
        throw new Error('Журнал уже завершён');
      append(state.start.physicalCallId, 'dispatch', { physicalCallId: state.start.physicalCallId, at: Date.now() });
      state.dispatched = true;
    },
    end(handle, observation) {
      const state = active.get(handle);
      if (!state) throw new Error('Нет незавершённого вызова этого журнала');
      if (
        db.prepare('SELECT status FROM objective_quality_capture_runs WHERE run_id=?').get(runId)?.status !== 'running'
      )
        throw new Error('Журнал уже завершён');
      const start = state.start;
      const {
        outcome,
        errorClass,
        httpStatus,
        actualModel,
        actualModelSource,
        modelAttributionConflict,
        wireBody,
        output,
        reasonCode,
        bodyComplete,
        termination,
      } = decodeQualityHttpObservation(observation, { wireFormat: context.wireFormat });
      if (httpStatus !== null && !state.dispatched)
        throw new Error('HTTP-ответ требует наблюдённой передачи transport');
      const artifact =
        outcome === 'completed' && typeof output === 'string'
          ? evaluateObjectiveCase(start.caseId, output)
          : { verdict: 'unverified', score: null, checks: { response: false } };
      const event = {
        ...start,
        dispatchObserved: state.dispatched === true,
        endedAt: Date.now(),
        durationMs: Math.max(0, performance.now() - state.monotonic),
        outcome,
        errorClass,
        httpStatus,
        actualModel,
        actualModelSource,
        modelAttributionConflict,
        wireFormat: context.wireFormat,
        termination,
        observationContractVersion: QUALITY_HTTP_OBSERVATION.version,
        observationDecoderHash: QUALITY_HTTP_OBSERVATION.decoderHash,
        dispatchBoundary: QUALITY_HTTP_OBSERVATION.dispatchBoundary,
        reasonCode,
        observationSource: 'runner-http-fixture',
        wireBodyComplete: bodyComplete === true,
        observedBytes: wireBody.length,
        wireResponseHash: createHash('sha256').update(wireBody).digest('hex'),
        responseHash: typeof output === 'string' ? digest(output) : null,
        artifact,
      };
      append(start.physicalCallId, 'end', event);
      active.delete(handle);
      return event;
    },
    cancel() {
      db.prepare('INSERT OR IGNORE INTO objective_quality_journal VALUES(?,?,?,?)').run(
        runId,
        'run',
        'cancel',
        JSON.stringify({ at: Date.now() }),
      );
    },
    finish() {
      return finalizeQualityJournal(db, runId);
    },
  };
}

/** Восстановление только из журнала: оно никогда не отправляет запросов. */
export function finalizeQualityJournal(db, runId, { recover = false } = {}) {
  const row = db.prepare('SELECT context_json FROM objective_quality_capture_runs WHERE run_id=?').get(runId);
  if (!row) throw new Error('Журнал runner не найден');
  const existing = readQualityRun(db, runId);
  if (existing) return { duplicate: true, record: existing };
  const context = JSON.parse(row.context_json);
  if (recover && context.ownerPid) {
    try {
      process.kill(context.ownerPid, 0);
      throw new Error('Runner ещё существует: восстановление разрешено только после его остановки');
    } catch (e) {
      if (e.code !== 'ESRCH') throw e;
    }
  }
  const events = db
    .prepare('SELECT phase,event_json FROM objective_quality_journal WHERE run_id=? ORDER BY call_id,phase')
    .all(runId);
  const starts = events.filter((e) => e.phase === 'start').map((e) => JSON.parse(e.event_json));
  const ends = new Map(
    events
      .filter((e) => e.phase === 'end')
      .map((e) => {
        const v = JSON.parse(e.event_json);
        return [v.physicalCallId, v];
      }),
  );
  if (!recover && starts.some((s) => !ends.has(s.physicalCallId)))
    throw new Error('В журнале есть незавершённый вызов');
  const dispatches = new Set(
    events.filter((e) => e.phase === 'dispatch').map((e) => JSON.parse(e.event_json).physicalCallId),
  );
  const calls = starts.map(
    (s) =>
      ends.get(s.physicalCallId) ?? {
        ...s,
        dispatchObserved: dispatches.has(s.physicalCallId),
        outcome: 'unknown',
        errorClass: 'interrupted',
        termination: 'interrupted',
        actualModel: null,
        actualModelSource: 'unknown',
        modelAttributionConflict: null,
        wireFormat: context.wireFormat ?? null,
        observationContractVersion: context.observationContract?.version ?? null,
        observationDecoderHash: context.observationContract?.decoderHash ?? null,
        dispatchBoundary: context.observationContract?.dispatchBoundary ?? null,
        endedAt: null,
        observationSource: 'runner-http-fixture',
        wireBodyComplete: null,
        observedBytes: null,
        wireResponseHash: null,
        responseHash: null,
        artifact: { verdict: 'unverified', score: null, checks: { response: false } },
      },
  );
  const runCancelled = events.some((e) => e.phase === 'cancel');
  const cases = context.cases.map((c) => {
    const attempts = calls.filter((x) => x.caseId === c.id).sort((a, b) => a.retryIndex - b.retryIndex);
    const last = attempts.at(-1);
    return {
      caseId: c.id,
      caseVersion: c.version,
      logicalRequestId: runId + ':' + c.id,
      logicalOutcome: last?.outcome ?? (runCancelled ? 'cancelled' : 'unknown'),
      attempts: attempts.length,
      physicalCalls: attempts.filter((a) => a.dispatchObserved).length,
      firstAttemptPassed: attempts[0]?.artifact.verdict === 'passed',
      ...(last?.artifact ?? { verdict: 'unverified', score: null, checks: { response: false } }),
    };
  });
  const record = {
    schemaVersion: 1,
    datasetId: context.datasetId,
    datasetVersion: context.datasetVersion,
    datasetHash: context.datasetHash,
    evaluatorVersion: context.evaluatorVersion,
    evaluatorHash: context.evaluatorHash,
    runId,
    inputHash: digest({ context, events }),
    runnerHash: context.runnerHash,
    observationContract: context.observationContract ?? null,
    wireFormat: context.wireFormat ?? null,
    physicalCallCountBasis: 'observed-transport-handoff',
    sourceKind: 'synthetic',
    provenanceStatus: 'runner-observed-fixture',
    provenance: {
      project: 'fixture',
      executor: 'fixture-only',
      requestedModel: 'fixture/requested-model',
      harness: 'ocw-quality-fixture-http',
      harnessVersion: '1',
      transportMode: 'fixture-only',
      configHash: context.configHash,
      sourceRevision: context.runnerHash,
    },
    qualityMeasured: false,
    modelQualityScore: null,
    recordedAt: Date.now(),
    cases,
    coverage: { evaluated: cases.filter((c) => c.verdict !== 'unverified').length, required: context.cases.length },
    passed: cases.filter((c) => c.verdict === 'passed').length,
    failed: cases.filter((c) => c.verdict === 'failed').length,
    unverified: cases.filter((c) => c.verdict === 'unverified').length,
    attempts: calls.length,
    physicalCalls: calls.filter((c) => c.dispatchObserved).length,
    receivedResponses: calls.filter((c) => c.httpStatus !== null && c.httpStatus !== undefined).length,
    journalRecovered: recover,
    runCancelled,
    journalHash: digest(events),
  };
  persistQualityRecord(db, record, calls);
  db.prepare('UPDATE objective_quality_capture_runs SET status=? WHERE run_id=?').run(
    recover ? 'recovered' : 'finished',
    runId,
  );
  return { duplicate: false, record: readQualityRun(db, runId) };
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
    runnerObservedFixtureRuns: db
      .prepare(
        "SELECT count(*) AS n FROM objective_quality_runs WHERE json_extract(verdict_json,'$.provenanceStatus')='runner-observed-fixture'",
      )
      .get().n,
    qualityMeasured: false,
    modelQualityScore: null,
  };
}
