// Локальные caps одной single-use попытки, не remaining или точный input-tokenizer upstream.
export const boundedCallLimits = Object.freeze({
  calls: 12,
  outputTokens: 15000,
  requestBytes: 128 * 1024,
  responseBytes: 256 * 1024,
  durationMs: 140000,
});

export function boundedCallBudget(db, model, now = Date.now) {
  if (typeof model !== 'string' || !model || model.length > 128) throw Error('Неверная модель бюджета');
  db.exec(`CREATE TABLE IF NOT EXISTS bounded_call_budget(
    id INTEGER PRIMARY KEY CHECK(id=1), model TEXT NOT NULL, limits_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL, calls INTEGER NOT NULL, output_reserved INTEGER NOT NULL,
    local_refusals INTEGER NOT NULL, last_refusal TEXT)`);
  const limits = JSON.stringify(boundedCallLimits);
  db.prepare(`INSERT OR IGNORE INTO bounded_call_budget VALUES(1,?,?,?,0,0,0,NULL)`).run(
    model,
    limits,
    now() + boundedCallLimits.durationMs,
  );
  const state = () => db.prepare('SELECT * FROM bounded_call_budget WHERE id=1').get();
  const saved = state();
  if (saved.model !== model || saved.limits_json !== limits || !Number.isSafeInteger(saved.expires_at))
    throw Error('Бюджет попытки не совпал');
  function reject(reason, statusCode) {
    db.prepare('UPDATE bounded_call_budget SET local_refusals=local_refusals+1,last_refusal=? WHERE id=1').run(reason);
    throw Object.assign(Error('Локальный бюджет попытки удержан'), { boundedRejection: true, statusCode });
  }
  return {
    deadline: saved.expires_at,
    responseBytes: boundedCallLimits.responseBytes,
    requestBytes: boundedCallLimits.requestBytes,
    refuse: reject,
    admit(bytes, deadline = saved.expires_at) {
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
      const cap = Math.min(
        body[field] ?? Infinity,
        Math.floor(boundedCallLimits.outputTokens / boundedCallLimits.calls),
      );
      // Нельзя вернуть резерв после ошибки/unknown usage. Каждый retry занимает отдельную долю.
      db.exec('BEGIN IMMEDIATE');
      let reason;
      try {
        const row = state();
        if (!Number.isSafeInteger(deadline) || now() >= Math.min(deadline, row.expires_at)) reason = 'deadline';
        else if (row.calls >= boundedCallLimits.calls || row.output_reserved + cap > boundedCallLimits.outputTokens)
          reason = 'call-budget';
        else
          db.prepare('UPDATE bounded_call_budget SET calls=calls+1,output_reserved=output_reserved+? WHERE id=1').run(
            cap,
          );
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
