#!/usr/bin/env node
/**
 * Проверка выбора модели NVIDIA для worker (dev #470): локальный каталог провайдера и локальный
 * контрольный запрос. Сеть не используется, живой worker и очередь не затрагиваются.
 *
 *   node smoke.mjs [--json]
 *
 * Проверяются три сценария задачи: модель отсутствует в каталоге, каталог недоступен,
 * существующая настройка сохраняется.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isolateProviderEnvironment, loadConfig, readOptionalEnvironment } from './config.mjs';
import { Worker } from './worker.mjs';
import { providerFetch } from './model.mjs';
import { AVAILABILITY_STATUS, catalogSummary, planAvailability, probeAvailability } from './model-availability.mjs';
import { fetchProviders, gatewayCatalog, createFreellmapiAdapter } from './freellmapi.mjs';
import { ensureAdvisorAgents } from './advisor.mjs';

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');

const CATALOG = [
  'minimaxai/minimax-m3.1-flash',
  'moonshotai/kimi-k3.1-pro',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'bigcode/starcoder2-15b',
  'poolside/laguna-xs-2.1',
  'nvidia/embed-qa-4',
  'nvidia/nvclip',
  'fastino/gliner2-pii',
];

/**
 * Повторяет ограничитель снимка сервера сборки (lib/dev-worker.mjs): глубина 5, массивы ≤ 100,
 * строки ≤ 2000. Всё, что глубже, при хранении превращается в null — проверяем, что
 * доступность моделей и каталоги это ограничение переживают.
 */
function limitedSnapshot(value, depth = 0) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.slice(0, 2000);
  if (depth >= 5) return undefined;
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => limitedSnapshot(v, depth + 1) ?? null);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 40)) {
      const item = limitedSnapshot(v, depth + 1);
      if (item !== undefined) out[k] = item;
    }
    return out;
  }
  return undefined;
}

const results = [];
async function step(group, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ group, name, ok: true, ms: Date.now() - started, detail: detail ?? '' });
  } catch (e) {
    results.push({ group, name, ok: false, ms: Date.now() - started, detail: e?.message ?? String(e) });
  }
}

/** Каталог и контрольный запрос провайдера на loopback: наружу не ходим. */
function startProvider({ catalog = CATALOG, answering = new Set(CATALOG), failChat = false, echoAuth = false } = {}) {
  const state = { requests: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      state.requests.push({ url: req.url, method: req.method, auth: req.headers.authorization, body });
      if (req.url.split('?')[0].endsWith('/models')) {
        if (catalog === null) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: echoAuth ? req.headers.authorization : 'недоступно' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: catalog.map((id) => ({ id, object: 'model' })) }));
        return;
      }
      if (req.url.endsWith('/chat/completions')) {
        const model = JSON.parse(body || '{}').model;
        if (failChat) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: echoAuth ? req.headers.authorization : 'провайдер недоступен' }));
          return;
        }
        if (!answering.has(model)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end('{"error":"model not found"}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        state,
        base: `http://127.0.0.1:${port}/v1`,
        stop: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

/** Прокси CONNECT на loopback: worker ходит к провайдеру тем же путём, что и OpenCode. */
function startConnectProxy({ status = '200 Connection Established', close = true } = {}) {
  const state = { requests: [] };
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      if (!buffer.includes('\r\n\r\n')) return;
      state.requests.push(buffer);
      socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
      if (close) setTimeout(() => socket.destroy(), 50);
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        state,
        url: `http://user:secret@127.0.0.1:${port}`,
        stop: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

/** Изолированный worker: своя очередь, свой конфиг, свой каталог OpenCode. */
function makeWorker(temp, { base, model, source = 'auto', extra = {}, envText = 'NVIDIA_API_KEY=smoke-key\n' }) {
  const stateDir = path.join(temp, 'control');
  const agentHome = path.join(temp, 'agent');
  fs.mkdirSync(path.join(agentHome, '.config', 'opencode'), { recursive: true, mode: 0o700 });
  const environmentFile = path.join(temp, 'worker.env');
  if (envText !== null) fs.writeFileSync(environmentFile, envText, { mode: 0o600 });
  const file = path.join(temp, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        token: 'smoke-token-0000000000000000000000000000',
        stateDir,
        agentHome,
        environmentFile,
        opencode: 'opencode',
        model,
        modelSource: source,
        modelCatalogUrl: `${base}/models`,
        modelChatUrl: `${base}/chat/completions`,
        modelCheckMs: 60000,
        modelCatalogTimeoutMs: 5000,
        modelControlTimeoutMs: 5000,
        projects: { 'tfc-plans': { repo: temp } },
        ...extra,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const config = loadConfig(file);
  return new Worker(config);
}

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-model-smoke-')));
let provider;
try {
  provider = await startProvider();
  const { base, stop } = provider;

  await step('FreeLLMAPI', 'Один ключ worker.env или legacy config: запуск, диагностика и изоляция', async () => {
    const mock = await startProvider({ answering: new Set([...CATALOG, ...CATALOG.map((id) => `freellmapi/${id}`)]) });
    const enabled = { freellmapiEnabled: true, freellmapiUrl: mock.base.replace(/\/v1$/, '') };
    const envKey = 'sk-cp-smoke-env-000001';
    const legacyKey = 'sk-cp-smoke-json-00001';
    const nvidiaKey = 'smoke-nvidia-key';
    const options = { base, model: '' };
    let worker;
    try {
      for (const [label, envText, extra, expected] of [
        ['env-only', `NVIDIA_API_KEY=${nvidiaKey}\nFREELLMAPI_API_KEY="${envKey}"\n`, enabled, envKey],
        ['config-only', null, { ...enabled, freellmapiKey: legacyKey }, legacyKey],
        ['precedence', `FREELLMAPI_API_KEY=${envKey}\n`, { ...enabled, freellmapiKey: legacyKey }, envKey],
      ]) {
        const fixture = fs.mkdtempSync(path.join(temp, 'freellm-key-'));
        worker = makeWorker(fixture, { ...options, envText, extra });
        assert.equal(await worker.freellmapiReady(), true, label);
        const recently = mock.state.requests.splice(0);
        assert.ok(
          recently.some((r) => r.url.includes('/models')),
          label,
        );
        assert.ok(
          recently.some((r) => r.url.endsWith('/chat/completions')),
          label,
        );
        assert.ok(
          recently.every((r) => r.auth === `Bearer ${expected}`),
          label,
        );
        const fileEnv = readOptionalEnvironment(worker.config.environmentFile);
        const NVIDIA = isolateProviderEnvironment({ NVIDIA_API_KEY: nvidiaKey, ...fileEnv }, worker.config, 'nvidia');
        const free = isolateProviderEnvironment({ NVIDIA_API_KEY: nvidiaKey, ...fileEnv }, worker.config, 'freellmapi');
        assert.equal(NVIDIA.FREELLMAPI_API_KEY, undefined, label);
        assert.equal(NVIDIA.NVIDIA_API_KEY, nvidiaKey, label);
        assert.equal(free.FREELLMAPI_API_KEY, expected, label);
        assert.equal(free.NVIDIA_API_KEY, undefined, label);
        // Не запускаем nvidia auth-команду в config-only, где NVIDIA ключа нет.
        worker.providerReady = async () => false;
        const snapshot = JSON.stringify(await worker.snapshot());
        assert.ok(!snapshot.includes(expected), label);
        assert.ok(!snapshot.includes(nvidiaKey), label);
        if (label === 'env-only') {
          assert.equal(JSON.parse(fs.readFileSync(worker.config.file, 'utf8')).freellmapiKey, undefined);
          assert.equal(worker.config.freellmapiKey, '');
        }
        worker.store.close();
        worker = null;
      }
      for (const envText of ['', 'FREELLMAPI_API_KEY=short-mock\n']) {
        const fixture = fs.mkdtempSync(path.join(temp, 'freellm-invalid-'));
        assert.throws(() => makeWorker(fixture, { ...options, envText, extra: enabled }), {
          message: /^(?!.*short-mock).*FREELLMAPI_API_KEY/,
        });
      }
      const fixture = fs.mkdtempSync(path.join(temp, 'freellm-disabled-'));
      worker = makeWorker(fixture, { ...options, envText: null });
      assert.equal(await worker.freellmapiReady(), false);
      return 'env-only, legacy-only, приоритет env, ошибка без ключа, без NVIDIA-утечки';
    } finally {
      worker?.store.close();
      await mock.stop();
    }
  });

  await step('FreeLLMAPI', 'Ключ из ответа провайдера не попадает в снимок', async () => {
    const mock = await startProvider({ failChat: true, echoAuth: true });
    const fixture = fs.mkdtempSync(path.join(temp, 'freellm-redaction-'));
    const key = 'sk-cp-smoke-echo-00001';
    const worker = makeWorker(fixture, {
      base,
      model: '',
      envText: `FREELLMAPI_API_KEY=${key}\n`,
      extra: { freellmapiEnabled: true, freellmapiUrl: mock.base.replace(/\/v1$/, '') },
    });
    try {
      assert.equal(await worker.freellmapiReady(), false);
      assert.match(worker.freellmapiState().error, /HTTP 500/);
      worker.providerReady = async () => false;
      assert.ok(!JSON.stringify(await worker.snapshot()).includes(key));
      return 'HTTP 500 сохранён, секрет из ответа удалён';
    } finally {
      worker.store.close();
      await mock.stop();
    }
  });

  await step('Каталог', 'Модель из каталога выбирается автоматически', async () => {
    const worker = makeWorker(temp, { base, model: '' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.model, 'nvidia/minimaxai/minimax-m3.1-flash');
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'config.json'), 'utf8'));
    assert.equal(saved.model, 'nvidia/minimaxai/minimax-m3.1-flash');
    assert.equal(saved.modelSource, 'auto');
    const opencode = JSON.parse(
      fs.readFileSync(path.join(temp, 'agent', '.config', 'opencode', 'opencode.json'), 'utf8'),
    );
    assert.ok(opencode.providers.nvidia.models['minimaxai/minimax-m3.1-flash'], 'модели нет в конфиге OpenCode');
    return result.model;
  });

  await step('Каталог', 'Существующая настройка сохраняется', async () => {
    const worker = makeWorker(temp, { base, model: 'nvidia/moonshotai/kimi-k3.1-pro' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.changed, false);
    assert.equal(result.model, 'nvidia/moonshotai/kimi-k3.1-pro');
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'config.json'), 'utf8'));
    assert.equal(saved.model, 'nvidia/moonshotai/kimi-k3.1-pro');
    return 'настройка не тронута';
  });

  await step('Каталог', 'Модель NVIDIA с префиксом nvidia/ не путается с провайдером', async () => {
    const worker = makeWorker(temp, { base, model: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.changed, false);
    assert.equal(result.model, 'nvidia/nvidia/nemotron-3-ultra-550b-a55b');
    const opencode = JSON.parse(
      fs.readFileSync(path.join(temp, 'agent', '.config', 'opencode', 'opencode.json'), 'utf8'),
    );
    assert.ok(opencode.providers.nvidia.models['nvidia/nemotron-3-ultra-550b-a55b'], 'модели нет в конфиге OpenCode');
    return 'идентификатор каталога сохранён как есть';
  });

  await step('Каталог', 'Отсутствующая модель заменяется доступной', async () => {
    const worker = makeWorker(temp, { base, model: 'nvidia/deepseek-ai/deepseek-v3.1' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.changed, true);
    assert.equal(result.model, 'nvidia/minimaxai/minimax-m3.1-flash');
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'config.json'), 'utf8'));
    assert.equal(saved.model, 'nvidia/minimaxai/minimax-m3.1-flash');
    return 'deepseek-v3.1 → minimax-m3.1-flash';
  });

  await step('Ручная модель', 'Закреплённая модель не заменяется молча', async () => {
    const worker = makeWorker(temp, { base, model: 'nvidia/deepseek-ai/deepseek-v3.1', source: 'manual' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    assert.equal(result.ok, false);
    assert.match(result.error, /отсутствует в каталоге/);
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'config.json'), 'utf8'));
    assert.equal(saved.model, 'nvidia/deepseek-ai/deepseek-v3.1');
    return 'ошибка с перечнем доступных моделей';
  });

  await step('Недоступный каталог', 'Настройка сохраняется, ошибка понятна', async () => {
    const broken = await startProvider({ catalog: null });
    const worker = makeWorker(temp, { base: broken.base, model: 'nvidia/minimaxai/minimax-m3.1-flash' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    await broken.stop();
    assert.equal(result.ok, true, 'работающая настройка должна сохраниться');
    assert.equal(result.unavailable, true);
    assert.match(result.warning, /Каталог NVIDIA/);
    const saved = JSON.parse(fs.readFileSync(path.join(temp, 'config.json'), 'utf8'));
    assert.equal(saved.model, 'nvidia/minimaxai/minimax-m3.1-flash');
    return 'модель сохранена, каталог недоступен';
  });

  await step('Недоступный каталог', 'Без модели работа не запускается', async () => {
    const broken = await startProvider({ catalog: null });
    const worker = makeWorker(temp, { base: broken.base, model: '' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    await broken.stop();
    assert.equal(result.ok, false);
    assert.match(result.error, /Укажите model/);
    return 'нужна явная модель';
  });

  await step('Контрольный запрос', 'Модель без ответа заменяется следующей', async () => {
    const picky = await startProvider({ answering: new Set(['moonshotai/kimi-k3.1-pro']) });
    const worker = makeWorker(temp, { base: picky.base, model: '' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    await picky.stop();
    assert.equal(result.ok, true, result.error);
    assert.equal(result.model, 'nvidia/moonshotai/kimi-k3.1-pro');
    const chat = picky.state.requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.ok(chat.length >= 2, 'первый кандидат должен быть проверен запросом');
    assert.equal(chat[0].auth, 'Bearer smoke-key');
    return `проверено кандидатов: ${chat.length}`;
  });

  await step('Контрольный запрос', 'Провайдер без ответов — работа не запускается', async () => {
    const dead = await startProvider({ failChat: true });
    const worker = makeWorker(temp, { base: dead.base, model: '' });
    const result = await worker.ensureModel({ force: true });
    worker.store.close();
    await dead.stop();
    assert.equal(result.ok, false);
    assert.match(result.error, /не ответила/);
    return 'ошибка с причинами';
  });

  await step('Доступность', 'Каталоги и статусы: available / disabled / unsupported', async () => {
    const providers = [
      {
        name: 'nvidia',
        enabled: true,
        key: true,
        ready: true,
        catalog: ['minimaxai/minimax-m3.1-flash', 'nvidia/nemotron-3.5-super-vl-120b-a12b'],
      },
      { name: 'freellmapi', enabled: false, key: false, ready: false, catalog: ['z-ai/glm-5.3-flash'] },
    ];
    const models = [
      { id: 'minimaxai/minimax-m3.1-flash', tier: 'A' },
      { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', tier: 'S' },
      { id: 'z-ai/glm-5.3-flash', tier: 'S' },
      { id: 'nvidia/nemotron-3.5-bolt-e4b', tier: 'C' },
    ];
    const { records, toProbe } = planAvailability({ models, providers, previous: [], now: 1000, ttlMs: 10000 });
    const byId = Object.fromEntries(records.map((r) => [r.id, r]));
    assert.equal(byId['minimaxai/minimax-m3.1-flash'].status, AVAILABILITY_STATUS.unverified);
    assert.equal(byId['z-ai/glm-5.3-flash'].status, AVAILABILITY_STATUS.disabled);
    assert.equal(byId['nvidia/nemotron-3.5-bolt-e4b'].status, AVAILABILITY_STATUS.unsupported);
    assert.deepEqual(toProbe.map((r) => r.id).sort(), [
      'minimaxai/minimax-m3.1-flash',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
    ]);
    const done = await probeAvailability({
      toProbe,
      concurrency: 2,
      check: (r) => Promise.resolve({ ok: r.id.startsWith('minimaxai'), detail: r.ok ? '' : 'HTTP 500' }),
    });
    const probed = Object.fromEntries(done.map((r) => [r.id, r]));
    assert.equal(probed['minimaxai/minimax-m3.1-flash'].status, AVAILABILITY_STATUS.available);
    assert.equal(probed['nvidia/nemotron-3.5-super-vl-120b-a12b'].status, AVAILABILITY_STATUS.unavailable);
    return 'наличие в каталоге отделено от результата пробы';
  });

  await step('Доступность', 'Свежая проверка не повторяется, устаревшая повторяется', async () => {
    const providers = [
      { name: 'nvidia', enabled: true, key: true, ready: true, catalog: ['minimaxai/minimax-m3.1-flash'] },
    ];
    const models = [{ id: 'minimaxai/minimax-m3.1-flash', tier: 'A' }];
    const probed = [
      {
        id: 'minimaxai/minimax-m3.1-flash',
        tier: 'A',
        owner: 'minimaxai',
        offered: ['nvidia'],
        provider: 'nvidia',
        status: AVAILABILITY_STATUS.available,
        reason: 'контрольный запрос пройден',
        detail: 'OK',
        durationMs: 12,
        checkedAt: 1000,
      },
    ];
    assert.equal(planAvailability({ models, providers, previous: probed, now: 2000, ttlMs: 10000 }).toProbe.length, 0);
    assert.equal(planAvailability({ models, providers, previous: probed, now: 99999, ttlMs: 10000 }).toProbe.length, 1);
    return 'кэш по TTL работает';
  });

  await step('Доступность', 'Снимок: доступность по каталогу и контрольным запросам', async () => {
    const catalog = [
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia/nemotron-3.5-bolt-e4b',
      'moonshotai/kimi-k3.1-pro',
    ];
    // bolt-e4b в каталоге, но контрольный запрос по нему не отвечает.
    const answering = new Set(catalog.filter((id) => id !== 'nvidia/nemotron-3.5-bolt-e4b'));
    const prov = await startProvider({ catalog, answering });
    const worker = makeWorker(temp, { base: prov.base, model: '' });
    await worker.ensureAvailability({ force: true });
    const models = Object.fromEntries(worker.modelsSnapshot().map((m) => [m.id, m]));
    worker.store.close();
    await prov.stop();
    assert.equal(models['nvidia/nemotron-3.5-super-vl-120b-a12b'].status, 'available');
    assert.equal(models['moonshotai/kimi-k3.1-pro'].status, 'available');
    assert.equal(models['nvidia/nemotron-3.5-bolt-e4b'].status, 'unavailable');
    assert.equal(models['z-ai/glm-5.3-flash'].status, 'unsupported');
    assert.equal(models['nvidia/nemotron-3.5-super-vl-120b-a12b'].enabled, true);
    return 'available/unavailable/unsupported видны в снимке';
  });

  await step('Доступность', 'Сводка каталогов: что предлагает провайдер', async () => {
    const summary = catalogSummary([
      { name: 'nvidia', enabled: true, key: true, catalog: ['nvidia/a', 'nvidia/b', 'minimaxai/c'] },
      { name: 'freellmapi', enabled: false, key: true, catalog: ['z-ai/d'] },
      { name: 'empty', enabled: false, key: false, catalog: null },
    ]);
    assert.equal(summary.length, 2);
    assert.equal(summary[0].count, 3);
    assert.deepEqual(summary[0].owners, { nvidia: 2, minimaxai: 1 });
    assert.equal(summary[1].provider, 'freellmapi');
    // Снимок проходит через ограничитель сервера сборки без потерь в каталогах.
    const stored = limitedSnapshot({ availability: { checkedAt: 1, models: [], catalog: summary } });
    assert.deepEqual(stored.availability.catalog[0].owners, { nvidia: 2, minimaxai: 1 });
    return 'владельцы каталога посчитаны и пережили ограничитель снимка';
  });

  await step('Исполнители', 'Профили тиров: пустое делегирование не роняет запуск (#820)', async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-advisor-')));
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    const file = path.join(home, '.config', 'opencode', 'opencode.json');
    fs.writeFileSync(file, JSON.stringify({ model: 'nvidia/старая' }));
    const config = { agentHome: home, model: 'nvidia/nemotron-3.5-super-vl-120b-a12b' };
    // Раньше здесь было «reading 'S'»: запуск читал config.model.delegation у строки.
    assert.doesNotThrow(() => ensureAdvisorAgents(config, undefined));
    assert.doesNotThrow(() => ensureAdvisorAgents(config, null));
    const plain = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(plain.agents['ocw-advisor'].model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
    ensureAdvisorAgents(config, {
      S: [{ id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', ok: true, provider: 'nvidia', detail: 'тир S' }],
    });
    const withTiers = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(withTiers.agents['ocw-tier-s'], 'профиль тира S не создан');
    return 'пустое делегирование штатно, профили тиров создаются';
  });

  await step('Прокси', 'Отказ прокси — понятная ошибка', async () => {
    const proxy = await startConnectProxy({ status: '407 Proxy Authentication Required' });
    const saved = { https: process.env.HTTPS_PROXY, http: process.env.HTTP_PROXY, no: process.env.NO_PROXY };
    process.env.HTTPS_PROXY = proxy.url;
    process.env.HTTP_PROXY = proxy.url;
    process.env.NO_PROXY = '';
    let error = null;
    try {
      await providerFetch('https://integrate.api.nvidia.com/v1/models', { timeoutMs: 5000 });
    } catch (e) {
      error = e;
    }
    for (const [key, value] of Object.entries({
      HTTPS_PROXY: saved.https,
      HTTP_PROXY: saved.http,
      NO_PROXY: saved.no,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await proxy.stop();
    assert.ok(error, 'ответ прокси без успеха должен быть ошибкой');
    assert.match(error.message, /прокси/);
    assert.match(proxy.state.requests[0], /^CONNECT integrate\.api\.nvidia\.com:443 HTTP\/1\.1/);
    assert.match(proxy.state.requests[0], /Proxy-Authorization: Basic /);
    return 'CONNECT с учётными данными, отказ понятен';
  });

  await step('Прокси', 'Туннель без TLS-сервера — не зависание', async () => {
    const proxy = await startConnectProxy({});
    const saved = { https: process.env.HTTPS_PROXY, http: process.env.HTTP_PROXY, no: process.env.NO_PROXY };
    process.env.HTTPS_PROXY = proxy.url;
    process.env.HTTP_PROXY = proxy.url;
    process.env.NO_PROXY = '';
    let error = null;
    try {
      await providerFetch('https://integrate.api.nvidia.com/v1/models', { timeoutMs: 5000 });
    } catch (e) {
      error = e;
    }
    for (const [key, value] of Object.entries({
      HTTPS_PROXY: saved.https,
      HTTP_PROXY: saved.http,
      NO_PROXY: saved.no,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await proxy.stop();
    assert.ok(error, 'обрыв туннеля должен быть ошибкой');
    assert.doesNotMatch(error.message, /таймаут/);
    return 'обрыв туннеля без зависания';
  });

  /** Мок FreeLLMAPI: /v1/models, /v1/gateways (по умолчанию 404, как у реального upstream) и /v1/providers на свободном порту loopback. */
  function startFreeLLMAMock({ models = [], gateways = [], gateways404 = true, providers = [] } = {}) {
    const state = { requests: [], gatewaysCalls: 0 };
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        state.requests.push({ url: req.url, method: req.method, auth: req.headers.authorization });
        if (req.url === '/v1/models?available=true&execution_status=ready') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: models.map((m) => ({ id: m, object: 'model' })) }));
          return;
        }
        if (req.url === '/v1/gateways') {
          state.gatewaysCalls++;
          if (gateways404) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: gateways }));
          return;
        }
        if (req.url === '/v1/providers') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: providers }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        resolve({
          state,
          base: `http://127.0.0.1:${port}`,
          gatewaysCalls: () => state.gatewaysCalls,
          stop: () => new Promise((done) => server.close(done)),
        });
      });
    });
  }

  await step('FreeLLMAPI шлюзы', 'Каталог с подпровайдерами: шлюзы и модели каждого', async () => {
    const srv = await startFreeLLMAMock({
      gateways404: false,
      models: ['nvidia/nemotron-3.5-super-vl-120b-a12b', 'moonshotai/kimi-k3.1-pro'],
      gateways: [
        {
          id: 'gw-a',
          name: 'Шлюз A',
          available: true,
          models: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
          quotaPoolId: 'pool-1',
          limits: { rpm: 10, tpm: 100000, contextLimit: 128000 },
        },
        { id: 'gw-b', name: 'Шлюз B', available: false, reason: 'лимит исчерпан', models: [], quotaPoolId: 'pool-1' },
      ],
    });
    try {
      const { models, gateways } = await gatewayCatalog({ url: srv.base, key: 'sk-cp-test' });
      assert.equal(models.length, 2);
      assert.equal(models[0].subprovider, 'gw-a');
      assert.equal(models[0].key, 'freellmapi::gw-a::nvidia/nemotron-3.5-super-vl-120b-a12b');
      assert.equal(models[0].gateway.quotaPoolId, 'pool-1');
      assert.equal(gateways.length, 2);
      assert.equal(gateways[0].available, true);
      assert.equal(gateways[1].available, false);
      assert.equal(gateways[1].reason, 'лимит исчерпан');
    } finally {
      await srv.stop();
    }
    return 'модели с подпровайдером, шлюзы с доступностью и квотами';
  });

  await step('FreeLLMAPI шлюзы', 'Модель без шлюза — пустой subprovider, не выдуман маршрут', async () => {
    const srv = await startFreeLLMAMock({ models: ['unknown/ai/model-x'], gateways: [] });
    try {
      const { models } = await gatewayCatalog({ url: srv.base, key: 'sk-cp-test' });
      assert.equal(models.length, 1);
      assert.equal(models[0].subprovider, '');
      assert.equal(models[0].gateway, null);
    } finally {
      await srv.stop();
    }
    return 'без известного шлюза — subprovider пуст';
  });

  await step('FreeLLMAPI шлюзы', 'Адаптер: catalogue, readiness, limits, quota, subproviders', async () => {
    const srv = await startFreeLLMAMock({
      gateways404: false,
      models: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
      gateways: [
        {
          id: 'gw-a',
          name: 'A',
          available: true,
          models: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
          quotaPoolId: 'p',
          limits: { rpm: 5 },
        },
      ],
    });
    try {
      const adapter = createFreellmapiAdapter({ url: srv.base, readKey: () => 'sk-cp-test' });
      assert.equal(adapter.id, 'freellmapi');
      assert.equal((await adapter.subproviders()).length, 1);
      assert.equal((await adapter.catalog())[0].subprovider, 'gw-a');
      assert.equal((await adapter.readiness()).ready, true);
      assert.equal((await adapter.limits('nvidia/nemotron-3.5-super-vl-120b-a12b')).rpm, 5);
      assert.equal(await adapter.quota(), null); // единый ключ к /v1/usage не читается
    } finally {
      await srv.stop();
    }
    return 'адаптер под контракт: шлюз — подпровайдер';
  });

  await step(
    'FreeLLMAPI безопасная проекция',
    'fetchProviders читает шлюзы из безопасной проекции без вызова /v1/gateways',
    async () => {
      const srv = await startFreeLLMAMock({
        models: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
        providers: [
          {
            id: 'gw-a',
            label: 'Шлюз A',
            status: 'online',
            available: true,
            models: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
            quotaPoolId: 'pool-1',
            limits: { rpm: 10, tpm: 100000, contextLimit: 128000 },
          },
        ],
      });
      try {
        const providers = await fetchProviders({ url: `${srv.base}/v1/providers` });
        assert.equal(providers.length, 1);
        assert.equal(providers[0].id, 'gw-a');
        assert.equal(providers[0].label, 'Шлюз A');
        assert.equal(providers[0].available, true);
        assert.equal(providers[0].quotaPoolId, 'pool-1');
        assert.equal(providers[0].limits.rpm, 10);
        // Безопасная проекция — без ключа, и /v1/gateways не вызывается.
        assert.equal(srv.state.requests.filter((r) => r.url === '/v1/gateways').length, 0);
        assert.ok(!srv.state.requests.some((r) => r.auth));
        return 'шлюзы из безопасной проекции, без вызова /v1/gateways';
      } finally {
        await srv.stop();
      }
    },
  );

  await step(
    'FreeLLMAPI безопасная проекция',
    'Адаптер с providersUrl: подпровайдеры из безопасной проекции, без /v1/gateways',
    async () => {
      const srv = await startFreeLLMAMock({
        models: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
        providers: [
          {
            id: 'gw-a',
            label: 'A',
            status: 'online',
            available: true,
            models: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
          },
        ],
      });
      try {
        const adapter = createFreellmapiAdapter({
          url: srv.base,
          readKey: () => 'sk-cp-test',
          providersUrl: `${srv.base}/v1/providers`,
        });
        const subs = await adapter.subproviders();
        assert.equal(subs.length, 1);
        assert.equal(subs[0].id, 'gw-a');
        assert.equal(subs[0].label, 'A');
        assert.equal(srv.state.requests.filter((r) => r.url === '/v1/gateways').length, 0);
        return 'подпровайдеры из безопасной проекции';
      } finally {
        await srv.stop();
      }
    },
  );

  await step(
    'FreeLLMAPI безопасная проекция',
    'Адаптер без providersUrl: subproviders() пуст, эндпоинт шлюзов отсутствует',
    async () => {
      const srv = await startFreeLLMAMock({
        models: ['nvidia/nemotron-3.5-super-vl-120b-a12b'],
        // /v1/gateways возвращает 404 по умолчанию (как у реального upstream)
      });
      try {
        const adapter = createFreellmapiAdapter({ url: srv.base, readKey: () => 'sk-cp-test' });
        assert.deepEqual(await adapter.subproviders(), []);
        // /v1/gateways вызывался, но 404 — не ошибка, шлюзов нет.
        assert.equal(srv.state.requests.filter((r) => r.url === '/v1/gateways').length, 1);
        return 'без безопасной проекции шлюзов нет';
      } finally {
        await srv.stop();
      }
    },
  );

  await stop();
} catch (e) {
  results.push({ group: 'Окружение', name: 'Проверка', ok: false, ms: 0, detail: e?.message ?? String(e) });
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
const passed = results.filter((r) => r.ok).length;
if (asJson) console.log(JSON.stringify({ results, passed, failed }, null, 2));
else {
  for (const r of results)
    console.log(`${r.ok ? 'OK  ' : 'ОШИБКА'} ${r.group} — ${r.name}${r.detail ? ` (${r.detail})` : ''}`);
  console.log(
    failed
      ? `Проверка модели worker: ${passed} из ${results.length}, ошибок — ${failed}`
      : 'Проверка модели worker: OK',
  );
}
process.exit(failed ? 1 : 0);
