#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { browserEnvironment, BrowserPreflightError, resolveBrowser } from './browser-runtime.mjs';

const fixture =
  '<!doctype html><meta charset=utf-8><title>OCW browser preflight</title><style>body{margin:0}div{width:128px;height:128px;background:#d02030}div+div{background:#2070d0;position:absolute;left:128px;top:0}</style><div></div><div></div>';
const maxPngBytes = 1024 * 1024;
const loaderError =
  /error while loading shared libraries|library not loaded|cannot open shared object file|symbol lookup error/i;

// Supports only exact CDP-produced opaque/RGBA, non-interlaced, 8-bit screenshot encodings.
// Caller has already capped PNG bytes and validated the exact approved dimensions.
function verifyScreenshotPixels(png, width, height, reviewed) {
  const bpp = png[25] === 2 ? 3 : png[25] === 6 ? 4 : 0;
  if (!bpp || png[24] !== 8 || png[26] || png[27] || png[28]) return false;
  const chunks = [];
  let end = false;
  for (let at = 8; at + 12 <= png.length;) {
    const n = png.readUInt32BE(at);
    if (at + n + 12 > png.length) return false;
    const type = png.toString('ascii', at + 4, at + 8);
    if (type === 'IDAT') chunks.push(png.subarray(at + 8, at + 8 + n));
    at += n + 12;
    if (type === 'IEND') {
      end = n === 0 && at === png.length;
      break;
    }
  }
  if (!end || !chunks.length) return false;
  const stride = width * bpp;
  const size = (stride + 1) * height;
  const colors = new Set();
  let raw;
  try {
    raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: size });
  } catch {
    return false;
  }
  if (raw.length !== size) return false;
  let previous = Buffer.alloc(stride);
  let current = Buffer.alloc(stride);
  let coloredFixture = false;
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const filter = raw[at];
    if (filter > 4) return false;
    for (let x = 0; x < stride; x++) {
      const a = x < bpp ? 0 : current[x - bpp];
      const b = previous[x];
      const c = x < bpp ? 0 : previous[x - bpp];
      let predict = 0;
      if (filter === 1) predict = a;
      else if (filter === 2) predict = b;
      else if (filter === 3) predict = (a + b) >>> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a),
          pb = Math.abs(p - b),
          pc = Math.abs(p - c);
        predict = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      current[x] = (raw[at + 1 + x] + predict) & 255;
    }
    if (reviewed && colors.size < 8) {
      for (let x = 0; x < stride && colors.size < 8; x += bpp * 16)
        colors.add(current[x] + (current[x + 1] << 8) + (current[x + 2] << 16));
    } else if (!reviewed && y === 32) {
      const left = 32 * bpp;
      const right = Math.floor(width * 0.75) * bpp;
      coloredFixture =
        current[left] > 170 && current[left + 2] < 100 && current[right] < 100 && current[right + 2] > 150;
    }
    [current, previous] = [previous, current];
  }
  return reviewed ? colors.size >= 8 : coloredFixture;
}

async function close(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 500);
    const limit = setTimeout(done, 1500);
    function done() {
      clearTimeout(timer);
      clearTimeout(limit);
      child.off('close', done);
      resolve();
    }
    child.once('close', done);
    child.kill('SIGTERM');
  });
}

function connect(child, timeoutMs) {
  let seq = 0;
  let buffer = '';
  let stderr = '';
  let stage = 'launch';
  let method;
  let active;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => {
    stderr = (stderr + text).slice(-4096);
  });
  const reader = child.stdio[4];
  const writer = child.stdio[3];
  const fail = (code, message, phase = stage, protocolError) => {
    const error = new BrowserPreflightError(phase, code, message);
    error.cdpMethod = method;
    if (Number.isSafeInteger(protocolError?.code)) error.cdpStatus = protocolError.code;
    const diagnostics = [
      ['shared-memory', /shared memory|platform_shared_memory|\/dev\/shm/i],
      ['renderer-exit', /render.process.gone|renderer.*(terminated|crashed|exited)|zygote.*(fork|ping)/i],
      ['gpu-process', /gpu process.*(fail|exit|crash)|context lost/i],
      ['sandbox-refused', /no usable sandbox|sandbox.+(permission denied|not permitted)/i],
    ];
    error.chromiumDiagnostic = diagnostics.find(([, pattern]) => pattern.test(stderr))?.[0];
    if (/unable to capture screenshot|surface.*not available|no screencast frames/i.test(protocolError?.message ?? ''))
      error.cdpReason = 'surface-unavailable';
    active?.reject(error);
  };
  // Ignore a pipe error after confirmed process shutdown; a pending CDP call still reports it.
  writer.on('error', () => {
    if (stage !== 'launch') fail('pipe', 'Канал CDP закрылся.');
  });
  reader.on('error', () => {
    if (stage !== 'launch') fail('pipe', 'Чтение канала CDP завершилось ошибкой.');
  });
  child.once('error', (e) => {
    if (e.code === 'ENOENT')
      fail('missing-loader', 'Исполняемый файл найден, но ОС не может запустить его загрузчик.', 'loader');
    else fail('spawn', 'ОС не смогла запустить исполняемый файл Chrome.', 'launch');
  });
  child.once('close', () => {
    if (loaderError.test(stderr))
      fail('missing-library', 'Загрузчик Chrome не нашёл или не загрузил runtime библиотеку.', 'loader');
    else fail('process-exit', 'Chrome завершился до ответа CDP (проверьте совместимость запуска и sandbox).');
  });
  reader.setEncoding('utf8');
  reader.on('data', (text) => {
    if (!active && !buffer) return;
    buffer += text;
    if (buffer.length > 4 * 1024 * 1024) {
      buffer = '';
      fail('response-too-large', 'Слишком большой ответ CDP.');
      return;
    }
    for (let i; (i = buffer.indexOf('\0')) !== -1;) {
      const raw = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      try {
        const response = JSON.parse(raw);
        if (!active || response.id !== active.id) continue;
        if (response.error) fail('protocol', 'Chrome отклонил команду CDP.', stage, response.error);
        else active.resolve(response.result);
      } catch {
        fail('invalid-json', 'Chrome вернул некорректное сообщение CDP.');
      }
    }
  });
  const deadline = Date.now() + timeoutMs;
  return async (nextStage, nextMethod, params, sessionId) => {
    stage = nextStage;
    method = nextMethod;
    if (child.exitCode !== null || child.signalCode !== null)
      throw new BrowserPreflightError(stage, 'process-exit', 'Chrome завершился до проверки.');
    const id = ++seq;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        active = { id, resolve, reject };
        timer = setTimeout(
          () =>
            fail(
              stage === 'launch' ? 'startup-timeout' : 'cdp-timeout',
              stage === 'launch' ? 'Chrome не открыл CDP вовремя.' : 'CDP не успел завершить проверку.',
            ),
          Math.max(1, deadline - Date.now()),
        );
        writer.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
      });
    } finally {
      clearTimeout(timer);
      active = undefined;
    }
  };
}

async function captureFixture(
  runtime,
  { env = process.env, timeoutMs = 15_000, profileRoot = os.tmpdir(), requireLinuxSandbox = false } = {},
  { width, height, html, reviewed = null },
) {
  const dir = fs.mkdtempSync(path.join(profileRoot, 'ocw-browser-profile-'));
  let child;
  try {
    child = spawn(
      runtime.binary,
      [
        '--headless=new',
        ...(requireLinuxSandbox ? ['--disable-gpu', '--disable-dev-shm-usage', '--mute-audio'] : []),
        '--remote-debugging-pipe',
        `--user-data-dir=${dir}`,
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-extensions',
        '--disable-sync',
        '--no-first-run',
        '--no-default-browser-check',
        '--password-store=basic',
        '--use-mock-keychain',
        reviewed ? '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1' : '--host-resolver-rules=MAP * ~NOTFOUND',
        '--no-proxy-server',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: browserEnvironment(env, runtime) },
    );
    const call = connect(child, timeoutMs);
    const { product } = await call('launch', 'Browser.getVersion');
    const version = /(?:HeadlessChrome|Chrome|Chromium)\/(\d+\.\d+\.\d+\.\d+)$/.exec(product ?? '')?.[1];
    if (!version) throw new BrowserPreflightError('cdp', 'wrong-browser', 'CDP не подтвердил версию Chrome/Chromium.');
    if (runtime.version && version !== runtime.version)
      throw new BrowserPreflightError(
        'runtime',
        'runtime-version',
        'Версия Chrome не совпадает с закреплённым manifest.',
      );
    const { targetId } = await call('cdp', 'Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('cdp', 'Target.attachToTarget', { targetId, flatten: true });
    const page = (stage, method, params) => call(stage, method, params, sessionId);
    await page('cdp', 'Network.enable');
    await page('cdp', 'Network.setBlockedURLs', {
      urls: [...(reviewed ? [] : ['http://*']), 'https://*', 'ws://*', 'wss://*', 'file://*'],
    });
    await page('cdp', 'Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page('cdp', 'Page.navigate', {
      url: reviewed?.url ?? `data:text/html;base64,${Buffer.from(html).toString('base64')}`,
    });
    let ready;
    for (let i = 0; i < 30 && !ready; i++) {
      const state = await page('cdp', 'Runtime.evaluate', {
        expression: reviewed
          ? `document.querySelector(${JSON.stringify(reviewed.selector)})?.textContent?.includes(${JSON.stringify(reviewed.text)}) === true &&
            document.readyState === 'complete' && document.documentElement.scrollWidth <= ${width} + 1`
          : `document.title === 'OCW browser preflight' && document.readyState === 'complete'`,
        returnByValue: true,
      });
      ready = state.result?.value === true;
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 30));
    }
    if (!ready)
      throw new BrowserPreflightError('cdp', 'fixture-not-ready', 'Локальная страница не загрузилась в Chrome.');
    let captured;
    for (let i = 0; i < 3; i++) {
      try {
        captured = await page('screenshot', 'Page.captureScreenshot', { format: 'png', fromSurface: true });
        break;
      } catch (error) {
        if (error?.cdpReason !== 'surface-unavailable' && error?.cdpStatus !== -32603) throw error;
        if (i === 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 120 * (i + 1)));
      }
    }
    const { data } = captured;
    if (typeof data !== 'string' || data.length > Math.ceil(maxPngBytes / 3) * 4)
      throw new BrowserPreflightError('screenshot', 'png-size', 'CDP превысил допустимый размер PNG.');
    const png = Buffer.from(data, 'base64');
    if (
      png.length < 60 ||
      png.length > maxPngBytes ||
      png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      png.readUInt32BE(8) !== 13 ||
      png.subarray(12, 16).toString('ascii') !== 'IHDR' ||
      png.readUInt32BE(16) !== width ||
      png.readUInt32BE(20) !== height
    )
      throw new BrowserPreflightError('screenshot', 'invalid-png', 'CDP не вернул полноценный PNG.');
    if (!verifyScreenshotPixels(png, width, height, reviewed))
      throw new BrowserPreflightError(
        'screenshot',
        'blank-or-wrong-png',
        'PNG не содержит ожидаемое изображение локальной страницы.',
      );
    if (requireLinuxSandbox) {
      // Render a real page first; chrome://sandbox reads the zygote status and is not itself a renderer test.
      if (process.platform !== 'linux')
        throw new BrowserPreflightError('sandbox', 'linux-required', 'Проверка изоляции требует Linux.');
      const { targetId: sandboxId } = await call('sandbox-target', 'Target.createTarget', { url: 'about:blank' });
      const { sessionId: sandboxSession } = await call('sandbox-target', 'Target.attachToTarget', {
        targetId: sandboxId,
        flatten: true,
      });
      const nav = await call('sandbox-navigation', 'Page.navigate', { url: 'chrome://sandbox/' }, sandboxSession);
      if (nav.errorText)
        throw new BrowserPreflightError(
          'sandbox-navigation',
          'webui-unavailable',
          'Chromium не открыл chrome://sandbox.',
        );
      let confirmed = false;
      for (let i = 0; i < 30 && !confirmed; i++) {
        const proof = await call(
          'sandbox-evaluation',
          'Runtime.evaluate',
          {
            expression: `document.readyState === 'complete' &&
            location.protocol === 'chrome:' && location.hostname === 'sandbox' &&
            [...document.querySelectorAll('tr')].some(row => /^PID namespaces$/i.test(row.cells[0]?.textContent?.trim()) &&
              /^Yes$/i.test(row.cells[1]?.textContent?.trim())) &&
            [...document.querySelectorAll('tr')].some(row => /^Seccomp-BPF sandbox$/i.test(row.cells[0]?.textContent?.trim()) &&
              /^Yes$/i.test(row.cells[1]?.textContent?.trim()))`,
            returnByValue: true,
          },
          sandboxSession,
        );
        confirmed = proof.result?.value === true;
        if (!confirmed) await new Promise((resolve) => setTimeout(resolve, 30));
      }
      if (!confirmed)
        throw new BrowserPreflightError(
          'sandbox-evaluation',
          'sandbox-not-proven',
          'PID namespaces и Seccomp-BPF не подтверждены.',
        );
      await call('sandbox-target', 'Target.closeTarget', { targetId: sandboxId });
    }
    await call('cdp', 'Target.closeTarget', { targetId });
    // Browser.close normally acknowledges and then shuts down; a close racing its response is also success.
    await call('cdp', 'Browser.close').catch((e) => {
      if (!['process-exit', 'pipe'].includes(e?.code)) throw e;
    });
    return {
      metadata: {
        ...(requireLinuxSandbox && { chromiumSandbox: true }),
        ok: true,
        stage: 'screenshot',
        source: runtime.source,
        version,
        bytes: png.length,
        width,
        height,
      },
      png,
    };
  } finally {
    await close(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function browserPreflight(runtime, options) {
  const { metadata } = await captureFixture(runtime, options, { width: 256, height: 128, html: fixture });
  return metadata;
}

// Internal synthetic renderer only. No raw HTML, URL, path, or dimensions accepted.
export async function renderBuiltInScreenshot(runtime, options, scenarioId, viewport) {
  const size = viewport === 'desktop' ? [1440, 900] : viewport === 'mobile' ? [390, 844] : null;
  const label = scenarioId === 'fixture.home' ? 'Home' : scenarioId === 'fixture.tasks' ? 'Tasks' : null;
  if (!size || !label) throw new TypeError('Invalid built-in screenshot target');
  const html = `<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>OCW browser preflight</title><style>body{margin:0;display:grid;grid-template-columns:1fr 1fr;height:100vh;background:#2070d0}main{background:#d02030}h1{margin:5rem 1rem;color:white;font:2rem sans-serif}</style><main><h1>${label}</h1></main>`;
  return captureFixture(runtime, options, { width: size[0], height: size[1], html });
}

// Called by the trusted fixture coordinator only. Both targets are fixed here and in the reviewed manifest.
export async function renderReviewedScreenshot(runtime, options, scenarioId, internalPort) {
  const target =
    scenarioId === 'freellmapi-mobile'
      ? { width: 390, height: 844, path: '/dev/freellmapi', text: 'Состояние и квота' }
      : scenarioId === 'worker-dashboard'
        ? { width: 1440, height: 900, path: '/dev', text: 'Состояние и управление' }
        : null;
  if (!target || !Number.isInteger(internalPort) || internalPort < 1024 || internalPort > 65535)
    throw new TypeError('Invalid reviewed screenshot target');
  return captureFixture(runtime, options, {
    width: target.width,
    height: target.height,
    reviewed: {
      url: `http://127.0.0.1:${internalPort}${target.path}`,
      selector: `[data-ocw-fixture="${scenarioId}"]`,
      text: target.text,
    },
  });
}

async function main() {
  if (process.argv.length !== 2)
    throw new BrowserPreflightError('usage', 'usage', 'Browser preflight не принимает аргументы.');
  const result = await browserPreflight(await resolveBrowser());
  console.log(JSON.stringify(result));
}

function invokedDirectly() {
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (invokedDirectly())
  main().catch((e) => {
    const failure =
      e instanceof BrowserPreflightError
        ? e
        : new BrowserPreflightError('launch', 'preflight-failed', 'Не удалось выполнить browser preflight.');
    console.error(JSON.stringify({ ok: false, stage: failure.stage, code: failure.code, message: failure.message }));
    process.exitCode = 1;
  });
