import { meterExchange, observedText } from './quota-monitor.mjs';
import { randomUUID as telemetryUUID } from 'node:crypto';
/**
 * Модель FreeLLMAPI для worker: каталог провайдера, шлюзы как подпровайдеры,
 * контрольный запрос и ключ исполнителя.
 * Модуль без зависимостей — worker ставится копированием папки.
 *
 * Источник истины — каталог провайдера (GET /v1/models) и шлюзы (GET /v1/gateways).
 * URL берётся из конфига worker (loopback http://127.0.0.1:3001 по умолчанию)
 * и передаётся в функции параметром.
 * Живой приёмки нет: адаптер пишется как readiness-модуль (флаг freellmapiEnabled = false).
 */
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import https from 'node:https';
import { failureText, networkFailure } from './net.mjs';
import { emitTelemetry, modelKey } from './providers.mjs';
import { retryAfter } from './retry.mjs';

export const provider = 'freellmapi';
export const catalogBaseUrl = 'http://127.0.0.1:3001/v1/models';
export const chatBaseUrl = 'http://127.0.0.1:3001/v1/chat/completions';
export const providerBaseUrl = 'http://127.0.0.1:3001/v1';
/** Прокси поднимает туннель не мгновенно: на подключение и рукопожатие — отдельный запас времени. */
const tunnelTimeoutMs = 45000;

/** Пауза между проверками FreeLLMAPI, пока сервис не поднят. Вызывается из диспетчера. */
export const freellmapiCooldownMs = 60000;

/** Предпочтительные модели агента: порядок — приоритет. Проверяется по каталогу, не по списку. */
export const preferredModels = ['nvidia/nemotron-3.5-super-vl-120b-a12b'];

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
const codingName = /(^|[-_/])(code|coder|coding)([-_/]|$)/i;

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

/** Идентификатор каталога из полного имени модели OpenCode: freellmapi/x/y → x/y. */
export function catalogId(model) {
  const value = String(model ?? '').trim();
  if (!value) return '';
  const parts = value.split('/');
  return parts.length > 1 && parts[0] === provider ? parts.slice(1).join('/') : value;
}

/** Полное имя модели для OpenCode: x/y → freellmapi/x/y. */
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
      reason: `настроенная модель ${current} отсутствует в каталоге FreeLLMAPI`,
    };
  return {
    action: current ? 'replace' : 'select',
    model: ordered[0],
    candidates: ordered,
    reason: current ? `настроенная модель ${current} отсутствует в каталоге FreeLLMAPI` : 'модель ещё не выбрана',
  };
}

// Не публикуем ключ, даже если прокси или провайдер отразил его в теле ответа.
function safeResponseText(body, key) {
  const text = body ?? '';
  return key ? text.replaceAll(key, '[REDACTED]') : text;
}

/** Каталог провайдера: список идентификаторов. Ошибка с кодом — отдельно от пустого каталога. */
export async function fetchCatalog({ url, key, timeoutMs = 20000, signal } = {}) {
  if (!url) {
    const failure = networkFailure({ operation: 'catalog', url: '', endpoint: '' });
    throw Object.assign(new Error('FreeLLMAPI: не задан URL каталога'), { code: 'unavailable', network: failure });
  }
  const base = url.endsWith('/') ? url.slice(0, -1) : url;
  const catalogUrl = `${base}/v1/models?available=true&execution_status=ready`;
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(catalogUrl, { headers, timeoutMs, signal });
  } catch (e) {
    const failure = networkFailure({
      operation: 'catalog',
      url: catalogUrl,
      error: e,
      durationMs: Date.now() - started,
    });
    throw Object.assign(new Error(`Каталог FreeLLMAPI недоступен: ${failureText(failure)}`), {
      code: 'unavailable',
      network: failure,
    });
  }
  if (response.status !== 200) {
    const text = safeResponseText(response.body, key);
    let code;
    if (response.status === 401 || response.status === 403) code = 'unauthorized';
    else if (response.status === 404) code = 'notFound';
    else if (response.status === 429 || response.status >= 500) code = 'retryable';
    else code = 'http';
    const failure = networkFailure({
      operation: 'catalog',
      url: catalogUrl,
      status: response.status,
      durationMs: Date.now() - started,
    });
    throw Object.assign(
      new Error(`Каталог FreeLLMAPI: HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`),
      {
        code,
        network: failure,
      },
    );
  }
  const data = JSON.parse(safeResponseText(response.body, key) || '{}');
  const ids = Array.isArray(data?.data) ? data.data.map((item) => item?.id).filter((id) => typeof id === 'string') : [];
  if (!ids.length) throw Object.assign(new Error('Каталог FreeLLMAPI: пустой ответ'), { code: 'empty' });
  return ids;
}

/** Контрольный запрос: модель должна ответить. */
export async function controlRequest({ url, key, model, timeoutMs = 120000, signal } = {}) {
  if (!key) return { ok: false, detail: 'нет ключа провайдера' };
  const base = url.endsWith('/') ? url.slice(0, -1) : url;
  const chatUrl = `${base}/v1/chat/completions`;
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(chatUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: catalogId(model),
        messages: [{ role: 'user', content: 'Ответь одним словом: OK' }],
        // Рассуждающие модели сначала пишут reasoning: короткий лимит обрывает ответ до content.
        max_tokens: 256,
        temperature: 0,
      }),
      timeoutMs,
      signal,
    });
  } catch (e) {
    const failure = networkFailure({ operation: 'control', url: chatUrl, error: e, durationMs: Date.now() - started });
    return {
      ok: false,
      detail: `ответ не получен: ${failureText(failure)}`,
      network: failure,
      durationMs: Date.now() - started,
    };
  }
  if (response.status !== 200) {
    const text = safeResponseText(response.body, key);
    let code;
    if (response.status === 401 || response.status === 403) code = 'unauthorized';
    else if (response.status === 404) code = 'notFound';
    else if (response.status === 429 || response.status >= 500) code = 'retryable';
    else code = 'http';
    const failure = networkFailure({
      operation: 'control',
      url: chatUrl,
      status: response.status,
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      detail: `HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`,
      network: failure,
      code,
      headers: response.headers,
      durationMs: Date.now() - started,
    };
  }
  const data = JSON.parse(safeResponseText(response.body, key) || '{}');
  const message = data?.choices?.[0]?.message;
  const answer = typeof message?.content === 'string' ? message.content.trim() : '';
  if (answer) return { ok: true, detail: answer.slice(0, 80), durationMs: Date.now() - started };
  const reasoning = typeof message?.reasoning_content === 'string' ? message.reasoning_content.trim() : '';
  if (reasoning)
    return { ok: true, detail: `ответ рассуждения: ${reasoning.slice(0, 60)}`, durationMs: Date.now() - started };
  return { ok: false, detail: 'пустой ответ', durationMs: Date.now() - started };
}

/**
 * Шлюзы FreeLLMAPI: подпровайдеры за роутером.
 * GET /v1/gateways — список шлюзов с их моделями, доступностью и квотами.
 * Если эндпоинт недоступен или не отдаёт шлюзы — пустой массив (не выдумываем маршруты).
 * Каждый шлюз: { id, name, status, models[], quotaPoolId, limits: { rpm, tpm, contextLimit } }
 */
export async function fetchGateways({ url, key, timeoutMs = 20000, signal } = {}) {
  if (!url) return [];
  const base = url.endsWith('/') ? url.slice(0, -1) : url;
  const gatewaysUrl = `${base}/v1/gateways`;
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(gatewaysUrl, { headers, timeoutMs, signal });
  } catch {
    // Шлюзовый эндпоинт может отсутствовать у ранних версий FreeLLMAPI — не считаем это фатальным.
    return [];
  }
  if (response.status !== 200) {
    const text = safeResponseText(response.body, key);
    // 401/403 — ключ не позволяет читать шлюзы; 404 — эндпоинт не существует; не фатально.
    if (response.status === 401 || response.status === 403 || response.status === 404) return [];
    const failure = networkFailure({
      operation: 'gateways',
      url: gatewaysUrl,
      status: response.status,
      durationMs: Date.now() - started,
    });
    throw Object.assign(
      new Error(`Шлюзы FreeLLMAPI: HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`),
      { code: 'http', network: failure },
    );
  }
  const data = JSON.parse(safeResponseText(response.body, key) || '{}');
  const items = Array.isArray(data?.data) ? data.data : [];
  return items.map((item) => ({
    id: String(item?.id ?? '').trim(),
    label: String(item?.name ?? item?.id ?? '').trim() || String(item?.id ?? '').trim(),
    status: String(item?.status ?? '').trim() || 'unknown',
    available: item?.available !== false,
    reason: item?.reason ?? null,
    models: Array.isArray(item?.models) ? item.models.filter((m) => typeof m === 'string') : [],
    quotaPoolId: item?.quotaPoolId ?? null,
    limits: item?.limits && typeof item.limits === 'object' ? item.limits : null,
  }));
}

/**
 * Безопасная проекция метаданных провайдеров (шлюзов), которую публикует диспетчер
 * отдельным credential. GET без ключа авторизации. При любой ошибке — пустой массив.
 * Каждый провайдер: { id, label, status, available, models[], quotaPoolId, limits: { rpm, tpm, contextLimit } }.
 */
export async function fetchProviders({ url, timeoutMs = 20000, signal } = {}) {
  if (!url) return [];
  let response;
  try {
    response = await providerFetch(url, { timeoutMs, signal });
  } catch {
    return [];
  }
  if (response.status !== 200) return [];
  let data;
  try {
    data = JSON.parse(response.body || '{}');
  } catch {
    return [];
  }
  const items = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  return items.map((item) => ({
    id: String(item?.id ?? '').trim(),
    label: String(item?.label ?? item?.name ?? item?.id ?? '').trim() || String(item?.id ?? '').trim(),
    status: String(item?.status ?? '').trim() || 'unknown',
    available: item?.available !== false,
    models: Array.isArray(item?.models) ? item.models.filter((m) => typeof m === 'string') : [],
    quotaPoolId: item?.quotaPoolId ?? null,
    limits: item?.limits && typeof item.limits === 'object' ? item.limits : null,
  }));
}

/**
 * Каталог с информацией о шлюзах: каждая модель получает subprovider (id шлюза,
 * через который она идёт). Если шлюз модели неизвестен — subprovider пуст (не выдумываем маршрут).
 * `providers` — массив из безопасной проекции; если передан, используется вместо вызова /v1/gateways.
 * Возвращает { models: [{ key, model, label, contextLimit, subprovider, gatewayId }],
 *   gateways: [{ id, label, available, reason, models, quotaPoolId, limits }] }.
 */
export async function gatewayCatalog({ url, key, timeoutMs = 20000, signal, providers } = {}) {
  if (!url) {
    const failure = networkFailure({ operation: 'catalog', url: '', endpoint: '' });
    throw Object.assign(new Error('FreeLLMAPI: не задан URL каталога'), { code: 'unavailable', network: failure });
  }
  const base = url.endsWith('/') ? url.slice(0, -1) : url;
  const catalogUrl = `${base}/v1/models?available=true&execution_status=ready`;
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(catalogUrl, { headers, timeoutMs, signal });
  } catch (e) {
    const failure = networkFailure({
      operation: 'catalog',
      url: catalogUrl,
      error: e,
      durationMs: Date.now() - started,
    });
    throw Object.assign(new Error(`Каталог FreeLLMAPI недоступен: ${failureText(failure)}`), {
      code: 'unavailable',
      network: failure,
    });
  }
  if (response.status !== 200) {
    const text = safeResponseText(response.body, key);
    let code;
    if (response.status === 401 || response.status === 403) code = 'unauthorized';
    else if (response.status === 404) code = 'notFound';
    else if (response.status === 429 || response.status >= 500) code = 'retryable';
    else code = 'http';
    const failure = networkFailure({
      operation: 'catalog',
      url: catalogUrl,
      status: response.status,
      durationMs: Date.now() - started,
    });
    throw Object.assign(
      new Error(`Каталог FreeLLMAPI: HTTP ${response.status}${text ? ` — ${text.slice(0, 200)}` : ''}`),
      { code, network: failure },
    );
  }
  const data = JSON.parse(safeResponseText(response.body, key) || '{}');
  const items = Array.isArray(data?.data) ? data.data : [];

  // Шлюзы: из безопасной проекции, если передана; иначе отдельный эндпоинт /v1/gateways.
  // 404 на /v1/gateways — эндпоинт не существует, не ошибка, шлюзов нет.
  let gateways = providers ?? [];
  if (!providers) {
    try {
      gateways = await fetchGateways({ url, key, timeoutMs, signal });
    } catch {
      gateways = [];
    }
  }
  const gatewayById = new Map(gateways.map((g) => [g.id, g]));
  const gatewayByModel = new Map();
  for (const g of gateways) {
    for (const m of g.models) gatewayByModel.set(m, g.id);
  }

  const models = items
    .map((item) => {
      const modelId = String(item?.id ?? '').trim();
      if (!modelId) return null;
      // Шлюз модели: из поля gateway объекта модели, иначе по совпадению в списке шлюзов.
      const gatewayFromItem = item?.gateway ?? item?.subprovider ?? item?.provider ?? null;
      const gatewayId = gatewayFromItem || gatewayByModel.get(modelId) || '';
      const gateway = gatewayId ? (gatewayById.get(gatewayId) ?? null) : null;
      // Не выдумываем маршрут: если шлюз модели неизвестен — subprovider пуст.
      return {
        key: gatewayId ? `${provider}::${gatewayId}::${modelId}` : `${provider}::${modelId}`,
        model: modelId,
        label: String(item?.name ?? modelId).trim() || modelId,
        contextLimit: item?.context_limit ?? item?.contextLimit ?? null,
        subprovider: gatewayId,
        gatewayId,
        gateway: gateway
          ? {
              id: gateway.id,
              label: gateway.label,
              available: gateway.available,
              reason: gateway.reason,
              quotaPoolId: gateway.quotaPoolId,
              limits: gateway.limits,
            }
          : null,
      };
    })
    .filter(Boolean);

  return { models, gateways };
}

/** Готовность провайдера FreeLLMAPI: ключ есть и хотя бы один шлюз доступен (или каталог читается без шлюзов). */
export async function providerReadiness({ url, key, timeoutMs = 20000, signal } = {}) {
  if (!key) return { ready: false, reason: 'нет ключа FreeLLMAPI (FREELLMAPI_API_KEY)' };
  try {
    const ids = await fetchCatalog({ url, key, timeoutMs, signal });
    if (ids.length) return { ready: true, reason: `каталог доступен, ${ids.length} моделей` };
    return { ready: false, reason: 'каталог пуст' };
  } catch (e) {
    return { ready: false, reason: e?.message || 'каталог недоступен' };
  }
}

/** Квота FreeLLMAPI: общий лимит по шлюзам (quotaPoolId) или null, если API не позволяет читать. */
export async function providerQuota({ url, key, timeoutMs = 20000, signal } = {}) {
  if (!key) return null;
  // Eдиный ключ с доступом к GET /v1/usage воркеру выдавать нельзя (README «Второй слот FreeLLMAPI»).
  // Читаем квоту через шлюзы, если эндпоинт доступен.
  try {
    const gateways = await fetchGateways({ url, key, timeoutMs, signal });
    const pools = new Map();
    for (const g of gateways) {
      if (g.quotaPoolId) {
        if (!pools.has(g.quotaPoolId))
          pools.set(g.quotaPoolId, { limit: null, used: null, remaining: null, resetAt: null, gateways: [] });
        pools.get(g.quotaPoolId).gateways.push(g.id);
      }
    }
    // Нет разрешённого API для чтения квот — возвращаем null, а не фиктивные значения.
    return null;
  } catch {
    return null;
  }
}

/** Лимиты модели: по шлюзу модели, если известен; иначе null. */
export async function providerLimits({ url, key, model, timeoutMs = 20000, signal } = {}) {
  if (!key || !model) return null;
  try {
    const { gateways } = await gatewayCatalog({ url, key, timeoutMs, signal });
    const modelId = catalogId(model);
    for (const g of gateways) {
      if (g.models.includes(modelId)) return g.limits ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

/** Конфиг для opencode.json: OpenAI-совместимый провайдер FreeLLMAPI. */
export function opencodeConfig(model) {
  const id = catalogId(model);
  if (!id) return null;
  return {
    package: '@opencode/ai/providers/openai-compatible',
    env: ['FREELLMAPI_API_KEY'],
    name: 'FreeLLMAPI',
    settings: { baseURL: providerBaseUrl },
    models: { [id]: { name: id } },
  };
}

/** Dedicated pilot config for OpenCode. No credentials in the config, only a slot-local env name. */
export function pilotOpenCodeConfig({ model, url }) {
  const id = catalogId(model);
  return {
    enabled_providers: [provider],
    permission: {
      '*': 'deny',
      external_directory: 'deny',
      read: 'allow',
      edit: 'allow',
      glob: 'allow',
      grep: 'allow',
    },
    mcp: {},
    model,
    small_model: model,
    provider: {
      [provider]: {
        npm: '@ai-sdk/openai-compatible',
        name: 'FreeLLMAPI',
        env: ['FREELLMAPI_API_KEY'],
        options: { baseURL: `${url.replace(/\/+$/, '')}/v1` },
        models: { [id]: { name: id, limit: { context: 65536, output: 1536 } } },
      },
    },
  };
}

/** A separate HOME and allowlisted environment: no operator SSH, GitHub, npm or tracker credentials. */
export function pilotOpenCodeEnvironment({ home, config, key }) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    PATH: '/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin',
    CI: '1',
    GIT_TERMINAL_PROMPT: '0',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    FREELLMAPI_API_KEY: key,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(pilotOpenCodeConfig({ model: config.model, url: config.freellmapiUrl })),
  };
}

/** Подпровайдеры (шлюзы): [{ id, label }]. Пусто, если шлюзы неизвестны. */
export function subproviders(gateways = []) {
  return gateways.map((g) => ({ id: g.id, label: g.label || g.id }));
}

/** Прокси из worker.env для собственных запросов worker: без него каталог и контрольный запрос
 * не доходят до FreeLLMAPI. Переменные читаются один раз — до первого запроса в процессе. */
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

/** Запрос к FreeLLMAPI: напрямую или через CONNECT proxy из worker.env.
 * Собственная реализация нужна потому, что переменные прокси читаются Node при старте процесса,
 * а очередь запускается без них намеренно. Поддерживает loopback (http://127.0.0.1:3001). */
export async function providerFetch(url, { method = 'GET', headers = {}, body, timeoutMs = 20000, signal } = {}) {
  const logicalRequestId = telemetryUUID();
  const target = new URL(url);
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
  if (!proxyUrl || bypassProxy(target.hostname, process.env.NO_PROXY)) {
    return await meterExchange(
      'freellmapi',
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
        'freellmapi',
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
        resolve({
          status: res.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
          headers: new Headers(res.headers),
        });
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
 * Создать адаптер FreeLLMAPI под контракт провайдера (providers.mjs, задача #670).
 * Шлюз — подпровайдер. Все вызовы к FreeLLMAPI сосредоточены здесь.
 * `readKey` — функция, возвращающая ключ исполнителя (читается лениво из окружения).
 */
export function createFreellmapiAdapter({ url, readKey, providersUrl } = {}) {
  const base = url ? (url.endsWith('/') ? url.slice(0, -1) : url) : '';
  return {
    id: provider,
    async subproviders() {
      if (providersUrl) {
        const providers = await fetchProviders({ url: providersUrl });
        return subproviders(providers);
      }
      const key = await (readKey ? readKey() : null);
      try {
        const gateways = await fetchGateways({ url: base, key });
        return subproviders(gateways);
      } catch {
        return [];
      }
    },
    async catalog() {
      const key = await (readKey ? readKey() : null);
      const providers = providersUrl ? await fetchProviders({ url: providersUrl }) : undefined;
      const { models } = await gatewayCatalog({ url: base, key, providers });
      return models;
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
      if (!key)
        return { ok: false, latencyMs: 0, error: { class: 'http', status: null, message: 'нет ключа FreeLLMAPI' } };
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
        id: modelKey('freellmapi', '', model),
        at: started,
        kind: 'probe',
        physicalCallId: telemetryUUID(),
        key: modelKey('freellmapi', '', model),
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
      return opencodeConfig(model);
    },
    async quota() {
      // Единый ключ с доступом к GET /v1/usage воркеру выдавать нельзя — квота не читается.
      return null;
    },
    async limits(model) {
      const key = await (readKey ? readKey() : null);
      const { gateways } = await gatewayCatalog({ url: base, key });
      const modelId = catalogId(model);
      for (const g of gateways) {
        if (g.models.includes(modelId)) return g.limits ?? null;
      }
      return null;
    },
  };
}
