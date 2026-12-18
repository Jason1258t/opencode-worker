const slots = { main: 'nvidia', freellmapi: 'freellmapi' };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const modelPattern = /^[a-zA-Z0-9._:/-]{1,256}$/;
const errors = new Set([
  'auth',
  'rate-limited',
  'upstream',
  'http',
  'network',
  'timeout',
  'aborted',
  'stream',
  'empty-stream',
]);

export function projectProbeSample(sample) {
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const rate = (value) => (Number.isFinite(value) && value > 0 ? value : null);
  if (
    !sample ||
    !Object.hasOwn(slots, sample.executorId) ||
    slots[sample.executorId] !== sample.provider ||
    !uuid.test(sample.sampleId ?? '') ||
    !modelPattern.test(sample.model ?? '') ||
    !count(sample.runAt) ||
    !['completed', 'failed'].includes(sample.outcome)
  )
    throw new TypeError('Invalid speed probe sample');
  if (sample.physicalCallId !== null && !uuid.test(sample.physicalCallId ?? ''))
    throw new TypeError('Invalid speed probe call identity');
  if (sample.outcome === 'completed' && (!sample.physicalCallId || count(sample.ttftMs) === null))
    throw new TypeError('Missing physical speed probe evidence');

  return {
    schemaVersion: 1,
    kind: 'speed-probe',
    sampleId: sample.sampleId,
    physicalCallId: sample.physicalCallId,
    executorId: sample.executorId,
    provider: sample.provider,
    requestedModel: sample.model,
    actualModel: modelPattern.test(sample.actualModel ?? '') ? sample.actualModel : null,
    upstreamGateway: null, // This transport has no verified upstream gateway signal.
    measuredAt: sample.runAt,
    outcome: sample.outcome,
    errorClass: errors.has(sample.errorClass) ? sample.errorClass : null,
    httpStatus: count(sample.httpStatus) >= 100 && count(sample.httpStatus) <= 599 ? sample.httpStatus : null,
    durationMs: sample.physicalCallId ? count(sample.durationMs) : null,
    ttftMs: count(sample.ttftMs),
    firstAnswerMs: count(sample.firstAnswerMs),
    decodeTps: sample.outcome === 'completed' ? rate(sample.decodeTps) : null,
    endToEndTps: sample.outcome === 'completed' ? rate(sample.endToEndTps) : null,
    usageSemantics: sample.physicalCallId ? 'estimated' : null,
    estimatedGeneratedTokens: sample.physicalCallId ? count(sample.tokens?.output) : null,
  };
}

export function prepareProbeStorage(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS speed_probe_samples (
    sample_id TEXT PRIMARY KEY, physical_call_id TEXT UNIQUE,
    executor_id TEXT NOT NULL CHECK(executor_id IN ('main','freellmapi')),
    measured_at INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_speed_probe_samples_scope
      ON speed_probe_samples(executor_id, measured_at DESC, sample_id DESC);`);
}

export function insertProbeSample(db, sample) {
  const row = projectProbeSample(sample);
  return (
    db
      .prepare(
        `INSERT INTO speed_probe_samples (sample_id, physical_call_id, executor_id, measured_at, payload)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(row.sampleId, row.physicalCallId, row.executorId, row.measuredAt, JSON.stringify(row)).changes > 0
  );
}

export function readProbeSamples(db, executorId, limit = 20) {
  if (!Object.hasOwn(slots, executorId) || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new TypeError('Invalid speed probe query');
  return db
    .prepare(
      `SELECT payload FROM speed_probe_samples WHERE executor_id = ?
    ORDER BY measured_at DESC, sample_id DESC LIMIT ?`,
    )
    .all(executorId, limit)
    .map((r) => JSON.parse(r.payload));
}
