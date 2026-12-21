import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import test from 'node:test';
import { runClaudeHeadlessProbe } from '../claude-headless-probe.mjs';

const binary = process.env.OCW_CLAUDE_PROBE_BIN;
const prompt = 'Write exactly mock-sse-accepted.';
const model = 'claude-haiku-4-5';
const expected = 'mock-sse-accepted';

async function fixture(t, scenario, onRequest = () => {}) {
  const observed = [];
  const failures = [];
  let finishRequest;
  const requestClosed = new Promise((resolve) => (finishRequest = resolve));
  const server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(new URL(req.url, 'http://127.0.0.1').pathname, '/v1/messages');
      assert.equal(req.headers['x-api-key'], 'ocw-local-fixture-not-a-credential');
      assert.equal(req.headers.authorization, undefined);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(data.model, model);
      assert.equal(data.stream, true);
      assert.deepEqual(data.tools ?? [], []);
      const messages = JSON.stringify(data.messages);
      assert.ok(messages.includes(prompt));
      observed.push(data);
      if (scenario === 'hanging') res.once('close', finishRequest);
      onRequest();
      if (scenario === 'hanging') return;
      if (scenario === 'error') {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const events = [
        {
          type: 'message_start',
          message: {
            id: 'msg_mock',
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 17, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: expected } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
        { type: 'message_stop' },
      ];
      for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    } catch (error) {
      failures.push(error.message);
      res.writeHead(400).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { observed, failures, requestClosed, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('probe rejects non-loopback, non-root path, credentials and pre-aborted input without execution', async () => {
  for (const baseUrl of [
    'https://127.0.0.1:3000',
    'http://127.0.0.2:3000',
    'http://fixture:fixture@127.0.0.1:3000',
    'http://127.0.0.1:3000/api',
  ]) {
    await assert.rejects(runClaudeHeadlessProbe({ binary: '/not-present', baseUrl, prompt }), /invalid-probe-endpoint/);
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runClaudeHeadlessProbe({
      binary: '/not-present',
      baseUrl: 'http://127.0.0.1:3000',
      prompt,
      signal: controller.signal,
    }),
    /claude-probe-aborted/,
  );
});

test(
  'native Claude CLI accepts stdin, emits usage and makes a restrictive Messages stream request',
  { skip: !binary },
  async (t) => {
    const f = await fixture(t, 'success');
    const result = await runClaudeHeadlessProbe({ binary, baseUrl: f.baseUrl, prompt });
    assert.deepEqual(f.failures, []);
    assert.equal(f.observed.length, 1);
    assert.deepEqual(result, { text: expected, inputTokens: 17, outputTokens: 4 });
    assert.deepEqual(
      (await fs.readdir(process.env.TMPDIR)).filter((entry) => entry.startsWith('ocw-claude-probe-')),
      [],
    );
  },
);

test('native Claude CLI terminal API error does not become success', { skip: !binary }, async (t) => {
  const f = await fixture(t, 'error');
  await assert.rejects(runClaudeHeadlessProbe({ binary, baseUrl: f.baseUrl, prompt }), /claude-probe-reported-error/);
  assert.deepEqual(f.failures, []);
  // Pin the real client's internal retry behavior; the adapter started one process and never replays it.
  assert.equal(f.observed.length, 3);
});

test('native Claude CLI can be aborted after Messages starts', { skip: !binary }, async (t) => {
  const c = new AbortController();
  const f = await fixture(t, 'hanging', () => c.abort());
  await assert.rejects(
    runClaudeHeadlessProbe({ binary, baseUrl: f.baseUrl, prompt, signal: c.signal }),
    /claude-probe-aborted/,
  );
  assert.deepEqual(f.failures, []);
  assert.equal(f.observed.length, 1);
  let closeTimer;
  try {
    await Promise.race([
      f.requestClosed,
      new Promise((_, reject) => {
        closeTimer = setTimeout(() => reject(new Error('CLI did not close its request on abort')), 3_000);
      }),
    ]);
  } finally {
    clearTimeout(closeTimer);
  }
});
