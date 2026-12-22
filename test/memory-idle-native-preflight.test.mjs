import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { nativeConfig, addNativeTask } from './memory-idle-native-config.mjs';
import { Store } from '../store.mjs';

test('native конфигурация проходит настоящий loadConfig без запуска модели или очереди', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configFile = path.join(root, 'config.json');
  const raw = nativeConfig({
    token: 'a'.repeat(64),
    control: path.join(root, 'control'),
    configFile,
    envFile: path.join(root, 'environment'),
    home: path.join(root, 'agent'),
    trackerCommand: [process.execPath, '/opt/worker/test/memory-idle-native-tracker.mjs'],
    opencode: '/usr/local/bin/opencode',
    model: 'nvidia/nvidia/nemotron-3.5-lightning-30b-a3b',
    repo: root,
    memoryIdleTimeoutMs: 250,
    timeoutMs: 180000,
  });
  fs.writeFileSync(configFile, JSON.stringify(raw));
  const config = loadConfig(configFile);
  assert.equal(config.pollMs, 250);
  assert.equal(config.memoryIdleTimeoutMs, 250);
  assert.equal(config.memoryIdleAutoResume, true);
  assert.equal(config.disk, null);
  assert.equal(config.projects.fixture.autoPushMain, false);
  assert.equal(config.projects.fixture.autoDeploySite, false);
  assert.ok(!fs.existsSync(path.join(root, 'control/queue.db')));
  assert.ok(!fs.existsSync(path.join(root, 'agent')));
  const store = new Store(path.join(root, 'control/queue.db'));
  try {
    const task = addNativeTask(store);
    assert.equal(task.devId, 71021);
    assert.equal(task.queueGeneration, 1);
    assert.equal(task.project, 'fixture');
    assert.deepEqual(task.attempts, []);
  } finally {
    store.close();
  }
});

import { openNativeRelay } from './memory-idle-nvidia-relay.mjs';

test('relay unit: точная модель, ограничения и неизменный upstream без модельных запросов', async () => {
  const clientFetch = globalThis.fetch;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-unit-'));
  try {
    for (const selected of ['nvidia/nemotron-3.5-lightning-30b-a3b', 'other/model']) {
      const forwarded = [];
      globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://integrate.api.nvidia.com/v1/chat/completions');
        assert.equal(options.redirect, 'error');
        forwarded.push(JSON.parse(options.body));
        return new Response('data: unchanged-response\n\n', {
          status: forwarded.length === 1 ? 200 : 503,
          headers: { 'content-type': 'text/event-stream' },
        });
      };
      const evidenceFile = path.join(root, selected.replaceAll('/', '_'));
      const relay = await openNativeRelay({
        key: 'fixture-not-an-actual-key',
        model: 'nvidia/' + selected,
        evidenceFile,
      });
      try {
        const send = (extra = {}, authorization = 'Bearer ' + relay.token) =>
          clientFetch(relay.url + '/v1/chat/completions', {
            method: 'POST',
            headers: { Authorization: authorization },
            body: JSON.stringify({
              model: selected,
              stream: true,
              max_tokens: 99999,
              chat_template_kwargs: { enable_thinking: true, force_nonempty_content: false },
              ...extra,
            }),
          });
        for (const [extra, token] of [
          [{}, 'Bearer invalid'],
          [{ model: 'unapproved/model' }],
          [{ tools: [{ type: 'function' }] }],
        ]) {
          const denied = await send(extra, token);
          assert.equal(denied.status, 403);
          await denied.text();
          assert.equal(forwarded.length, 0);
        }
        for (const status of [200, 503]) {
          const response = await send();
          assert.equal(response.status, status);
          assert.equal(await response.text(), 'data: unchanged-response\n\n');
        }
        const exhausted = await send();
        assert.equal(exhausted.status, 403);
        await exhausted.text();
        assert.equal(forwarded.length, 2);
        for (const body of forwarded) {
          assert.equal(body.max_tokens, 512);
          assert.deepEqual(
            body.chat_template_kwargs,
            selected === 'nvidia/nemotron-3.5-lightning-30b-a3b'
              ? { enable_thinking: false, force_nonempty_content: true }
              : { enable_thinking: true, force_nonempty_content: false },
          );
        }
        const logs = fs.readFileSync(evidenceFile, 'utf8');
        assert.ok(logs.includes('"phase":"held"'));
        assert.ok(
          !logs.includes('fixture-not-an-actual-key') &&
            !logs.includes(relay.token) &&
            !logs.includes('unchanged-response'),
        );
        const sent = logs
          .trim()
          .split('\n')
          .map(JSON.parse)
          .filter((row) => row.phase === 'sent');
        assert.equal(sent.length, 2);
        assert.deepEqual(
          sent[0].chatTemplate,
          selected === 'nvidia/nemotron-3.5-lightning-30b-a3b'
            ? { enable_thinking: false, force_nonempty_content: true }
            : undefined,
        );
      } finally {
        await relay.close();
      }
    }
  } finally {
    globalThis.fetch = clientFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('relay unit: pause только первого незавершённого ответа, disconnect отменяет ожидание', async () => {
  const clientFetch = globalThis.fetch;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-pause-'));
  const first = 'data: {"choices":[{"delta":{"content":"part"},"finish_reason":null}]}\n\n';
  const last = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  try {
    for (const mode of ['normal', 'disconnect', 'terminal']) {
      globalThis.fetch = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(mode === 'terminal' ? last : first));
              if (mode !== 'terminal') controller.enqueue(new TextEncoder().encode(last));
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      const evidenceFile = path.join(root, mode);
      const relay = await openNativeRelay({
        key: 'fixture-no-real-provider-key',
        model: 'nvidia/fixture/model',
        evidenceFile,
        firstResponsePauseMs: mode === 'disconnect' ? 10000 : 30,
      });
      const events = () => fs.readFileSync(evidenceFile, 'utf8').trim().split('\n').map(JSON.parse);
      const abort = new AbortController();
      const send = () =>
        clientFetch(relay.url + '/v1/chat/completions', {
          method: 'POST',
          signal: abort.signal,
          headers: { Authorization: 'Bearer ' + relay.token },
          body: JSON.stringify({ model: 'fixture/model', stream: true }),
        });
      try {
        const response = await send();
        if (mode === 'disconnect') {
          const reader = response.body.getReader();
          await reader.read();
          const at = Date.now();
          abort.abort();
          while (!events().some((row) => row.phase === 'pause-end') && Date.now() - at < 1000)
            await new Promise((resolve) => setTimeout(resolve, 10));
          assert.ok(events().some((row) => row.phase === 'pause-end' && row.aborted));
          assert.ok(Date.now() - at < 1000);
        } else {
          assert.equal(await response.text(), mode === 'terminal' ? last : first + last);
          const second = await send();
          assert.equal(await second.text(), mode === 'terminal' ? last : first + last);
          assert.equal(events().filter((row) => row.phase === 'pause-start').length, mode === 'terminal' ? 0 : 1);
          if (mode === 'terminal') assert.ok(events().some((row) => row.phase === 'idle-unavailable'));
          else assert.equal(events().filter((row) => row.phase === 'pause-end').length, 1);
        }
      } finally {
        await relay.close();
      }
    }
  } finally {
    globalThis.fetch = clientFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('relay unit: pause привязана к полному SSE-кадру, а не TCP/UTF-8 фрагменту', async () => {
  const clientFetch = globalThis.fetch;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-sse-'));
  try {
    for (const mode of ['fragmented', 'coalesced', 'crlf']) {
      const newline = mode === 'crlf' ? '\r\n' : '\n';
      const first = Buffer.from(
        'data: {"choices":[{"delta":{"content":"Привет"},"finish_reason":null}]}' + newline + newline,
      );
      const last = Buffer.from(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}' +
          newline +
          newline +
          'data: [DONE]' +
          newline +
          newline,
      );
      const comment = Buffer.from(': keep-alive' + newline + newline);
      const all = Buffer.concat([comment, first, last]);
      const utf8Boundary = all.indexOf(Buffer.from('Привет')) + 1;
      const chunks =
        mode === 'fragmented'
          ? [
              all.subarray(0, 7),
              all.subarray(7, utf8Boundary),
              all.subarray(utf8Boundary, utf8Boundary + 1),
              all.subarray(utf8Boundary + 1),
            ]
          : [all];
      globalThis.fetch = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const bytes of chunks) controller.enqueue(bytes);
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      const evidenceFile = path.join(root, mode);
      const relay = await openNativeRelay({
        key: 'fixture-no-actual-model-key',
        model: 'nvidia/fixture/model',
        evidenceFile,
        firstResponsePauseMs: 20,
      });
      try {
        const response = await clientFetch(relay.url + '/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + relay.token },
          body: JSON.stringify({ model: 'fixture/model', stream: true }),
        });
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), all);
        const events = fs.readFileSync(evidenceFile, 'utf8').trim().split('\n').map(JSON.parse);
        assert.equal(events.filter((row) => row.phase === 'pause-start').length, 1, mode);
        assert.equal(events.filter((row) => row.phase === 'pause-end' && !row.aborted).length, 1, mode);
        assert.ok(!events.some((row) => row.phase === 'idle-unavailable'), mode);
      } finally {
        await relay.close();
      }
    }
  } finally {
    globalThis.fetch = clientFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('relay unit: некорректный, оборванный и слишком большой первый SSE-кадр fail-closed', async () => {
  const clientFetch = globalThis.fetch;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-invalid-sse-'));
  try {
    for (const [mode, bytes] of [
      ['invalid', 'data: {bad}\n\n'],
      ['truncated', 'data: {'],
      ['oversize', 'data: ' + 'x'.repeat(65536)],
    ]) {
      globalThis.fetch = async () => new Response(bytes, { headers: { 'content-type': 'text/event-stream' } });
      const evidenceFile = path.join(root, mode);
      const relay = await openNativeRelay({
        key: 'fixture-no-actual-model-key',
        model: 'nvidia/fixture/model',
        evidenceFile,
        firstResponsePauseMs: 20,
      });
      try {
        await assert.rejects(async () => {
          const response = await clientFetch(relay.url + '/v1/chat/completions', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + relay.token },
            body: JSON.stringify({ model: 'fixture/model', stream: true }),
          });
          await response.text();
        });
        const events = fs.readFileSync(evidenceFile, 'utf8').trim().split('\n').map(JSON.parse);
        assert.ok(!events.some((row) => row.phase === 'pause-start'));
        assert.ok(events.some((row) => row.outcome === 'transport-failed'));
      } finally {
        await relay.close();
      }
    }
  } finally {
    globalThis.fetch = clientFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('relay unit: upstream HTTP JSON ошибки с pause сохраняются без SSE framing', async () => {
  const clientFetch = globalThis.fetch;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-json-error-'));
  try {
    for (const status of [401, 503]) {
      const bytes = '{"error":{"message":"fixture upstream failure"}}';
      globalThis.fetch = async () => new Response(bytes, { status, headers: { 'content-type': 'application/json' } });
      const evidenceFile = path.join(root, String(status));
      const relay = await openNativeRelay({
        key: 'fixture-no-actual-model-key',
        model: 'nvidia/fixture/model',
        evidenceFile,
        firstResponsePauseMs: 3000,
      });
      try {
        const response = await clientFetch(relay.url + '/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + relay.token },
          body: JSON.stringify({ model: 'fixture/model', stream: true }),
        });
        assert.equal(response.status, status);
        assert.equal(response.headers.get('content-type'), 'application/json');
        assert.equal(await response.text(), bytes);
        const events = fs.readFileSync(evidenceFile, 'utf8').trim().split('\n').map(JSON.parse);
        assert.ok(events.some((row) => row.phase === 'idle-unavailable'));
        assert.ok(!events.some((row) => row.phase === 'pause-start'));
        assert.ok(events.some((row) => row.outcome === 'response' && row.status === status));
      } finally {
        await relay.close();
      }
    }
  } finally {
    globalThis.fetch = clientFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
