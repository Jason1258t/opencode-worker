import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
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

// Один транспорт для локального наблюдения и доверенного выхода через model.sock.
export function createQuotaRelay({ target, provider, prefix, env, journal, budget, gate }) {
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
  const client = target.protocol === 'https:' ? https : http;
  const agent = new client.Agent({ keepAlive: true, maxSockets: 32, ...(!local && { proxyEnv: env }) });
  const active = new Set();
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
    res.on('close', () => abort.abort());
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
