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
export function monitorCall(provider, model, transport, origin = 'probe', journal = controller) {
  if (!journal) return;
  try {
    if (
      typeof model !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model) ||
      /:\/\/|sk-|nvapi-/i.test(model)
    )
      model = 'unidentified';
    const id = journal.begin({ provider, account: 'unbound', pool: 'unbound', model, transport, origin });
    let size = 0,
      chunks = [];
    return {
      headers(res) {
        try {
          journal.headers(id, { status: res.status ?? res.statusCode, headers: res.headers });
        } catch {
          missed();
        }
      },
      chunk(bytes) {
        if (!chunks) return;
        size += bytes.length;
        if (size > 1048576) {
          chunks = null;
          return;
        }
        chunks.push(Buffer.from(bytes));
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
export async function meterExchange(provider, method, body, transport, send) {
  if (!controller) return send();
  const call = monitorCall(
    provider,
    method === 'GET' ? 'catalog' : eventModel(body),
    transport,
    method === 'GET' ? 'metadata' : 'probe',
  );
  const response = await send(call);
  call?.finish(response);
  return response;
}
