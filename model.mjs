import { meterExchange, observedText } from './quota-monitor.mjs';
import { randomUUID as telemetryUUID } from 'node:crypto';
/**
 * Модель NVIDIA для worker: актуальный каталог провайдера, выбор coding-модели и контрольный запрос.
 * Модуль без зависимостей — worker ставится копированием папки.
 *
 * Источник истины — каталог провайдера (GET /v1/models). Список предпочтений — только подсказка:
 * модель, которой в каталоге нет, никогда не выбирается.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import https from 'node:https';
import { runScoped } from './process.mjs';
import { failureText, networkFailure } from './net.mjs';
import { emitTelemetry } from './providers.mjs';
import { retryAfter } from './retry.mjs';

export const provider = 'nvidia';
export const catalogUrl = 'https://integrate.api.nvidia.com/v1/models';
export const chatUrl = 'https://integrate.api.nvidia.com/v1/chat/completions';
export const providerBaseUrl = 'https://integrate.api.nvidia.com/v1';
/** Прокси поднимает туннель не мгновенно: на подключение и рукопожатие — отдельный запас времени. */

/** Предпочтительные модели агента: порядок — приоритет. Проверяется по каталогу, не по списку. */
export const preferredModels = [
  'minimaxai/minimax-m3.1-flash',
  'moonshotai/kimi-k3.1-pro',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'mistralai/mistral-large-4-1t-a52b',
  'stepfun-ai/step-5-preview',
  'z-ai/glm-5.3-flash',
];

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
  /-vl\b/i,
  /cosmos/i,
  /video/i,
];

/** Явные признаки coding-модели: владелец каталога или имя. */
const codingOwners = new Set(['bigcode', 'poolside']);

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
      retryAfterMs = 60 * 1000; // дефолтный TTL при отсутствии Retry-After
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

const codingName = /(^|[-_/])(code|coder|coding)([-_/]|$)/i;

/** Идентификатор каталога из полного имени модели OpenCode: nvidia/x/y → x/y. */
export function catalogId(model) {
  const value = String(model ?? '').trim();
  if (!value) return '';
  const parts = value.split('/');
  return parts.length > 1 && parts[0] === provider ? parts.slice(1).join('/') : value;
}

/** Полное имя модели для OpenCode: x/y → nvidia/x/y. */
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
  return codingOwners.has(owner) || codingName.test(id);
}

/**
 * Порядок кандидатов из каталога: настроенная модель (если она ещё доступна), затем предпочтения,
 * затем coding-модели, затем остальные диалоговые. Модели без диалога отбрасываются.
 * Идентификаторы каталога берутся как есть: «nvidia/…» в каталоге — это модель NVIDIA, а не префикс.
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
export function resolveModel({ catalog, model, source = 'auto', preferred = preferredModels }) {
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
      reason: `настроенная модель ${current} отсутствует в каталоге NVIDIA`,
    };
  return {
    action: current ? 'replace' : 'select',
    model: ordered[0],
    candidates: ordered,
    reason: current ? `настроенная модель ${current} отсутствует в каталоге NVIDIA` : 'модель ещё не выбрана',
  };
}

/** Каталог провайдера: список идентификаторов. Ошибка с кодом — отдельно от пустого каталога. */
export async function fetchCatalog({ url = catalogUrl, key, timeoutMs = 20000, signal } = {}) {
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(url, { headers, timeoutMs, signal });
  } catch (e) {
    const failure = networkFailure({ operation: 'catalog', url, error: e, durationMs: Date.now() - started });
    throw Object.assign(new Error(`Каталог NVIDIA недоступен: ${failureText(failure)}`), {
      code: 'unavailable',
      network: failure,
    });
  }
  if (response.status !== 200) {
    const text = response.body ?? '';
    const code = response.status === 401 || response.status === 403 ? 'unauthorized' : 'http';
    const failure = networkFailure({
      operation: 'catalog',
      url,
      status: response.status,
      durationMs: Date.now() - started,
    });
    throw Object.assign(new Error(`Каталог NVIDIA: HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`), {
      code,
      network: failure,
    });
  }
  const data = JSON.parse(response.body || '{}');
  const ids = Array.isArray(data?.data) ? data.data.map((item) => item?.id).filter((id) => typeof id === 'string') : [];
  if (!ids.length) throw Object.assign(new Error('Каталог NVIDIA: пустой ответ'), { code: 'empty' });
  return ids;
}

/** Контрольный запрос: модель должна ответить. Молчаливая замена модели без проверки не нужна. */
export async function controlRequest({ url = chatUrl, key, model, timeoutMs = 120000, signal } = {}) {
  if (!key) return { ok: false, detail: 'нет ключа провайдера' };
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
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
    const failure = networkFailure({ operation: 'control', url, error: e, durationMs: Date.now() - started });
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
      url,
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
 * не доходят до NVIDIA. Переменные читаются один раз — до первого запроса в процессе.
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

const proxyPools = new Map();
const maxProxyRequestsPerOrigin = 2;
const connectHeadLimit = 16 * 1024;
const maxTunnelStageMs = 45000;
const retryableProxyErrors = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
]);
const stageLabel = {
  'agent-queue': 'ожидание соединения',
  'proxy-tcp': 'подключение к прокси',
  'proxy-connect': 'ответ CONNECT прокси',
  'proxy-tls': 'TLS через прокси',
  'response-headers': 'заголовки провайдера',
  'response-body': 'тело ответа провайдера',
  'retry-delay': 'задержка перед повтором',
};

class ProviderTransportError extends Error {
  constructor(stage, code, message = code === 'ETIMEDOUT' ? 'таймаут запроса' : 'обрыв или отказ соединения') {
    super(`${stageLabel[stage]}: ${message}`);
    this.code = code;
    this.stage = stage;
  }
}

function transportError(error, stage) {
  if (error instanceof ProviderTransportError) return error;
  const code = error?.code ?? error?.cause?.code;
  // Не переносим тексты прокси, URL, заголовки или значения учётных данных в диагностику.
  return new ProviderTransportError(
    stage,
    typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'ERR_PROVIDER_TRANSPORT',
  );
}

function providerDeadline(timeoutMs, signal) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)
    throw new TypeError('Недопустимый срок запроса провайдера');
  const end = performance.now() + timeoutMs;
  const controller = new AbortController();
  const context = {
    stage: 'agent-queue',
    sawResponse: false,
    signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    remaining: () => end - performance.now(),
    mark(stage = context.stage) {
      if (!context.signal.aborted) {
        context.stage = stage;
        if (context.remaining() <= 0) expire();
      }
      context.signal.throwIfAborted();
    },
  };
  const expire = () => controller.abort(new ProviderTransportError(context.stage, 'ETIMEDOUT'));
  // Срок включает очередь keep-alive и всё тело, даже если сеть присылает байты без пауз.
  const timer = setTimeout(expire, Math.ceil(timeoutMs));
  context.close = () => clearTimeout(timer);
  return context;
}

function waitSocket(socket, event, context, readChunk) {
  return new Promise((resolve, reject) => {
    const signal = context.signal;
    if (signal.aborted) return reject(signal.reason);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off(event, onEvent);
      socket.off('error', onError);
      socket.off('end', onClose);
      socket.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (error, value) => {
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const onError = (error) => finish(transportError(error, context.stage));
    const onClose = () => finish(new ProviderTransportError(context.stage, 'ECONNRESET'));
    const onAbort = () => finish(signal.reason);
    const onEvent = (chunk) => {
      try {
        context.mark();
        if (!readChunk) return finish(null);
        const value = readChunk(chunk);
        if (value !== undefined) finish(null, value);
      } catch (error) {
        finish(error);
      }
    };
    const timer = setTimeout(
      () => finish(new ProviderTransportError(context.stage, 'ETIMEDOUT')),
      Math.max(1, Math.min(maxTunnelStageMs, Math.ceil(context.remaining()))),
    );
    socket.on(event, onEvent);
    socket.once('error', onError);
    socket.once('end', onClose);
    socket.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** TCP, CONNECT и TLS расходуют один срок запроса; маршрут и проверка сертификата прежние. */
async function connectThroughProxy(proxyUrl, host, port, context) {
  context.mark('proxy-tcp');
  const proxy = new URL(proxyUrl);
  const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port || 80) });
  // Сокет ещё не у агента: ошибка между этапами не должна становиться unhandled.
  socket.on('error', () => {});
  let secure;
  try {
    await waitSocket(socket, 'connect', context);
    context.mark('proxy-connect');
    const lines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
    if (proxy.username) {
      const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      lines.push(`Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}`);
    }
    let head = Buffer.alloc(0);
    const proxyHead = waitSocket(socket, 'data', context, (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if ((end < 0 && head.length > connectHeadLimit) || end > connectHeadLimit)
        throw new ProviderTransportError(context.stage, 'ERR_PROXY_HEADERS_LIMIT', 'слишком длинный ответ прокси');
      if (end < 0) return undefined;
      const rest = head.subarray(end + 4);
      if (rest.length) socket.unshift(rest);
      return head.subarray(0, end).toString('latin1');
    });
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    const status = /^HTTP\/1\.[01] (\d{3})(?: |\r|$)/.exec(await proxyHead);
    if (!status || status[1] !== '200')
      throw new ProviderTransportError(
        'proxy-connect',
        'ERR_PROXY_CONNECT',
        status ? `прокси отклонил CONNECT (HTTP ${status[1]})` : 'некорректный CONNECT-ответ прокси',
      );
    context.mark('proxy-tls');
    secure = tls.connect({ socket, servername: host });
    secure.on('error', () => {});
    await waitSocket(secure, 'secureConnect', context);
    context.mark();
    return secure;
  } catch (error) {
    secure?.destroy();
    socket.destroy();
    throw transportError(error, context.stage);
  }
}

function proxyPool(proxyUrl) {
  const cached = proxyPools.get(proxyUrl);
  if (cached) return cached;
  // Своя очередь контролирует слоты. У Agent нет очереди запросов, которая может подставить
  // параметры закрытого сокета при создании следующего; свободные туннели сохраняем.
  const agent = new https.Agent({
    keepAlive: true,
    maxSockets: Infinity,
    maxFreeSockets: maxProxyRequestsPerOrigin,
    keepAliveMsecs: 30000,
  });
  agent.createConnection = (options, callback) => {
    const context = options.ocwProviderDeadline;
    const host = options.host ?? options.hostname;
    const port = Number(options.port ?? 443);
    connectThroughProxy(proxyUrl, host, port, context).then(
      (socket) => {
        if (context.signal.aborted) {
          socket.destroy();
          callback(context.signal.reason);
        } else {
          callback(null, socket);
        }
      },
      (error) => callback(error),
    );
  };
  const pool = { agent, origins: new Map() };
  proxyPools.set(proxyUrl, pool);
  return pool;
}

function reserveProxyRequest(pool, origin, context) {
  context.mark('agent-queue');
  let group = pool.origins.get(origin);
  if (!group) {
    group = { active: 0, queue: [] };
    pool.origins.set(origin, group);
  }
  const lease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = group.queue.shift();
      if (next) next();
      else if (--group.active === 0) pool.origins.delete(origin);
    };
  };
  if (group.active < maxProxyRequestsPerOrigin) {
    group.active++;
    return Promise.resolve(lease());
  }
  const signal = context.signal;
  return new Promise((resolve, reject) => {
    const admit = () => {
      signal.removeEventListener('abort', cancel);
      resolve(lease());
    };
    const cancel = () => {
      const index = group.queue.indexOf(admit);
      if (index >= 0) group.queue.splice(index, 1);
      reject(signal.reason);
    };
    group.queue.push(admit);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

function waitBeforeRetry(context, delayMs) {
  context.mark('retry-delay');
  const signal = context.signal;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Последовательный повтор только для безопасного чтения без полученного ответа. */
export async function providerFetch(url, { method = 'GET', headers = {}, body, timeoutMs = 20000, signal } = {}) {
  const logicalRequestId = telemetryUUID();
  const target = new URL(url);
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
  const context = providerDeadline(timeoutMs, signal);
  try {
    if (!proxyUrl || bypassProxy(target.hostname, process.env.NO_PROXY)) {
      context.mark('response-headers');
      // Редирект — ответ текущего адреса, не разрешение переслать заголовки или повторить POST.
      return await meterExchange(
        'nvidia',
        method,
        body,
        'fetch',
        async (observation) => {
          const response = await fetch(url, { method, headers, body, signal: context.signal, redirect: 'manual' });
          observation?.headers(response);
          context.mark('response-body');
          const text = await observedText(response, observation);
          context.mark();
          return { status: response.status, body: text, headers: response.headers };
        },
        { logicalRequestId, retryIndex: 0 },
      );
    }
    const port = Number(target.port || 443);
    const pool = proxyPool(proxyUrl);
    const origin = `${target.hostname}:${port}`;
    const safeRead = ['GET', 'HEAD'].includes(String(method).toUpperCase()) && body == null;
    for (let attempt = 0; ; attempt++) {
      try {
        const release = await reserveProxyRequest(pool, origin, context);
        try {
          return await meterExchange(
            'nvidia',
            method,
            body,
            'proxy',
            (observation) =>
              proxyRequest({ observation, target, agent: pool.agent, port, method, headers, body, context }),
            { logicalRequestId, retryIndex: attempt },
          );
        } finally {
          release();
        }
      } catch (error) {
        const failure = transportError(error, context.stage);
        if (
          attempt > 0 ||
          !safeRead ||
          context.sawResponse ||
          context.signal.aborted ||
          !retryableProxyErrors.has(failure.code) ||
          context.remaining() <= 1000
        )
          throw failure;
        await waitBeforeRetry(context, 1000);
      }
    }
  } catch (error) {
    throw context.signal.reason ?? transportError(error, context.stage);
  } finally {
    context.close();
  }
}

function proxyRequest({ observation, target, agent, port, method, headers, body, context }) {
  context.mark('agent-queue');
  return new Promise((resolve, reject) => {
    const signal = context.signal;
    let settled = false;
    let res;
    let providerSocket;
    const markResponseBytes = () => {
      context.sawResponse = true;
    };
    const request = https.request({
      host: target.hostname,
      port,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      agent,
      ocwProviderDeadline: context,
    });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      providerSocket?.off('data', markResponseBytes);
      signal.removeEventListener('abort', abort);
      if (error) {
        res?.destroy();
        request.destroy();
        reject(signal.aborted ? signal.reason : transportError(error, context.stage));
      } else {
        resolve(value);
      }
    };
    const abort = () => finish(signal.reason);
    const close = () => finish(new ProviderTransportError(context.stage, 'ECONNRESET'));
    request.once('socket', (socket) => {
      if (settled) return;
      providerSocket = socket;
      socket.once('data', markResponseBytes);
      try {
        context.mark('response-headers');
      } catch (error) {
        finish(error);
      }
    });
    request.once('information', markResponseBytes);
    request.once('response', (incoming) => {
      observation?.headers(incoming);
      res = incoming;
      context.sawResponse = true;
      const chunks = [];
      res.on('error', finish);
      res.once('aborted', close);
      res.once('close', () => {
        if (!res.complete) close();
      });
      try {
        context.mark('response-body');
      } catch (error) {
        finish(error);
        return;
      }
      res.on('data', (chunk) => {
        observation?.chunk(chunk);
        chunks.push(chunk);
      });
      res.once('end', () => {
        try {
          context.mark();
          finish(null, { status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers });
        } catch (error) {
          finish(error);
        }
      });
    });
    // Агент может сообщить ошибку поздно, уже после уничтожения ожидающего запроса.
    request.once('finish', () => observation?.dispatch());
    request.on('error', finish);
    request.once('close', close);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else request.end(body ?? undefined);
  });
}

/** Ключ провайдера: NVIDIA_API_KEY из worker.env или учётные данные OpenCode. */
export async function readProviderKey({ opencode, home, env = {}, timeoutMs = 20000 } = {}) {
  if (env.NVIDIA_API_KEY) return env.NVIDIA_API_KEY;
  if (!opencode) return null;
  try {
    // Приватный сервер opencode — во временном scope, не в cgroup API (dev #751).
    const { stdout } = await runScoped(opencode, ['auth', 'export', '--standalone'], {
      cwd: home,
      timeout: timeoutMs,
      env: {
        ...process.env,
        FREELLMAPI_API_KEY: undefined,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_DATA_HOME: path.join(home, '.local/share'),
      },
    });
    const entries = JSON.parse(stdout);
    const entry = entries.find((item) => item?.integrationID === provider && item?.active !== false);
    const key = entry?.value?.key;
    return typeof key === 'string' && key ? key : null;
  } catch {
    return null;
  }
}

/** Провайдер OpenCode: модель должна быть в списке моделей глобального конфига. */ export function ensureOpencodeModel(
  config,
  model,
) {
  const id = catalogId(model);
  if (!id) return false;
  const file = path.join(config.agentHome, '.config', 'opencode', 'opencode.json');
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    data = {};
  }
  data.providers ??= {};
  const nvidia = (data.providers[provider] ??= {
    package: '@opencode/ai/providers/openai-compatible',
    env: ['NVIDIA_API_KEY'],
    name: 'NVIDIA',
    settings: { baseURL: providerBaseUrl },
  });
  nvidia.models ??= {};
  if (nvidia.models[id]) return false;
  nvidia.models[id] = { name: id };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return true;
}

/** Адаптер NVIDIA под контракт провайдера (providers.mjs). Все вызовы к integrate.api.nvidia.com — здесь. */
export const nvidiaProviderAdapter = {
  id: provider,
  subproviders() {
    return [];
  },
  async catalog() {
    const ids = await fetchCatalog({ url: catalogUrl });
    return ids.map((id) => ({ key: id, model: id, label: id, contextLimit: null }));
  },
  async readiness() {
    const remaining = anyCooldown();
    if (remaining !== null) {
      return { ready: false, reason: `cooldown until ${new Date(Date.now() + remaining).toISOString()}` };
    }
    try {
      const key = await readProviderKey({ opencode: 'opencode', home: '', env: {} });
      if (key) return { ready: true, reason: 'ключ провайдера найден' };
      return { ready: false, reason: 'нет активного ключа NVIDIA в OpenCode' };
    } catch {
      return { ready: false, reason: 'проверка ключа NVIDIA не удалась' };
    }
  },
  async check(model) {
    const started = Date.now();
    let result;
    try {
      result = await controlRequest({ url: chatUrl, model });
    } catch (e) {
      result = { ok: false, detail: String(e?.message ?? e), durationMs: Date.now() - started };
    }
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
    if (error && (error.class === 'quota_exhausted' || error.class === 'rate_limited' || error.class === 'capacity')) {
      setCooldown(model, error.retryAfterMs);
    }
    const event = {
      id: modelKey('nvidia', '', model),
      at: started,
      kind: 'probe',
      physicalCallId: telemetryUUID(),
      key: modelKey('nvidia', '', model),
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
    // Контракт получает id каталога: первый nvidia/ здесь владелец модели, а не префикс OpenCode.
    const id = String(model ?? '').trim();
    if (!id) return null;
    return {
      package: '@opencode/ai/providers/openai-compatible',
      env: ['NVIDIA_API_KEY'],
      name: 'NVIDIA',
      settings: { baseURL: providerBaseUrl },
      models: { [id]: { name: id } },
    };
  },
  async quota() {
    return null;
  },
  async limits(_model) {
    return null;
  },
};
