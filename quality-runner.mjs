/** Изолированный benchmark runner: единственный transport — собственная HTTP-заглушка. */
import http from 'node:http';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { qualityCatalog, openQualityFixtureJournal, hashQualityEvidence as hash } from './quality-cases.mjs';

const runnerHash = createHash('sha256')
  .update(readFileSync(new URL(import.meta.url)))
  .digest('hex');

function validateScenario(input) {
  const ids = qualityCatalog().cases.map((c) => c.id);
  if (
    !input ||
    input.schemaVersion !== 1 ||
    !input.cases ||
    Object.keys(input).some((k) => !['schemaVersion', 'cases', 'timeoutMs', 'maxRetries', 'responseFormat'].includes(k))
  )
    throw new TypeError('Неверный сценарий изолированного runner');
  const responseFormat = input.responseFormat ?? 'openai-json';
  const timeoutMs = input.timeoutMs ?? 100,
    maxRetries = input.maxRetries ?? 1;
  if (
    !['openai-json', 'openai-sse'].includes(responseFormat) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 20 ||
    timeoutMs > 1000 ||
    !Number.isInteger(maxRetries) ||
    maxRetries < 0 ||
    maxRetries > 1 ||
    Object.keys(input.cases).sort().join(',') !== [...ids].sort().join(',')
  )
    throw new TypeError('Неверные лимиты или состав кейсов');
  for (const id of ids) {
    const steps = input.cases[id];
    if (!Array.isArray(steps) || !steps.length || steps.length > 2)
      throw new TypeError('Нужны 1–2 ответа каждого кейса');
    for (const s of steps) {
      if (
        !s ||
        (s.kind?.startsWith('sse-') && responseFormat !== 'openai-sse') ||
        ![
          'response',
          'timeout',
          'partial-timeout',
          'disconnect',
          'oversize',
          'sse-missing-done',
          'sse-model-conflict',
          'sse-malformed',
          'sse-length',
        ].includes(s.kind) ||
        Object.keys(s).some((k) => !['kind', 'status', 'model', 'content'].includes(k)) ||
        (s.status !== undefined && (!Number.isInteger(s.status) || s.status < 200 || s.status > 599)) ||
        (s.content !== undefined && (typeof s.content !== 'string' || Buffer.byteLength(s.content) > 16384)) ||
        (s.model !== undefined &&
          (typeof s.model !== 'string' || !s.model.length || s.model.length > 512 || /[\r\n]/.test(s.model)))
      )
        throw new TypeError('Неверный ответ HTTP-фикстуры');
    }
  }
  return {
    schemaVersion: 1,
    cases: Object.fromEntries(ids.map((id) => [id, input.cases[id]])),
    timeoutMs,
    maxRetries,
    responseFormat,
  };
}
function observeRequest(endpoint, payload, { timeoutMs, signal, onDispatch }) {
  return new Promise((resolve, reject) => {
    let body = Buffer.alloc(0),
      status = null,
      done = false,
      timer,
      request;
    const finish = (termination) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve({ termination, httpStatus: status, wireBody: body });
    };
    const cancel = () => {
      finish('cancelled');
      request?.destroy();
    };
    if (signal?.aborted) {
      cancel();
      return;
    }
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => {
      finish('timeout');
      request?.destroy();
    }, timeoutMs);
    // URL создан этим же процессом. Ни proxy-env, ни redirect, ни скрытых повторов здесь нет.
    request = http.request(
      endpoint,
      { method: 'POST', agent: false, headers: { 'Content-Type': 'application/json' } },
      (response) => {
        status = response.statusCode;
        response.on('data', (chunk) => {
          if (body.length + chunk.length > 32768) {
            body = Buffer.concat([body, chunk]).subarray(0, 32768);
            finish('oversize');
            request.destroy();
            return;
          }
          body = Buffer.concat([body, chunk]);
        });
        response.on('aborted', () => finish('network'));
        response.on('error', () => finish('network'));
        response.on('end', () => finish('eof'));
      },
    );
    request.once('finish', () => {
      try {
        onDispatch();
      } catch (e) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        request.destroy();
        reject(e);
      }
    });
    request.on('error', () => finish('network'));
    request.end(JSON.stringify(payload));
  });
}

export async function runQualityFixture(db, { scenario, runId = randomUUID(), signal } = {}) {
  const config = validateScenario(scenario);
  const journal = openQualityFixtureJournal(db, {
    runId,
    configHash: hash(config),
    runnerHash,
    wireFormat: config.responseFormat,
  });
  if (journal.duplicate) return { ...journal, fixtureRequests: 0 };
  let requests = 0;
  const offsets = new Map();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      let id;
      try {
        id = JSON.parse(body).metadata.caseId;
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      requests++;
      const index = offsets.get(id) ?? 0;
      offsets.set(id, index + 1);
      const step = config.cases[id]?.[index];
      if (!step) {
        res.writeHead(500);
        res.end();
        return;
      }
      if (step.kind === 'disconnect') {
        req.socket.destroy();
        return;
      }
      if (step.kind === 'timeout') return;
      if (step.kind === 'partial-timeout') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(
          config.responseFormat === 'openai-sse'
            ? 'data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'
            : '{"choices":[',
        );
        return;
      }
      if (step.kind === 'oversize') {
        res.writeHead(200);
        res.end('x'.repeat(40000));
        return;
      }
      if (config.responseFormat === 'openai-sse') {
        res.writeHead(step.status ?? 200, { 'Content-Type': 'text/event-stream' });
        const frame = (value) => 'data: ' + JSON.stringify(value) + '\n\n';
        const model = step.model ?? 'fixture/actual-model';
        const content = step.content;
        let body = frame({
          model,
          choices: [{ index: 0, delta: typeof content === 'string' ? { content: content.slice(0, 3) } : {} }],
        });
        if (typeof content === 'string')
          body += frame({
            model: step.kind === 'sse-model-conflict' ? 'fixture/conflicting' : model,
            choices: [{ index: 0, delta: { content: content.slice(3) } }],
          });
        body += frame({
          choices: [{ index: 0, delta: {}, finish_reason: step.kind === 'sse-length' ? 'length' : 'stop' }],
        });
        if (step.kind !== 'sse-missing-done') body += 'data: [DONE]\n\n';
        if (step.kind === 'sse-malformed') body = 'data: {bad}\n\n' + body;
        res.write(body.slice(0, 7));
        setImmediate(() => {
          if (!res.destroyed) res.end(body.slice(7));
        });
        return;
      }
      res.writeHead(step.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: step.model ?? 'fixture/actual-model',
          choices: [{ message: { content: step.content ?? null } }],
        }),
      );
    });
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = new URL(`http://127.0.0.1:${server.address().port}/v1/chat/completions`);
    for (const c of qualityCatalog().cases) {
      if (signal?.aborted) break;
      for (let retryIndex = 0; retryIndex <= config.maxRetries; retryIndex++) {
        if (signal?.aborted) break;
        const handle = journal.begin(c.id, retryIndex);
        const result = await observeRequest(
          endpoint,
          {
            model: 'fixture/requested-model',
            messages: [{ role: 'user', content: c.prompt }],
            max_tokens: c.maxOutputTokens,
            stream: config.responseFormat === 'openai-sse',
            metadata: { caseId: c.id },
          },
          { timeoutMs: config.timeoutMs, signal, onDispatch: () => journal.dispatch(handle) },
        );
        const recorded = journal.end(handle, result);
        if (
          recorded.outcome !== 'failed' ||
          !['timeout', 'network', 'rate-limit', 'server'].includes(recorded.errorClass)
        )
          break;
      }
    }
    if (signal?.aborted) journal.cancel();
    return { ...journal.finish(), fixtureRequests: requests };
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
}
