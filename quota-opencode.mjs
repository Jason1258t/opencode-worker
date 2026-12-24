import http from 'node:http';
import https from 'node:https';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { ENGINEERING_REQUEST_TIMEOUT_MS } from './src/common/index.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { quotaJournal } from './quota-journal.mjs';
import { boundedCallBudget } from './bounded-call-budget.mjs';
import { boundedBridgeURL } from './bounded-model-profile.mjs';
import { monitorCall, eventModel } from './quota-monitor.mjs';

// Отдельный loopback только на время сессии. Адрес назначения берём из настроек
// слота, не из запроса. Собственных ключей у обработчика нет.
export async function openQuotaSession({ provider, dir, config }, env) {
  if (
    config.boundedModelBridge !== undefined &&
    (!['nvidia', 'freellmapi', 'sybil'].includes(provider) || config.boundedExecutorProvider !== provider)
  )
    throw Error('Несовместимый ограниченный model bridge');
  const base =
    config.boundedModelBridge !== undefined
      ? boundedBridgeURL(config.boundedModelBridge)
      : provider === 'nvidia'
        ? 'https://integrate.api.nvidia.com'
        : provider === 'freellmapi'
          ? config.freellmapiUrl
          : provider === 'ollama'
            ? config.ollamaUrl
            : null;
  if (!base) throw Error('Неизвестный маршрут учёта');
  const target = new URL(base.replace(/\/+$/, '') + '/v1/chat/completions');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
  if (
    target.username ||
    target.password ||
    target.search ||
    target.hash ||
    !(target.protocol === 'https:' || (local && target.protocol === 'http:'))
  )
    throw Error('Недопустимый маршрут учёта');
  const settings = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}');
  // Не меняем адрес назначения при несовпадении настроек воркера и OpenCode.
  const source = settings.provider?.[provider]?.options?.baseURL ?? settings.providers?.[provider]?.settings?.baseURL;
  let configured = source;
  if (!configured) {
    const globalConfig = JSON.parse(readFileSync(join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.json'), 'utf8'));
    configured =
      globalConfig.providers?.[provider]?.settings?.baseURL ?? globalConfig.provider?.[provider]?.options?.baseURL;
  }
  if (
    typeof configured !== 'string' ||
    new URL(configured.replace(/\/+$/, '') + '/chat/completions').href !== target.href
  )
    throw Error('Адрес провайдера OpenCode не совпал с настройками слота');
  if (config.boundedModelBridge !== undefined) {
    // Второй OpenCode server той же попытки не получает новый бюджет даже после crash.
    let marker, parent;
    try {
      marker = openSync(join(dir, 'bounded-model-session.json'), 'wx', 0o600);
      writeFileSync(marker, JSON.stringify({ schema: 1, provider, model: config.model }));
      fsyncSync(marker);
      parent = openSync(dir, 'r');
      fsyncSync(parent);
    } catch {
      throw Error('Одноразовая bounded попытка уже использована или намерение не сохранено');
    } finally {
      if (marker !== undefined) closeSync(marker);
      if (parent !== undefined) closeSync(parent);
    }
  }
  const sessionDir = mkdtempSync(join(dir, 'quota-'));
  const path = join(sessionDir, 'calls.db');
  const db = new DatabaseSync(path);
  const journal = quotaJournal(db);
  const budget =
    config.boundedModelBridge === undefined ? null : boundedCallBudget(db, config.model.slice(provider.length + 1));
  const prefix = '/' + randomBytes(24).toString('hex') + '/v1';
  const { server, close } = createQuotaRelay({ target, provider, prefix, env, journal, budget });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (e) {
    await close();
    db.close();
    throw e;
  }
  const url = 'http://127.0.0.1:' + server.address().port + prefix;
  settings.provider ??= {};
  const entry = (settings.provider[provider] ??= {});
  entry.options = { ...entry.options, baseURL: url };
  const child = { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(settings) };
  for (const key of ['NO_PROXY', 'no_proxy'])
    child[key] = [env[key] || env.NO_PROXY || env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
  return {
    env: child,
    path,
    async close() {
      await close();
      db.close();
    },
  };
}

// Protected engineering only. Each new physical inference reserves its own
// call/tokens/provider quota; a lost upstream result never refunds a charge.
// The local harness receives at most one response, and once ANY bytes are
// observed/forwarded we do not retry an interrupted partial generation.
export const protectedInferenceRetry = Object.freeze({
  maxAttempts: 4,
  noHeadersMs: ENGINEERING_REQUEST_TIMEOUT_MS,
  firstByteMs: ENGINEERING_REQUEST_TIMEOUT_MS,
  backoffsMs: Object.freeze([5000, 15000, 30000]),
  minRemainingMs: 5000,
});
const transportCodes = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
function retryableTransport(error) {
  return [error?.name, error?.code, error?.cause?.name, error?.cause?.code].some(
    (c) => c === 'TimeoutError' || transportCodes.has(c),
  );
}
function providerRetryAfter(value, now = Date.now()) {
  if (typeof value !== 'string' || value.trim() === '') return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, Number.MAX_SAFE_INTEGER - now) : 0;
}
function validatedRetry(policy) {
  if (
    !policy ||
    !Number.isSafeInteger(policy.maxAttempts) ||
    policy.maxAttempts < 1 ||
    policy.maxAttempts > 4 ||
    !Array.isArray(policy.backoffsMs) ||
    policy.backoffsMs.length !== policy.maxAttempts - 1 ||
    ![policy.noHeadersMs, policy.firstByteMs, policy.minRemainingMs, ...policy.backoffsMs].every(
      (x) => Number.isSafeInteger(x) && x > 0 && x <= 120000,
    )
  )
    throw Error('Неверная политика сетевого повтора');
  return policy;
}

// A terminal SSE frame is actionable: the harness may cancel its reader as
// soon as it sees finish_reason or [DONE]. Do not publish that frame before
// authoritative upstream EOF. Stream the nonterminal prefix normally; retain
// the bounded terminal tail in memory only, and finish the HTTP response with
// that tail as one write. Only actual downstream finish is delivery success.
function finishDownstream(res, tail) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off('finish', finished);
      res.off('close', closed);
      res.off('error', failed);
    };
    const finished = () => {
      cleanup();
      if (res.writableFinished) resolve();
      else reject(Error('Downstream finish not confirmed'));
    };
    const failed = (e) => {
      cleanup();
      reject(e);
    };
    const closed = () => {
      if (res.writableFinished) finished();
      else failed(Object.assign(Error('Downstream closed before finish'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
    };
    res.once('finish', finished);
    res.once('close', closed);
    res.once('error', failed);
    if (res.destroyed || res.writableEnded) {
      failed(Object.assign(Error('Downstream already closed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
      return;
    }
    try {
      res.end(tail);
    } catch (e) {
      failed(e);
    }
  });
}
async function deliverProtectedTerminal({ response, source, call, res, budget, abort }) {
  const sse = /^text\/event-stream(?:;|$)/i.test(response.headers['content-type'] || '');
  let responseBytes = 0,
    terminalTail = !sse;
  const tail = []; // bounded by existing whole-response cap
  for await (const chunk of source) {
    call.chunk(chunk);
    responseBytes += chunk.length;
    if (responseBytes > budget.responseBytes)
      throw Object.assign(Error('Bounded response limit'), { name: 'AbortError', code: 'BOUNDED_RESPONSE_LIMIT' });
    terminalTail ||= call.terminalFrameSeen();
    if (terminalTail) tail.push(Buffer.from(chunk));
    else if (!res.write(chunk)) await once(res, 'drain', { signal: abort.signal });
  }
  if (!response.complete || !response.readableEnded)
    throw Object.assign(Error('Provider response incomplete'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  call.finish({ status: response.statusCode, headers: response.headers });
  // Upstream EOF alone is not delivery. A malformed/truncated/error frame
  // cannot become an actionable terminal even if a prefix was forwarded.
  if (!call.terminalEvidence() || !terminalTail || abort.signal.aborted)
    throw Object.assign(Error('Protected terminal not confirmed'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  await finishDownstream(res, Buffer.concat(tail));
}

async function relayProtectedInference({
  client,
  agent,
  target,
  provider,
  headers,
  input,
  journal,
  budget,
  gate,
  abort,
  res,
  cutoff,
  policy,
}) {
  const logicalRequestId = randomUUID();
  const delayFor = (index, response) =>
    Math.max(policy.backoffsMs[index] ?? 0, providerRetryAfter(response?.headers?.['retry-after']));
  for (let retryIndex = 0; retryIndex < policy.maxAttempts; retryIndex++) {
    if (abort.signal.aborted || Date.now() >= cutoff) budget.refuse('deadline', 504);
    // Exact route/live admission checked each time; armVerifiedDispatch is CAS
    // and cannot restart the overall deadline. Every physical retry reserves
    // another full quota allocation even if the previous charge is unknown.
    const nextCutoff = gate.allow(input);
    if (!Number.isSafeInteger(nextCutoff)) budget.refuse('scope', 403);
    cutoff = Math.min(cutoff, nextCutoff);
    const body = budget.admit(input, cutoff);
    gate.beforeDispatch?.();
    const model = eventModel(body.toString('utf8'));
    const call = monitorCall(provider, model, 'opencode', 'live', journal, { logicalRequestId, retryIndex });
    if (!call) throw Error('Нет журнала ограниченного вызова');
    const physicalAbort = new AbortController();
    const signal = AbortSignal.any([abort.signal, physicalAbort.signal]);
    const firstResponseDeadline = Math.min(cutoff, Date.now() + Math.max(policy.noHeadersMs, policy.firstByteMs));
    let timer,
      timeoutReason,
      upstream,
      response,
      firstByteSeen = false,
      forwarded = false,
      transientStatus = false;
    const arm = (ms, label) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          timeoutReason = new DOMException(label, 'TimeoutError');
          physicalAbort.abort(timeoutReason);
        },
        Math.max(1, Math.min(ms, firstResponseDeadline - Date.now())),
      );
    };
    try {
      arm(policy.noHeadersMs, 'Provider response headers timeout');
      upstream = client.request(target, {
        method: 'POST',
        agent,
        headers: { ...headers, 'content-length': String(body.length) },
        signal,
      });
      upstream.once('finish', () => call.dispatch());
      upstream.on('error', () => {}); // once(response) observes pre-header errors; stream iterator observes later errors.
      const received = once(upstream, 'response').then(([r]) => r);
      upstream.end(body);
      response = await received;
      clearTimeout(timer);
      call.headers(response);
      gate.response?.(response);
      // A known temporary gateway rejection may also be retried before any
      // bytes reach the harness. Account-wide 429 is never locally bypassed.
      const canStatusRetry =
        [502, 503, 504].includes(response.statusCode) &&
        retryIndex + 1 < policy.maxAttempts &&
        cutoff - Date.now() > delayFor(retryIndex, response) + policy.minRemainingMs;
      if (canStatusRetry) {
        transientStatus = true;
        throw Object.assign(Error('Temporary provider gateway status'), { code: 'PROVIDER_TEMPORARY_STATUS' });
      }
      const accepted = response.statusCode >= 200 && response.statusCode < 300;
      let first = null,
        iterator;
      if (accepted) {
        // Do not forward even headers until the first body byte exists.
        // This is the safe boundary for a retry of the interrupted inference.
        arm(policy.firstByteMs, 'Provider response first-byte timeout');
        iterator = response[Symbol.asyncIterator]();
        const value = await iterator.next();
        clearTimeout(timer);
        if (!value.done && value.value?.length) {
          first = value.value;
          firstByteSeen = true;
        } else
          throw Object.assign(Error('Provider returned empty successful response'), {
            code: 'ERR_STREAM_PREMATURE_CLOSE',
          });
      }
      const visible = {};
      for (const k of [
        'content-type',
        'content-encoding',
        'cache-control',
        'retry-after',
        'x-request-id',
        'x-routed-via',
      ])
        if (response.headers[k]) visible[k] = response.headers[k];
      gate.beginDelivery(logicalRequestId, retryIndex);
      forwarded = true;
      res.writeHead(response.statusCode, visible);
      let responseBytes = 0;
      const tap = new Transform({
        transform(chunk, _, cb) {
          firstByteSeen = true;
          call.chunk(chunk);
          responseBytes += chunk.length;
          if (responseBytes > budget.responseBytes) {
            cb(Object.assign(Error('Bounded response limit'), { name: 'AbortError', code: 'BOUNDED_RESPONSE_LIMIT' }));
            return;
          }
          cb(null, chunk);
        },
        flush(cb) {
          call.finish({ status: response.statusCode, headers: response.headers });
          cb();
        },
      });
      const source = accepted
        ? (async function* () {
            if (first) yield first;
            if (iterator) yield* { [Symbol.asyncIterator]: () => iterator };
          })()
        : response;
      if (accepted) await deliverProtectedTerminal({ response, source, call, res, budget, abort });
      else await pipeline(source, tap, res);
      call.delivery('complete');
      gate.completeDelivery(logicalRequestId, retryIndex);
      return;
    } catch (error) {
      clearTimeout(timer);
      const reason = timeoutReason ?? error;
      call.delivery('failed');
      call.failure(reason);
      response?.destroy();
      upstream?.destroy();
      if (forwarded) gate.holdDelivery(logicalRequestId, retryIndex);
      const delay = delayFor(retryIndex, response);
      if (
        forwarded ||
        firstByteSeen ||
        abort.signal.aborted ||
        retryIndex + 1 >= policy.maxAttempts ||
        !(transientStatus || retryableTransport(reason)) ||
        cutoff - Date.now() <= delay + policy.minRemainingMs
      )
        throw reason;
      await wait(delay, undefined, { signal: abort.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}

// Один транспорт для локального наблюдения и доверенного выхода через model.sock.
export function createQuotaRelay({ target, provider, prefix, env, journal, budget, gate }) {
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
  const client = target.protocol === 'https:' ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: 32, ...(!local && { proxyEnv: env }) });
  const active = new Set();
  let protectedBusy = false;
  const server = http.createServer((req, res) => {
    if (
      req.method !== 'POST' ||
      req.url !== prefix + '/chat/completions' ||
      req.headers.origin !== undefined ||
      (gate
        ? !gate.authenticated(req)
        : req.headers.host !== server.address()?.address + ':' + server.address()?.port) ||
      !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')
    ) {
      res.writeHead(403).end();
      return;
    }
    const abort = new AbortController();
    let deadline;
    const initialCutoff = budget && (budget.deadline || gate?.preflightDeadline?.());
    const setDeadline = (cutoff) => {
      if (deadline) clearTimeout(deadline);
      deadline = setTimeout(
        () => {
          abort.abort(new DOMException('Bounded deadline', 'TimeoutError'));
          req.destroy();
          res.destroy();
        },
        Math.max(1, cutoff - Date.now()),
      );
    };
    if (budget) setDeadline(Number.isSafeInteger(initialCutoff) ? initialCutoff : Date.now());
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    async function exchange() {
      const headers = { 'content-type': req.headers['content-type'], 'accept-encoding': 'identity' };
      for (const k of [
        'authorization',
        'accept',
        'user-agent',
        'content-length',
        'content-encoding',
        'idempotency-key',
        'x-request-id',
      ])
        if (req.headers[k]) headers[k] = req.headers[k];
      if (budget && req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')
        budget.refuse('request-encoding', 400);
      let chunks = [];
      let bytes = 0;
      const iterator = req[Symbol.asyncIterator]();
      for (;;) {
        const { done, value } = await iterator.next();
        if (done) break;
        chunks.push(value);
        bytes += value.length;
        if (budget && bytes > budget.requestBytes) budget.refuse('request-bytes', 413);
        if (bytes > 1048576) break;
      }
      let cutoff = budget?.deadline;
      if (budget) {
        const input = Buffer.concat(chunks);
        if (gate) {
          cutoff = gate.allow(input);
          if (!Number.isSafeInteger(cutoff)) budget.refuse('scope', 403);
          setDeadline(Math.min(initialCutoff, cutoff));
          for (const k of Object.keys(headers)) delete headers[k];
          headers['content-type'] = 'application/json';
          headers['accept-encoding'] = 'identity';
          headers.authorization = gate.authorization;
        }
        if (gate?.networkRetry) {
          const policy = validatedRetry(gate.networkRetry);
          if (!['beginDelivery', 'completeDelivery', 'holdDelivery'].every((k) => typeof gate[k] === 'function'))
            budget.refuse('delivery-fence', 403);
          if (protectedBusy) budget.refuse('concurrent-protected-inference', 429);
          protectedBusy = true;
          try {
            await relayProtectedInference({
              client,
              agent,
              target,
              provider,
              headers,
              input,
              journal,
              budget,
              gate,
              abort,
              res,
              cutoff,
              policy,
            });
          } finally {
            protectedBusy = false;
          }
          return;
        }
        const body = budget.admit(input, cutoff);
        chunks = [body];
        bytes = body.length;
        headers['content-length'] = String(body.length);
      }
      // Legacy большие тела передаются без ограничения длины, но не разбираются.
      const model = bytes <= 1048576 ? eventModel(Buffer.concat(chunks).toString('utf8')) : undefined;
      if (abort.signal.aborted) return;
      gate?.beforeDispatch?.();
      const call = monitorCall(provider, model, 'opencode', 'live', journal);
      if (budget && !call) throw Error('Нет журнала ограниченного вызова');
      let upstream;
      try {
        if (budget && Date.now() >= cutoff) budget.refuse('deadline', 504);
        upstream = client.request(target, { method: 'POST', agent, headers, signal: abort.signal });
      } catch (error) {
        call?.failure(error);
        throw error;
      }
      upstream.once('finish', () => call?.dispatch());
      upstream.once('error', (error) => call?.failure(error));
      const received = once(upstream, 'response').then(([response]) => {
        call?.headers(response);
        gate?.response?.(response);
        return response;
      });
      const send = pipeline(
        (async function* () {
          yield* chunks;
          yield* iterator;
        })(),
        upstream,
      );
      const [response] = await Promise.all([received, send]);
      const visible = {};
      for (const k of [
        'content-type',
        'content-encoding',
        'cache-control',
        'retry-after',
        'x-request-id',
        'x-routed-via',
      ])
        if (response.headers[k]) visible[k] = response.headers[k];
      // Не отдаём Location и Set-Cookie в локальную сессию.
      res.writeHead(response.statusCode, visible);
      let responseBytes = 0;
      const tap = new Transform({
        transform(chunk, _, cb) {
          call?.chunk(chunk);
          responseBytes += chunk.length;
          if (budget && responseBytes > budget.responseBytes) {
            cb(Object.assign(Error('Bounded response limit'), { name: 'AbortError', code: 'BOUNDED_RESPONSE_LIMIT' }));
            return;
          }
          cb(null, chunk);
        },
        flush(cb) {
          call?.finish({ status: response.statusCode, headers: response.headers });
          cb();
        },
      });
      try {
        await pipeline(response, tap, res);
        call?.delivery('complete');
      } catch (error) {
        call?.delivery('failed');
        call?.failure(error);
        throw error;
      }
    }
    const done = exchange()
      .catch((error) => {
        if (res.destroyed) return;
        if (!res.headersSent)
          res
            .writeHead(
              error.boundedRejection === true ? error.statusCode : 502,
              error.retryAfter ? { 'retry-after': String(error.retryAfter) } : {},
            )
            .end();
        else res.destroy();
      })
      .finally(() => {
        if (deadline) clearTimeout(deadline);
        active.delete(done);
      });
    active.add(done);
  });
  server.maxConnections = 32;
  return {
    server,
    async close() {
      server.close();
      server.closeAllConnections();
      agent.destroy();
      await Promise.allSettled(active);
    },
  };
}
