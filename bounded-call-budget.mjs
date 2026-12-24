import { ENGINEERING_TASK_DURATION_MS, validEngineeringRetryBudget } from './src/common/index.mjs';
// Локальные caps одной single-use попытки, не remaining или точный input-tokenizer upstream.
export const boundedCallLimits = Object.freeze({
  calls: 12,
  outputTokens: 15000,
  requestBytes: 128 * 1024,
  responseBytes: 256 * 1024,
  durationMs: 140000,
});

// Owner-approved native engineering bound; legacy docs retain 140 seconds.
export const ENGINEERING_CALL_DURATION_MS = ENGINEERING_TASK_DURATION_MS;
export const boundedCallBudgetEncoding = (deferred = false, durationMs = boundedCallLimits.durationMs, retryBudget) => {
  if (![boundedCallLimits.durationMs, ENGINEERING_CALL_DURATION_MS].includes(durationMs))
    throw Error('Неверный срок бюджета');
  if (
    retryBudget !== undefined &&
    (!deferred || durationMs !== ENGINEERING_CALL_DURATION_MS || !validEngineeringRetryBudget(retryBudget))
  )
    throw Error('Неверный остаток бюджета');
  const limits = {
    ...boundedCallLimits,
    durationMs,
    ...(retryBudget !== undefined && {
      calls: retryBudget.remainingCalls,
      outputTokens: retryBudget.remainingOutputTokens,
    }),
  };
  return JSON.stringify(deferred ? { ...limits, clock: 'verified-dispatch-v1' } : limits);
};

export function boundedCallBudget(
  db,
  model,
  now = Date.now,
  { deferUntilVerifiedDispatch = false, durationMs = boundedCallLimits.durationMs, retryBudget } = {},
) {
  if (typeof deferUntilVerifiedDispatch !== 'boolean') throw Error('Неверный режим бюджета');
  if (typeof model !== 'string' || !model || model.length > 128) throw Error('Неверная модель бюджета');
  db.exec(`CREATE TABLE IF NOT EXISTS bounded_call_budget(
    id INTEGER PRIMARY KEY CHECK(id=1), model TEXT NOT NULL, limits_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL, calls INTEGER NOT NULL, output_reserved INTEGER NOT NULL,
    local_refusals INTEGER NOT NULL, last_refusal TEXT)`);
  const limits = boundedCallBudgetEncoding(deferUntilVerifiedDispatch, durationMs, retryBudget);
  const capLimits = JSON.parse(limits);
  db.prepare(`INSERT OR IGNORE INTO bounded_call_budget VALUES(1,?,?,?,0,0,0,NULL)`).run(
    model,
    limits,
    deferUntilVerifiedDispatch ? 0 : now() + durationMs,
  );
  const state = () => db.prepare('SELECT * FROM bounded_call_budget WHERE id=1').get();
  const saved = state();
  const priorDeferred =
    retryBudget === undefined && deferUntilVerifiedDispatch && saved.limits_json === boundedCallBudgetEncoding(true);
  const priorArmed =
    retryBudget === undefined &&
    deferUntilVerifiedDispatch &&
    saved.limits_json === boundedCallBudgetEncoding() &&
    saved.expires_at > 0;
  const effectiveDurationMs = priorDeferred || priorArmed ? boundedCallLimits.durationMs : durationMs;
  if (
    saved.model !== model ||
    (saved.limits_json !== limits && !priorDeferred && !priorArmed) ||
    !Number.isSafeInteger(saved.expires_at) ||
    saved.expires_at < 0 ||
    (saved.expires_at === 0 &&
      (!deferUntilVerifiedDispatch ||
        saved.limits_json !== boundedCallBudgetEncoding(true, effectiveDurationMs, retryBudget)))
  )
    throw Error('Бюджет попытки не совпал');
  const canArm = saved.limits_json === boundedCallBudgetEncoding(true, effectiveDurationMs, retryBudget);
  function reject(reason, statusCode) {
    db.prepare('UPDATE bounded_call_budget SET local_refusals=local_refusals+1,last_refusal=? WHERE id=1').run(reason);
    throw Object.assign(Error('Локальный бюджет попытки удержан'), { boundedRejection: true, statusCode });
  }
  return {
    durationMs: effectiveDurationMs,
    get deadline() {
      return state().expires_at;
    },
    ready(absoluteDeadline) {
      const row = state();
      return (
        Number.isSafeInteger(absoluteDeadline) &&
        absoluteDeadline > now() &&
        row.calls === 0 &&
        row.output_reserved === 0 &&
        (row.expires_at === 0 ? canArm : row.expires_at > now())
      );
    },
    // Root-protected model gate invokes this only after live runner registration
    // and request validation. Zero is an explicitly new unarmed ledger, never an
    // expired existing ledger. CAS preserves the first arm across crashes/retries.
    armVerifiedDispatch(absoluteDeadline) {
      if (!deferUntilVerifiedDispatch || !Number.isSafeInteger(absoluteDeadline) || absoluteDeadline <= now())
        reject('deadline', 504);
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = state();
        if (row.expires_at === 0) {
          if (!canArm || row.calls !== 0 || row.output_reserved !== 0) throw Error('Бюджет попытки не совпал');
          const start = now(),
            deadline = Math.min(start + effectiveDurationMs, absoluteDeadline);
          if (
            deadline <= start ||
            db
              .prepare(
                'UPDATE bounded_call_budget SET expires_at=? WHERE id=1 AND expires_at=0 AND calls=0 AND output_reserved=0',
              )
              .run(deadline).changes !== 1
          )
            throw Error('Бюджет попытки удержан');
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      const deadline = Math.min(state().expires_at, absoluteDeadline);
      if (deadline <= now()) reject('deadline', 504);
      return deadline;
    },
    responseBytes: boundedCallLimits.responseBytes,
    requestBytes: boundedCallLimits.requestBytes,
    refuse: reject,
    admit(bytes, deadline = state().expires_at) {
      if (!Buffer.isBuffer(bytes) || bytes.length > boundedCallLimits.requestBytes) reject('request-bytes', 413);
      let body;
      try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        reject('request-json', 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body) || body.model !== model) reject('model', 403);
      if ((body.n !== undefined && body.n !== 1) || (body.best_of !== undefined && body.best_of !== 1))
        reject('multiple-completions', 400);
      const field = Object.hasOwn(body, 'max_completion_tokens') ? 'max_completion_tokens' : 'max_tokens';
      if (body[field] !== undefined && (!Number.isSafeInteger(body[field]) || body[field] <= 0))
        reject('output-cap', 400);
      let cap = Math.min(body[field] ?? Infinity, Math.floor(boundedCallLimits.outputTokens / boundedCallLimits.calls));
      // Нельзя вернуть резерв после ошибки/unknown usage. Каждый retry занимает отдельную долю.
      db.exec('BEGIN IMMEDIATE');
      let reason;
      try {
        const row = state();
        if (!Number.isSafeInteger(deadline) || now() >= Math.min(deadline, row.expires_at)) reason = 'deadline';
        else if (row.calls >= capLimits.calls || row.output_reserved >= capLimits.outputTokens) reason = 'call-budget';
        else {
          if (retryBudget !== undefined) cap = Math.min(cap, capLimits.outputTokens - row.output_reserved);
          if (row.output_reserved + cap > capLimits.outputTokens) reason = 'call-budget';
          else
            db.prepare('UPDATE bounded_call_budget SET calls=calls+1,output_reserved=output_reserved+? WHERE id=1').run(
              cap,
            );
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      if (reason) reject(reason, reason === 'deadline' ? 504 : 429);
      delete body.max_tokens;
      delete body.max_completion_tokens;
      body[field] = cap;
      return Buffer.from(JSON.stringify(body));
    },
  };
}
