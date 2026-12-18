#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { browserEnvironment, BrowserPreflightError, resolveBrowser } from './browser-runtime.mjs';

const fixture =
  '<!doctype html><meta charset=utf-8><title>OCW browser preflight</title><style>body{margin:0}div{width:128px;height:128px;background:#d02030}div+div{background:#2070d0;position:absolute;left:128px;top:0}</style><div></div><div></div>';
const loaderError =
  /error while loading shared libraries|library not loaded|cannot open shared object file|symbol lookup error/i;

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
  let active;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => {
    stderr = (stderr + text).slice(-4096);
  });
  const reader = child.stdio[4];
  const writer = child.stdio[3];
  const fail = (code, message, phase = stage) => active?.reject(new BrowserPreflightError(phase, code, message));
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
        if (response.error) fail('protocol', 'Chrome отклонил команду CDP.');
        else active.resolve(response.result);
      } catch {
        fail('invalid-json', 'Chrome вернул некорректное сообщение CDP.');
      }
    }
  });
  const deadline = Date.now() + timeoutMs;
  return async (nextStage, method, params, sessionId) => {
    stage = nextStage;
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

export async function browserPreflight(
  runtime,
  { env = process.env, timeoutMs = 15_000, profileRoot = os.tmpdir() } = {},
) {
  const dir = fs.mkdtempSync(path.join(profileRoot, 'ocw-browser-profile-'));
  let child;
  try {
    child = spawn(
      runtime.binary,
      [
        '--headless=new',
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
        '--host-resolver-rules=MAP * ~NOTFOUND',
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
    await page('cdp', 'Emulation.setDeviceMetricsOverride', {
      width: 256,
      height: 128,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await page('cdp', 'Page.navigate', { url: `data:text/html;base64,${Buffer.from(fixture).toString('base64')}` });
    let ready;
    for (let i = 0; i < 30 && !ready; i++) {
      const state = await page('cdp', 'Runtime.evaluate', {
        expression: `document.title === 'OCW browser preflight' && document.readyState === 'complete'`,
        returnByValue: true,
      });
      ready = state.result?.value === true;
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 30));
    }
    if (!ready)
      throw new BrowserPreflightError('cdp', 'fixture-not-ready', 'Локальная страница не загрузилась в Chrome.');
    const { data } = await page('screenshot', 'Page.captureScreenshot', { format: 'png', fromSurface: true });
    const png = Buffer.from(typeof data === 'string' ? data : '', 'base64');
    if (png.length < 60 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
      throw new BrowserPreflightError('screenshot', 'invalid-png', 'CDP не вернул полноценный PNG.');
    const pixels = await page('screenshot', 'Runtime.evaluate', {
      expression: `(async () => {
        const i = new Image(); i.src = ${JSON.stringify('data:image/png;base64,' + data)}; await i.decode();
        const c = document.createElement('canvas'); c.width = 256; c.height = 128;
        const x = c.getContext('2d'); x.drawImage(i, 0, 0);
        const a = x.getImageData(32,32,1,1).data, b = x.getImageData(192,32,1,1).data;
        return i.width === 256 && i.height === 128 && a[0] > 170 && a[2] < 100 && b[0] < 100 && b[2] > 150;
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (pixels.result?.value !== true)
      throw new BrowserPreflightError(
        'screenshot',
        'blank-or-wrong-png',
        'PNG не содержит ожидаемые цвета локальной страницы.',
      );
    await call('cdp', 'Target.closeTarget', { targetId });
    // Browser.close normally acknowledges and then shuts down; a close racing its response is also success.
    await call('cdp', 'Browser.close').catch((e) => {
      if (!['process-exit', 'pipe'].includes(e?.code)) throw e;
    });
    return {
      ok: true,
      stage: 'screenshot',
      source: runtime.source,
      version,
      bytes: png.length,
      width: 256,
      height: 128,
    };
  } finally {
    await close(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && args[0] !== '--shots')
    throw new BrowserPreflightError('usage', 'usage', 'Используйте без аргументов или --shots <аргументы shots.mjs>.');
  const runtime = await resolveBrowser();
  const result = await browserPreflight(runtime);
  console.log(JSON.stringify(result));
  if (args[0] !== '--shots') return;
  const script = path.resolve('scripts/ui/shots.mjs');
  if (!fs.existsSync(script)) {
    console.error('Browser preflight пройден; scripts/ui/shots.mjs не найден в этом проекте.');
    process.exitCode = 2;
    return;
  }
  // Это явно запрошенная браузерная приёмка, не аппаратный preflight: сохраняем её исходное окружение и код выхода.
  const child = spawn(process.execPath, [fs.realpathSync(script), ...args.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, CHROME_PATH: runtime.binary, LD_LIBRARY_PATH: runtime.libraryPath },
  });
  child.once('error', () => {
    console.error('Browser preflight пройден; не удалось запустить scripts/ui/shots.mjs.');
    process.exitCode = 2;
  });
  child.once('close', (code) => {
    process.exitCode = code ?? 2;
  });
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
