// Ограниченный транспорт настоящих ответов NVIDIA. Ответы модели не подменяются.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export async function openNativeRelay({
  key,
  model,
  maxRequests = 2,
  maxTokens = 512,
  evidenceFile,
  firstResponsePauseMs = 0,
}) {
  assert.ok(typeof key === 'string' && key.length > 10);
  assert.match(model, /^nvidia\/[A-Za-z0-9/_.-]+$/);
  assert.equal(maxRequests, 2);
  assert.equal(maxTokens, 512);
  assert.ok(Number.isSafeInteger(firstResponsePauseMs) && firstResponsePauseMs >= 0 && firstResponsePauseMs <= 10000);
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
      if (body.model === 'nvidia/nemotron-3.5-lightning-30b-a3b') {
        body.chat_template_kwargs = {
          ...body.chat_template_kwargs,
          enable_thinking: false,
          force_nonempty_content: true,
        };
      }
      assert.ok(requests.length < maxRequests, 'Исчерпан допуск запросов');
      entry = {
        request: requests.length + 1,
        startedAt: Date.now(),
        model: body.model,
        maxTokens,
        ...(body.model === 'nvidia/nemotron-3.5-lightning-30b-a3b' && {
          chatTemplate: { enable_thinking: false, force_nonempty_content: true },
        }),
      };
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
        const pauseRequested = entry.request === 1 && firstResponsePauseMs > 0;
        let awaitingFrame =
          pauseRequested &&
          upstream.ok &&
          /^text\/event-stream(?:;|$)/i.test(upstream.headers.get('content-type') ?? '');
        if (pauseRequested && !awaitingFrame) record({ request: 1, phase: 'idle-unavailable', at: Date.now() });
        let buffered = Buffer.alloc(0);
        const forward = async (bytes) => {
          if (bytes.length && !res.write(bytes)) await once(res, 'drain', { signal: abort.signal });
        };
        for await (const chunk of upstream.body) {
          entry.bytes = (entry.bytes ?? 0) + chunk.length;
          assert.ok(entry.bytes <= 2 * 1024 * 1024);
          if (!awaitingFrame) {
            await forward(chunk);
            continue;
          }
          buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
          while (awaitingFrame) {
            const boundary = /\r\n\r\n|\n\n/.exec(buffered.toString('latin1'));
            if (!boundary) {
              assert.ok(buffered.length <= 65536, 'SSE frame exceeds limit');
              break;
            }
            const end = boundary.index + boundary[0].length;
            assert.ok(end <= 65536, 'SSE frame exceeds limit');
            const frame = buffered.subarray(0, end);
            buffered = buffered.subarray(end);
            const text = new TextDecoder('utf-8', { fatal: true }).decode(frame);
            const data = text
              .split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).replace(/^ /, ''))
              .join('\n');
            if (!data) {
              await forward(frame);
              continue;
            }
            let terminal = data === '[DONE]';
            if (!terminal) {
              const value = JSON.parse(data);
              assert.ok(Array.isArray(value.choices), 'Unknown SSE data frame');
              terminal = value.choices.some((choice) => choice.finish_reason != null);
            }
            await forward(frame);
            if (terminal || !upstream.ok) record({ request: 1, phase: 'idle-unavailable', at: Date.now() });
            else {
              record({ request: 1, phase: 'pause-start', at: Date.now(), pauseMs: firstResponsePauseMs });
              try {
                await delay(firstResponsePauseMs, undefined, { signal: abort.signal });
              } finally {
                record({ request: 1, phase: 'pause-end', at: Date.now(), aborted: abort.signal.aborted });
              }
            }
            awaitingFrame = false;
            await forward(buffered);
            buffered = Buffer.alloc(0);
          }
        }
        assert.equal(buffered.length, 0, 'Truncated SSE frame');
        if (awaitingFrame) record({ request: 1, phase: 'idle-unavailable', at: Date.now() });
        res.end();
        entry.outcome = 'response';
      } finally {
        clearTimeout(timer);
      }
    } catch {
      if (entry) entry.outcome = abort.signal.aborted ? 'interrupted' : 'transport-failed';
      if (!entry) record({ phase: 'held', at: Date.now(), requests: requests.length, reason: 'policy-hold' });
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(entry ? 429 : 403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Native acceptance transport held; retry is not authorized' } }));
      }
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
