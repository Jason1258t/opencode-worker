// Ограниченный транспорт настоящих ответов NVIDIA. Ответы модели не подменяются.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';

export async function openNativeRelay({ key, model, maxRequests = 2, maxTokens = 512, evidenceFile }) {
  assert.ok(typeof key === 'string' && key.length > 10);
  assert.match(model, /^nvidia\/[A-Za-z0-9/_.-]+$/);
  assert.equal(maxRequests, 2);
  assert.equal(maxTokens, 512);
  const token = randomBytes(32).toString('hex');
  const requests = [];
  const pending = new Set();
  const record = (value) => {
    fs.appendFileSync(evidenceFile, JSON.stringify(value) + '\n', { mode: 0o600 });
  };
  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    let entry;
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      assert.ok(requests.length < maxRequests, 'Исчерпан допуск запросов');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk.toString();
        assert.ok(Buffer.byteLength(raw) <= 1024 * 1024);
      }
      const body = JSON.parse(raw);
      assert.equal(body.model, model.slice('nvidia/'.length));
      assert.equal(body.stream, true);
      // Инструменты запрещены технически, а не только инструкцией модели.
      assert.ok(!body.tools?.length);
      assert.ok(!body.functions?.length);
      body.max_tokens = maxTokens;
      delete body.max_completion_tokens;
      delete body.max_output_tokens;
      body.stream_options = { include_usage: true };
      assert.ok(requests.length < maxRequests, 'Исчерпан допуск запросов');
      entry = { request: requests.length + 1, startedAt: Date.now(), model: body.model, maxTokens };
      requests.push(entry);
      record({ ...entry, phase: 'sent' });
      pending.add(abort);
      res.on('close', () => abort.abort());
      const timer = setTimeout(() => abort.abort(), 90000);
      timer.unref();
      try {
        const upstream = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: abort.signal,
          redirect: 'error',
        });
        entry.status = upstream.status;
        res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'text/event-stream' });
        for await (const chunk of upstream.body) {
          entry.bytes = (entry.bytes ?? 0) + chunk.length;
          assert.ok(entry.bytes <= 2 * 1024 * 1024);
          if (!res.write(chunk)) await once(res, 'drain', { signal: abort.signal });
        }
        res.end();
        entry.outcome = 'response';
      } finally {
        clearTimeout(timer);
      }
    } catch {
      if (entry) entry.outcome = abort.signal.aborted ? 'interrupted' : 'transport-failed';
      if (!res.headersSent) res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Native acceptance transport held; retry is not authorized' } }));
    } finally {
      pending.delete(abort);
      if (entry) record({ ...entry, phase: 'finished', finishedAt: Date.now() });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    token,
    summary: () => requests.map((value) => ({ ...value })),
    async close() {
      for (const controller of pending) controller.abort();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
