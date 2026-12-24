import { physicalFailure } from './physical-call.mjs';
import { quotaJournal, finalUsage } from './quota-journal.mjs';

// Только статистика. В отсутствие авторитетной привязки не угадываем аккаунт или пул.
let controller;
export function installQuotaMonitor(db) {
  controller = db ? quotaJournal(db) : null;
}
let warned = false;
function missed() {
  if (!warned) console.error('OCW: журнал обращений к моделям неполон');
  warned = true;
}
export function eventModel(body) {
  try {
    return JSON.parse(body)?.model;
  } catch {
    return undefined;
  }
}
export function monitorCall(provider, model, transport, origin = 'probe', journal = controller, lineage) {
  if (!journal) return;
  try {
    if (
      typeof model !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model) ||
      /:\/\/|sk-|nvapi-/i.test(model)
    )
      model = 'unidentified';
    const id = journal.begin({ provider, account: 'unbound', pool: 'unbound', model, transport, origin });
    const physical = journal.physical(id, lineage);
    let size = 0,
      chunks = [];
    return {
      id,
      delivery(outcome) {
        try {
          physical.delivery(outcome);
        } catch {
          missed();
        }
      },
      dispatch() {
        try {
          physical.dispatch();
        } catch {
          missed();
        }
      },
      failure(error) {
        try {
          const reason = physicalFailure(error);
          physical.end(reason, reason);
        } catch {
          missed();
        }
        chunks = null;
      },
      headers(res) {
        try {
          physical.headers(res.headers);
          journal.headers(id, { status: res.status ?? res.statusCode, headers: res.headers });
        } catch {
          missed();
        }
      },
      chunk(bytes) {
        try {
          physical.chunk(bytes);
        } catch {
          missed();
        }
        if (!chunks) return;
        size += bytes.length;
        if (size > 1048576) {
          chunks = null;
          return;
        }
        chunks.push(Buffer.from(bytes));
      },
      terminalFrameSeen() {
        try {
          return physical.terminalFrameSeen() === true;
        } catch {
          missed();
          return false;
        }
      },
      terminalEvidence() {
        try {
          return physical.terminalEvidence() === true;
        } catch {
          missed();
          return false;
        }
      },
      finish(response, usage) {
        try {
          if (usage === undefined) {
            const text =
              typeof response.body === 'string'
                ? response.body
                : chunks?.length
                  ? Buffer.concat(chunks).toString('utf8')
                  : undefined;
            usage = finalUsage(text);
          }
          if (typeof response.body === 'string' && !size) physical.chunk(Buffer.from(response.body));
          physical.end(
            'eof',
            response.status >= 400 ? 'http' : null,
            Number.isSafeInteger(usage?.total_tokens) && usage.total_tokens >= 0 ? 'reported' : 'unknown',
          );
          journal.finish(id, { status: response.status, headers: response.headers, usage });
        } catch {
          missed();
        }
        chunks = null;
      },
    };
  } catch {
    missed();
  }
}

// Оборачиваем именно обмен внутри повтора. Ошибка сети оставляет незакрытое намерение.
export async function meterExchange(provider, method, body, transport, send, lineage) {
  if (!controller) return send();
  const call = monitorCall(
    provider,
    method === 'GET' ? 'catalog' : eventModel(body),
    transport,
    method === 'GET' ? 'metadata' : 'probe',
    controller,
    lineage,
  );
  try {
    const response = await send(call);
    call?.finish(response);
    return response;
  } catch (error) {
    call?.failure(error);
    throw error;
  }
}

// Читаем те же байты в том же обмене, без clone/tee и повторной сети.
export async function observedText(response, observation) {
  if (!observation || !response.body?.getReader) return response.text();
  const reader = response.body.getReader(),
    chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      observation.chunk(value);
      chunks.push(Buffer.from(value));
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  } finally {
    reader.releaseLock();
  }
}
