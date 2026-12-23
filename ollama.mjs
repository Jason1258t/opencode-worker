import { randomUUID as telemetryUUID } from 'node:crypto';
import { meterExchange, observedText } from './quota-monitor.mjs';
/**
 * Модель Ollama для worker: локальный бесплатный бэкенд OpenCode (localhost:11434/v1).
 * Модуль без зависимостей — worker ставится копированием папки.
 *
 * Источник истины — каталог Ollama (GET /api_tags) и OpenAI-совместимый эндпоинт
 * (/v1/models, /v1/chat/completions). URL берётся из конфига worker
 * (http://localhost:11434 по умолчанию) и передаётся в функции параметром.
 * Ключ не требуется: Ollama на loopback работает без(auth). OLLAMA_API_KEY читается из
 * окружения только если задан. Модель добавляет хозяин — код не полагается на конкретную
 * модель и не устанавливает/не удаляет её.
 */
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { failureText, networkFailure } from './net.mjs';
import { emitTelemetry, modelKey } from './providers.mjs';
import { retryAfter } from './retry.mjs';

export const provider = 'ollama';
/** Базовый URL Ollama по умолчанию (OpenAI-совместимый эндпоинт на том же порту). */
export const defaultBaseUrl = 'http://localhost:11434';
/** Каталог моделей Ollama: GET /api/tags. */
export function catalogUrl(baseUrl) {
  const base = (baseUrl ?? defaultBaseUrl).replace(/\/+$/, '');
  return `${base}/api/tags`;
}
/** OpenAI-совместимый каталог: GET /v1/models. */
export function modelsUrl(baseUrl) {
  const base = (baseUrl ?? defaultBaseUrl).replace(/\/+$/, '');
  return `${base}/v1/models`;
}
/** Чат: POST /v1/chat/completions. */
export function chatUrl(baseUrl) {
  const base = (baseUrl ?? defaultBaseUrl).replace(/\/+$/, '');
  return `${base}/v1/chat/completions`;
}
/** Базовый URL для opencode.json. */
export function providerBaseUrl(baseUrl) {
  const base = (baseUrl ?? defaultBaseUrl).replace(/\/+$/, '');
  return `${base}/v1`;
}
/** Прокси поднимает туннель не мгновенно: на подключение и рукопожатие — отдельный запас времени. */
const tunnelTimeoutMs = 45000;

/** Предпочтительные модели агента: пусто — модель добавляет хозяин, подсказки не задаём. */
export const preferredModels = [];

/** Модели без диалога: эмбеддинги, классификаторы, перевод, стражи, мультимодальные. */
const nonChat = [
  /embed/i,
  /clip/i,
  /guard/i,
  /safety/i,
  /nemoretriever/i,
  /detect/i,
  /translate/i,
  /gliner/i,
  /pii/i,
  /calibration/i,
  /ising/i,
  /synthetic/i,
  /omni/i,
  /cosmos/i,
  /video/i,
];

/** Явные признаки coding-модели: владелец каталога или имя. У Ollama нет владельцев. */
const codingOwners = new Set();

/** Cooldown с TTL на провайдер/модель: ключ — идентификатор модели, значение — время истечения. */
const cooldowns = new Map();

/** Записать cooldown для модели (ms с текущего момента). */
function setCooldown(model, retryAfterMs) {
  if (!retryAfterMs || retryAfterMs <= 0) return;
  const until = Date.now() + retryAfterMs;
  const existing = cooldowns.get(model);
  cooldowns.set(model, { cooldownUntil: existing ? Math.max(existing.cooldownUntil, until) : until });
}

/** Получить активный cooldown для модели (ms до истечения) или null. Истёвшие записи удаляются. */
function getCooldown(model) {
  const entry = cooldowns.get(model);
  if (!entry) return null;
  const now = Date.now();
  if (now >= entry.cooldownUntil) {
    cooldowns.delete(model);
    return null;
  }
  return entry.cooldownUntil - now;
}

/** Есть ли любой активный cooldown у провайдера (по любым моделям). Возвращает ms до истечения или null. */
function anyCooldown() {
  let earliest = null;
  for (const model of cooldowns.keys()) {
    const remaining = getCooldown(model);
    if (remaining !== null && (earliest === null || remaining < earliest)) earliest = remaining;
  }
  return earliest;
}

/** Нормализовать ошибку провайдера в единую схему. */
function normalizeProviderError({ status, message, retryAfterHeader, isNetwork }) {
  if (isNetwork) {
    return { class: 'network', status: null, message, retryAfterMs: null };
  }
  let cls;
  let retryAfterMs = null;
  if (status === 429) {
    const isQuota = /quota|exhausted|limit/i.test(message ?? '');
    cls = isQuota ? 'quota_exhausted' : 'rate_limited';
    if (retryAfterHeader !== undefined && retryAfterHeader !== null && retryAfterHeader !== '') {
      retryAfterMs = retryAfter(retryAfterHeader);
    } else {
      retryAfterMs = 60 * 1000;
    }
  } else if (status !== null && status >= 502 && status <= 504) {
    cls = 'capacity';
    if (retryAfterHeader !== undefined && retryAfterHeader !== null && retryAfterHeader !== '') {
      retryAfterMs = retryAfter(retryAfterHeader);
    }
  } else if (status === 401 || status === 403) {
    cls = 'auth';
  } else if (status) {
    cls = 'unknown';
  } else {
    cls = 'unknown';
  }
  return { class: cls, status: status ?? null, message, retryAfterMs };
}

/** Идентификатор каталога из полного имени модели OpenCode: ollama/qwen2.5-coder:7b → qwen2.5-coder:7b. */
export function catalogId(model) {
  const value = String(model ?? '').trim();
  if (!value) return '';
  const parts = value.split('/');
  return parts.length > 1 && parts[0] === provider ? parts.slice(1).join('/') : value;
}

/** Полное имя модели для OpenCode: qwen2.5-coder:7b → ollama/qwen2.5-coder:7b. */
export function providerModel(id) {
  const value = String(id ?? '').trim();
  return value ? `${provider}/${value}` : '';
}

/** Модель без диалогового интерфейса — агентом не годится. */
export function isChatModel(id) {
  return !nonChat.some((pattern) => pattern.test(id));
}

/** Модель, выпущенная для написания кода. */
export function isCodingModel(id) {
  const owner = id.split('/')[0]?.toLowerCase() ?? '';
  return codingOwners.has(owner) || /(^|[-_/])(code|coder|coding)([-_/]|$)/i.test(id);
}

/**
 * Порядок кандидатов из каталога: настроенная модель (если она ещё доступна), затем предпочтения,
 * затем coding-модели, затем остальные диалоговые. Модели без диалога отбрасываются.
 */
export function candidates(catalog, { previous, preferred = preferredModels } = {}) {
  const available = (catalog ?? []).map((id) => String(id ?? '').trim()).filter(Boolean);
  const chat = available.filter(isChatModel);
  const current = catalogId(previous);
  const ordered = [];
  const push = (id) => {
    if (id && chat.includes(id) && !ordered.includes(id)) ordered.push(id);
  };
  if (current && chat.includes(current)) push(current);
  for (const id of preferred) push(id);
  for (const id of [...chat].filter(isCodingModel).sort()) push(id);
  for (const id of [...chat].sort()) push(id);
  return { ordered, available, chat };
}

/**
 * Решение по настроенной модели: оставить как есть или заменить.
 * manual — владелец закрепил модель сам: молчаливая замена недопустима, только понятная ошибка.
 */
export function resolveModel({ catalog, model, source = 'auto', preferred = preferredModels } = {}) {
  const current = catalogId(model);
  const { ordered, available } = candidates(catalog, { previous: current, preferred });
  const present = current && available.includes(current);
  if (present)
    return { action: 'keep', model: current, candidates: ordered, reason: 'настроенная модель есть в каталоге' };
  if (!ordered.length)
    return {
      action: 'require',
      model: '',
      candidates: [],
      reason: current
        ? `в каталоге нет диалоговых моделей, а настроенная ${current} отсутствует`
        : 'в каталоге нет диалоговых моделей',
    };
  if (current && source === 'manual')
    return {
      action: 'require',
      model: '',
      candidates: ordered,
      reason: `настроенная модель ${current} отсутствует в каталоге Ollama`,
    };
  return {
    action: current ? 'replace' : 'select',
    model: ordered[0],
    candidates: ordered,
    reason: current ? `настроенная модель ${current} отсутствует в каталоге Ollama` : 'модель ещё не выбрана',
  };
}

/** Каталог Ollama: список имён моделей из GET /api_tags. Ошибка с кодом — отдельно от пустого каталога. */
export async function fetchCatalog({ url, key, timeoutMs = 20000, signal } = {}) {
  if (!url) {
    const failure = networkFailure({ operation: 'catalog', url: '', endpoint: '' });
    throw Object.assign(new Error('Ollama: не задан URL каталога'), { code: 'unavailable', network: failure });
  }
  const targetUrl = catalogUrl(url);
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(targetUrl, { headers, timeoutMs, signal });
  } catch (e) {
    const failure = networkFailure({
      operation: 'catalog',
      url: targetUrl,
      error: e,
      durationMs: Date.now() - started,
    });
    throw Object.assign(new Error(`Каталог Ollama недоступен: ${failureText(failure)}`), {
      code: 'unavailable',
      network: failure,
    });
  }
  if (response.status !== 200) {
    const text = response.body ?? '';
    const code = response.status === 401 || response.status === 403 ? 'unauthorized' : 'http';
    const failure = networkFailure({
      operation: 'catalog',
      url: targetUrl,
      status: response.status,
      durationMs: Date.now() - started,
    });
    throw Object.assign(new Error(`Каталог Ollama: HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`), {
      code,
      network: failure,
    });
  }
  const data = JSON.parse(response.body || '{}');
  const items = Array.isArray(data?.models) ? data.models : [];
  const ids = items.map((item) => item?.name).filter((id) => typeof id === 'string');
  if (!ids.length) throw Object.assign(new Error('Каталог Ollama: пустой ответ'), { code: 'empty' });
  return ids;
}

/** Контрольный запрос: модель должна ответить. */
export async function controlRequest({ url, key, model, timeoutMs = 120000, signal } = {}) {
  const targetUrl = chatUrl(url);
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(targetUrl, {
      method: 'POST',
      headers: key
        ? { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
        : { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: String(model ?? '').trim(),
        messages: [{ role: 'user', content: 'Ответь одним словом: OK' }],
        // Рассуждающие модели сначала пишут reasoning: короткий лимит обрывает ответ до content.
        max_tokens: 256,
        temperature: 0,
      }),
      timeoutMs,
      signal,
    });
  } catch (e) {
    const failure = networkFailure({
      operation: 'control',
      url: targetUrl,
      error: e,
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      detail: `ответ не получен: ${failureText(failure)}`,
      network: failure,
      durationMs: Date.now() - started,
    };
  }
  if (response.status !== 200) {
    const text = response.body ?? '';
    const failure = networkFailure({
      operation: 'control',
      url: targetUrl,
      status: response.status,
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      detail: `HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`,
      network: failure,
      headers: response.headers,
      durationMs: Date.now() - started,
    };
  }
  const data = JSON.parse(response.body || '{}');
  const message = data?.choices?.[0]?.message;
  const answer = typeof message?.content === 'string' ? message.content.trim() : '';
  if (answer) return { ok: true, detail: answer.slice(0, 80), durationMs: Date.now() - started };
  const reasoning = typeof message?.reasoning_content === 'string' ? message.reasoning_content.trim() : '';
  if (reasoning)
    return { ok: true, detail: `ответ рассуждения: ${reasoning.slice(0, 60)}`, durationMs: Date.now() - started };
  return { ok: false, detail: 'пустой ответ', durationMs: Date.now() - started };
}

/**
 * Прокси из worker.env для собственных запросов worker: без него каталог и контрольный запрос
 * не доходят до Ollama. Переменные читаются один раз — до первого запроса в процессе.
 */
export function applyProxyEnv(env = {}) {
  const proxy = env.HTTPS_PROXY ?? env.HTTP_PROXY;
  if (proxy) {
    process.env.HTTPS_PROXY = proxy;
    process.env.HTTP_PROXY = env.HTTP_PROXY ?? proxy;
    if (env.NO_PROXY) process.env.NO_PROXY = env.NO_PROXY;
  }
  return Boolean(proxy);
}

/** NO_PROXY: адрес, который идёт напрямую, мимо прокси. */
export function bypassProxy(host, noProxy = '') {
  const target = String(host).toLowerCase();
  return String(noProxy)
    .split(',')
    .map((entry) => entry.trim().toLowerCase().replace(/:\d+$/, ''))
    .filter(Boolean)
    .some((entry) => {
      if (entry === '*') return true;
      const bare = entry.startsWith('.') ? entry.slice(1) : entry;
      return target === bare || target.endsWith(`.${bare}`);
    });
}

/** Заголовки CONNECT-ответа прокси до конца. */
async function readHead(socket, timeoutMs = 20000) {
  let buffer = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error('таймаут ответа прокси'));
    }, timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      cleanup();
      const rest = Buffer.from(buffer.slice(end + 4), 'latin1');
      if (rest.length) socket.unshift(rest);
      resolve(buffer.slice(0, end));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.once('error', onError);
  });
}

/** Туннель до провайдера через HTTP CONNECT proxy: тот же путь, что и у дочерних процессов OpenCode. */
async function connectThroughProxy(proxyUrl, host, port, timeoutMs = tunnelTimeoutMs, signal) {
  const proxy = new URL(proxyUrl);
  signal?.throwIfAborted();
  const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port || 80) });
  let secure;
  const abort = () => {
    socket.destroy(signal.reason);
    secure?.destroy(signal.reason);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('таймаут подключения к прокси'));
      }, timeoutMs);
      const done = (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      socket.once('connect', () => done());
      socket.once('error', done);
    });
    const lines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
    if (proxy.username) {
      const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      lines.push(`Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    const head = await readHead(socket, timeoutMs);
    const status = /^HTTP\/1\.[01] (\d+)/.exec(head);
    if (!status || status[1] !== '200') {
      socket.destroy();
      throw new Error(`прокси ${proxy.hostname}:${proxy.port || 80} ответил «${head.split('\r\n')[0] || 'пусто'}»`);
    }
    secure = tls.connect({ socket, servername: host });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        secure.destroy();
        reject(new Error('таймаут TLS-рукопожатия'));
      }, timeoutMs);
      const done = (error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      secure.once('secureConnect', () => done());
      secure.once('error', done);
    });
    return secure;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

/** Агент https, который открывает соединение через CONNECT proxy. Соединение переиспользуется. */
const proxyAgents = new Map();
function proxyAgent(proxyUrl) {
  const cached = proxyAgents.get(proxyUrl);
  if (cached) return cached;
  const agent = new https.Agent({ keepAlive: true, maxSockets: 2, keepAliveMsecs: 30000 });
  agent.createConnection = (options, callback) => {
    const host = options.host ?? options.hostname;
    const port = Number(options.port ?? 443);
    connectThroughProxy(proxyUrl, host, port, tunnelTimeoutMs, options.ocwShutdownSignal).then(
      (socket) => callback(null, socket),
      (error) => callback(error),
    );
  };
  proxyAgents.set(proxyUrl, agent);
  return agent;
}

/** Запрос к Ollama: напрямую или через CONNECT proxy из worker.env. Поддерживает loopback (http://localhost:11434). */
export async function providerFetch(url, { method = 'GET', headers = {}, body, timeoutMs = 20000, signal } = {}) {
  const logicalRequestId = telemetryUUID();
  const target = new URL(url);
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
  if (!proxyUrl || bypassProxy(target.hostname, process.env.NO_PROXY)) {
    return await meterExchange(
      'ollama',
      method,
      body,
      'fetch',
      async (observation) => {
        const response = await fetch(url, {
          method,
          headers,
          body,
          ...(observation && { redirect: 'manual' }),
          signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
        });
        observation?.headers(response);
        return { status: response.status, body: await observedText(response, observation), headers: response.headers };
      },
      { logicalRequestId, retryIndex: 0 },
    );
  }
  const port = Number(target.port || 443);
  // Прокси изредка не поднимает туннель с первого раза: одна попытка повтора без ответа провайдера.
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted();
    try {
      return await meterExchange(
        'ollama',
        method,
        body,
        'proxy',
        (observation) => proxyRequest({ observation, target, port, method, headers, body, timeoutMs, signal }),
        { logicalRequestId, retryIndex: attempt },
      );
    } catch (e) {
      if (signal?.aborted) throw e;
      lastError = e;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw lastError;
}

/** Один запрос через туннель прокси. */
function proxyRequest({ observation, target, port, method, headers, body, timeoutMs, signal }) {
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
  return new Promise((resolve, reject) => {
    const request = https.request({
      host: target.hostname,
      port,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      agent: proxyAgent(proxyUrl),
      ocwShutdownSignal: signal,
      signal,
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('таймаут запроса провайдера')));
    request.on('response', (res) => {
      observation?.headers(res);
      const chunks = [];
      res.on('data', (chunk) => {
        observation?.chunk(chunk);
        chunks.push(chunk);
      });
      res.on('end', () => {
        request.setTimeout(0);
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers });
      });
      res.on('error', reject);
    });
    request.once('finish', () => observation?.dispatch());
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

/**
 * Ключ Ollama: OLLAMA_API_KEY из worker.env или ollamaKey в config.json.
 * Ollama на loopback обычно работает без ключа — отсутствие ключа не является ошибкой.
 */
export async function readOllamaKey({ env = {} } = {}) {
  return env.OLLAMA_API_KEY ? String(env.OLLAMA_API_KEY).trim() : null;
}

/** Готовность провайдера Ollama: каталог читается и хотя бы одна диалоговая модель отвечает. */
export async function providerReadiness({ url, key, timeoutMs = 20000, signal } = {}) {
  const remaining = anyCooldown();
  if (remaining !== null) {
    return { ready: false, reason: `cooldown until ${new Date(Date.now() + remaining).toISOString()}` };
  }
  try {
    const ids = await fetchCatalog({ url, key, timeoutMs, signal });
    if (ids.filter(isChatModel).length)
      return { ready: true, reason: `каталог Ollama доступен, ${ids.length} моделей` };
    return { ready: false, reason: 'в каталоге Ollama нет диалоговых моделей' };
  } catch (e) {
    return { ready: false, reason: e?.message || 'каталог Ollama недоступен' };
  }
}

/** Квота Ollama: нет — локальный бесплатный бэкенд, квоты провайдера не apply. */
export async function providerQuota() {
  return null;
}

/** Лимиты модели Ollama: не известны без доп. запросов — null. */
export async function providerLimits() {
  return null;
}

/** Конфиг для opencode.json: OpenAI-совместимый провайдер Ollama. */
export function opencodeConfig(model, baseUrl) {
  const id = catalogId(model);
  if (!id) return null;
  const base = providerBaseUrl(baseUrl);
  return {
    package: '@opencode/ai/providers/openai-compatible',
    env: ['OLLAMA_API_KEY'],
    name: 'Ollama',
    settings: { baseURL: base },
    models: { [id]: { name: id } },
  };
}

/** Подпровайдеры: у Ollama их нет. */
export function subproviders() {
  return [];
}

/**
 * Создать адаптер Ollama под контракт провайдера (providers.mjs, задача #670).
 * Все вызовы к Ollama сосредоточены здесь. `readKey` — функция, возвращающая ключ
 * исполнителя (читается лениво из окружения; Ollama может работать без ключа).
 */
export function createOllamaAdapter({ url, readKey } = {}) {
  const base = url ? (url.endsWith('/') ? url.slice(0, -1) : url) : defaultBaseUrl;
  return {
    id: provider,
    async subproviders() {
      return [];
    },
    async catalog() {
      const key = await (readKey ? readKey() : null);
      const ids = await fetchCatalog({ url: base, key });
      return ids.map((id) => ({ key: id, model: id, label: id, contextLimit: null }));
    },
    async readiness() {
      const remaining = anyCooldown();
      if (remaining !== null) {
        return { ready: false, reason: `cooldown until ${new Date(Date.now() + remaining).toISOString()}` };
      }
      return providerReadiness({ url: base, key: await (readKey ? readKey() : null) });
    },
    async check(model) {
      const key = await (readKey ? readKey() : null);
      const started = Date.now();
      const result = await controlRequest({ url: base, key, model, timeoutMs: 120000 });
      const latencyMs = Date.now() - started;
      const isNetwork = Boolean(result.network) && result.network.status === null;
      const error = result.ok
        ? null
        : normalizeProviderError({
            status: result.network?.status ?? null,
            message: result.detail,
            retryAfterHeader: result.headers ? result.headers.get('retry-after') : null,
            isNetwork,
          });
      // Cooldown с TTL при ошибках квоты/лимита/ёмкости.
      if (
        error &&
        (error.class === 'quota_exhausted' || error.class === 'rate_limited' || error.class === 'capacity')
      ) {
        setCooldown(model, error.retryAfterMs);
      }
      const event = {
        id: modelKey('ollama', '', model),
        at: started,
        kind: 'probe',
        key: modelKey('ollama', '', model),
        executor: 'worker',
        devId: null,
        attempt: null,
        session: null,
        role: 'chat',
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        durationMs: latencyMs,
        ttftMs: null,
        error: error ? { class: error.class, status: error.status } : null,
        retryAfterMs: error?.retryAfterMs ?? null,
      };
      try {
        emitTelemetry(event);
      } catch {
        // Подписчик не должен ломать вызов провайдера.
      }
      return { ok: result.ok, latencyMs, error };
    },
    opencodeConfig(model) {
      return opencodeConfig(model, base);
    },
    async quota() {
      // Ollama — локальный бесплатный бэкенд, квоты нет.
      return null;
    },
    async limits() {
      return null;
    },
  };
}
