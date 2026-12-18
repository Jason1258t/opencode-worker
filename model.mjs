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
const tunnelTimeoutMs = 45000;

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
export async function fetchCatalog({ url = catalogUrl, key, timeoutMs = 20000 } = {}) {
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  const started = Date.now();
  let response;
  try {
    response = await providerFetch(url, { headers, timeoutMs });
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
export async function controlRequest({ url = chatUrl, key, model, timeoutMs = 120000 } = {}) {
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
async function connectThroughProxy(proxyUrl, host, port, timeoutMs = tunnelTimeoutMs) {
  const proxy = new URL(proxyUrl);
  const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port || 80) });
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
  const secure = tls.connect({ socket, servername: host });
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
    connectThroughProxy(proxyUrl, host, port).then(
      (socket) => callback(null, socket),
      (error) => callback(error),
    );
  };
  proxyAgents.set(proxyUrl, agent);
  return agent;
}

/**
 * Запрос к провайдеру: напрямую или через CONNECT proxy из worker.env.
 * Собственная реализация нужна потому, что переменные прокси читаются Node при старте процесса,
 * а очередь запускается без них намеренно.
 */
export async function providerFetch(url, { method = 'GET', headers = {}, body, timeoutMs = 20000 } = {}) {
  const target = new URL(url);
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
  if (!proxyUrl || bypassProxy(target.hostname, process.env.NO_PROXY)) {
    const response = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: response.status, body: await response.text(), headers: response.headers };
  }
  const port = Number(target.port || 443);
  // Прокси изредка не поднимает туннель с первого раза: одна попытка повтора без ответа провайдера.
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await proxyRequest({ target, port, method, headers, body, timeoutMs });
    } catch (e) {
      lastError = e;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw lastError;
}

/** Один запрос через туннель прокси. */
function proxyRequest({ target, port, method, headers, body, timeoutMs }) {
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY;
  return new Promise((resolve, reject) => {
    const request = https.request({
      host: target.hostname,
      port,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      agent: proxyAgent(proxyUrl),
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('таймаут запроса провайдера')));
    request.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        request.setTimeout(0);
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers });
      });
      res.on('error', reject);
    });
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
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
