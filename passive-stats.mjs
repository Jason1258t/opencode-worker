/** Оконные измерения SDK: только метаданные, без внешнего экспорта и рейтингов. */
const DAY = 86400000;
export const PASSIVE_POLICY = 'sdk-window-v1';
const metrics = {
  ttft: 'ttft_ms',
  firstAnswer: 'first_answer_latency_ms',
  stream: 'stream_duration_ms',
  decode: 'decode_duration_ms',
};
function distribution(values, eligible, measuredAt, asOf) {
  const sorted = values.filter((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const n = sorted.length;
  const q = (p) => (n ? sorted[Math.max(0, Math.ceil(p * n) - 1)] : null);
  return {
    n,
    eligible,
    coverage: eligible ? n / eligible : null,
    p50Ms: q(0.5),
    p95Ms: n >= 20 ? q(0.95) : null,
    status: !n ? 'unknown' : asOf - measuredAt > DAY ? 'stale' : n < 20 ? 'insufficient' : 'measured',
  };
}
export function passiveStats(db, { asOf = Date.now(), limit = 30 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30) throw new TypeError('Неверный лимит групп');
  if (!Number.isSafeInteger(asOf) || asOf <= 0) throw new TypeError('Неверная граница окна');
  const rows = db
    .prepare(
      `SELECT project,executor,model,role,observation_version,occurred_at,received_at,attempt_id,
    outcome,error_class,ttft_ms,first_answer_latency_ms,stream_duration_ms,decode_duration_ms
    FROM generation_events WHERE event_type='end' AND origin='live' AND event_id LIKE 'g1:sdk-step:%'
    AND occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at,id`,
    )
    .all(asOf - 30 * DAY, asOf);
  const windows = [1, 7, 30].map((days) => {
    const groups = new Map();
    for (const row of rows) {
      if (row.occurred_at < asOf - days * DAY) continue;
      const key = JSON.stringify([row.project, row.executor, row.model, row.role, row.observation_version]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const all = [...groups.values()]
      .map((samples) => {
        const r = samples[0],
          measuredAt = samples.reduce((latest, x) => Math.max(latest, x.occurred_at), 0);
        const outcomes = {},
          errors = {};
        for (const s of samples) {
          outcomes[s.outcome] = (outcomes[s.outcome] ?? 0) + 1;
          if (s.error_class) errors[s.error_class] = (errors[s.error_class] ?? 0) + 1;
        }
        return {
          project: r.project,
          executor: r.executor,
          model: r.model,
          role: r.role,
          harnessVersion: r.observation_version,
          sampleKind: 'sdk-step',
          origin: 'live',
          source: 'opencode-sdk',
          samples: samples.length,
          independentAttempts: new Set(samples.map((x) => x.attempt_id)).size,
          measuredAt,
          receivedAt: samples.reduce((latest, x) => Math.max(latest, x.received_at), 0),
          validUntil: measuredAt + DAY,
          transportRetries: null,
          gateway: null,
          comparableWorkload: false,
          outcomes,
          errors,
          metrics: Object.fromEntries(
            Object.entries(metrics).map(([name, column]) => [
              name,
              distribution(
                samples.map((x) => x[column]),
                samples.length,
                measuredAt,
                asOf,
              ),
            ]),
          ),
        };
      })
      .sort((a, b) => b.samples - a.samples || JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return {
      days,
      from: asOf - days * DAY,
      to: asOf,
      totalGroups: all.length,
      truncated: all.length > limit,
      groups: all.slice(0, limit),
    };
  });
  const summary = {
    schemaVersion: 1,
    policyVersion: PASSIVE_POLICY,
    asOf,
    source: 'local-generation-events',
    windows: windows.map(({ groups: _groups, ...window }) => window),
    rows: windows.flatMap((w) =>
      w.groups.map(
        ({
          metrics,
          sampleKind: _kind,
          origin: _origin,
          source: _source,
          comparableWorkload: _comparable,
          ...group
        }) => ({
          ...group,
          days: w.days,
          ...Object.fromEntries(
            Object.entries(metrics).flatMap(([name, value]) =>
              Object.entries(value).map(([field, v]) => [name + field[0].toUpperCase() + field.slice(1), v]),
            ),
          ),
        }),
      ),
    ),
    lateEvents: 'recomputed-from-raw',
    persistedAggregates: false,
  };
  // Оставляем место истории и остальным полям в серверном лимите снимка 256 КБ.
  while (Buffer.byteLength(JSON.stringify(summary)) > 48 * 1024 && summary.rows.length) {
    const removed = summary.rows.pop();
    summary.windows.find((w) => w.days === removed.days).truncated = true;
  }
  return summary;
}
