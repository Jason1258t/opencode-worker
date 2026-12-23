import { physicalCall } from './physical-call.mjs';
import { randomUUID } from 'node:crypto';

// Только числовые поля. Не сохраняем URL, произвольные заголовки, промпты, ответы и ключи.
function count(v) {
  if (typeof v === 'string' && /^\d{1,16}$/.test(v)) v = Number(v);
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}
export function quotaMetadata(headers, usage) {
  const get = (name) => (typeof headers?.get === 'function' ? headers.get(name) : headers?.[name]);
  const counters = {};
  for (const unit of [
    'tokens',
    'requests',
    'tokens-minute',
    'requests-minute',
    'requests-day',
    'tokens-day',
    'user-rpm',
  ]) {
    const limit = count(get('x-ratelimit-limit-' + unit));
    const remaining = count(get('x-ratelimit-remaining-' + unit));
    const reset = get('x-ratelimit-reset-' + unit);
    const resetHint =
      typeof reset === 'string' && reset.length <= 32 && /^[0-9smhd.]{1,32}$/.test(reset) ? reset : null;
    if (limit !== null || remaining !== null || resetHint !== null) counters[unit] = { limit, remaining, resetHint };
  }
  const retryAfterSeconds = count(get('retry-after'));
  const tokens = count(usage?.total_tokens);
  // Маршрут из ответа не определяет аккаунт. Сохраняем только известный формат и провайдера.
  const via = get('x-routed-via');
  const routedVia =
    typeof via === 'string' &&
    /^(?:aihorde|cloudflare|google|groq|openrouter|ovh|unorouter|nvidia)\/[a-z0-9._:/-]{1,110}$/i.test(via) &&
    !/sk-|nvapi-|:\/\/|[a-z0-9_]{35}/i.test(via)
      ? via
      : null;
  return { counters, retryAfterSeconds, tokens, ...(routedVia && { routedVia }) };
}

// Запись намерения до отправки сохраняет неопределённые исходы при рестарте.
// Журнал не выдаёт полномочия запуска и не меняет trusted_quota_observations.
export function quotaJournal(db, now = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS quota_http_calls (
 id TEXT PRIMARY KEY,provider TEXT NOT NULL,account TEXT NOT NULL,pool TEXT NOT NULL,
 model TEXT NOT NULL,transport TEXT NOT NULL,origin TEXT NOT NULL,
 started INTEGER NOT NULL, ended INTEGER, status INTEGER, metadata TEXT)`);
  const insert = db.prepare(
    'INSERT INTO quota_http_calls(id,provider,account,pool,model,transport,origin,started) VALUES(?,?,?,?,?,?,?,?)',
  );
  const partial = db.prepare(
    'UPDATE quota_http_calls SET status=?,metadata=? WHERE id=? AND status IS NULL AND ended IS NULL',
  );
  const close = db.prepare('UPDATE quota_http_calls SET ended=?,status=?,metadata=? WHERE id=? AND ended IS NULL');
  return {
    physical(id, lineage, clock) {
      return physicalCall(db, id, lineage, clock);
    },
    begin({ provider, account, pool, model, transport, origin }, id = randomUUID()) {
      if (
        !['nvidia', 'freellmapi', 'ollama', 'sybil'].includes(provider) ||
        !['live', 'probe', 'benchmark', 'metadata'].includes(origin) ||
        ![account, pool, model, transport].every(
          (x) =>
            typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(x) && !/:\/\/|sk-|nvapi-/i.test(x),
        ) ||
        typeof id !== 'string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
      )
        throw Error('Неверная привязка вызова');
      insert.run(id, provider, account, pool, model, transport, origin, now());
      return id;
    },
    headers(id, { status, headers }) {
      if (!Number.isInteger(status) || status < 100 || status > 599) throw Error('Неверный статус');
      return partial.run(status, JSON.stringify({ ...quotaMetadata(headers), observedAt: now() }), id).changes === 1;
    },
    finish(id, { status, headers, usage }) {
      if (!Number.isInteger(status) || status < 100 || status > 599) throw Error('Неверный статус');
      const first = db.prepare('SELECT status,metadata FROM quota_http_calls WHERE id=?').get(id);
      if (first?.status != null && first.status !== status) throw Error('Конфликт квитанции вызова');
      const observedAt = first?.metadata ? JSON.parse(first.metadata).observedAt : undefined;
      const data = JSON.stringify({ ...quotaMetadata(headers, usage), observedAt });
      if (close.run(now(), status, data, id).changes === 1) return true;
      const previous = db.prepare('SELECT status,metadata FROM quota_http_calls WHERE id=?').get(id);
      if (previous?.status === status && previous.metadata === data) return false;
      throw Error('Конфликт квитанции вызова');
    },
    report({ provider, account, pool, transport }, from, to) {
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) throw Error('Неверное окно');
      const result = db
        .prepare(
          `SELECT count(*) attempts,count(ended) responses,count(*) FILTER(WHERE origin='metadata') metadataRequests,
 count(*)-count(ended) unresolved,count(*) FILTER(WHERE status=429) throttled,
 count(*) FILTER(WHERE origin!='metadata' AND json_extract(metadata,'$.tokens') IS NULL) missingUsage,
 sum(CASE WHEN origin!='metadata' THEN json_extract(metadata,'$.tokens') END) reportedTokens
 FROM quota_http_calls WHERE provider=? AND account=? AND pool=? AND transport=? AND started>=? AND started<?`,
        )
        .get(provider, account, pool, transport, from, to);
      return { ...result, remainingTokens: null, trust: 'unknown' };
    },
  };
}

// Учитываем только одну итоговую запись OpenAI SSE перед [DONE].
// Незавершённый поток, неоднозначная сумма или чужой формат оставляют расход неизвестным.
export function finalUsage(body) {
  if (typeof body !== 'string' || body.length > 1048576) return;
  try {
    if (body.trimStart().startsWith('{')) return JSON.parse(body)?.usage;
    const text = body.replace(/\r\n?/g, '\n');
    if (!text.endsWith('\n\n')) return;
    let usage,
      done = false;
    for (const frame of text.split('\n\n')) {
      const data = [];
      for (const line of frame.split('\n')) {
        if (!line || line.startsWith(':') || line.startsWith('id:') || line === 'event: message') continue;
        if (!line.startsWith('data:')) return;
        data.push(line.slice(5));
      }
      if (!data.length) continue;
      if (done) return;
      const payload = data.join('\n').trim();
      if (payload === '[DONE]') {
        done = true;
        continue;
      }
      if (usage) return;
      const chunk = JSON.parse(payload);
      if (!Array.isArray(chunk?.choices) || chunk.error) return;
      if (chunk.usage != null) {
        if (
          chunk.choices.length !== 0 ||
          !Number.isSafeInteger(chunk.usage.total_tokens) ||
          chunk.usage.total_tokens < 0
        )
          return;
        usage = chunk.usage;
      }
    }
    if (done) return usage;
  } catch {
    return undefined;
  }
}

// Обёртка одного обмена без внутренних повторов. Ошибка транспорта оставляет запись открытой.
export async function observeExchange(journal, binding, exchange, id) {
  const call = journal.begin(binding, id);
  const response = await exchange();
  const usage = finalUsage(response.body);
  journal.finish(call, { status: response.status, headers: response.headers, usage });
  return response;
}
