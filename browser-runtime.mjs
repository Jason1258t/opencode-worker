import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';

export class BrowserPreflightError extends Error {
  constructor(stage, code, message) {
    super(message);
    this.stage = stage;
    this.code = code;
  }
}

const fail = (stage, code, message) => {
  throw new BrowserPreflightError(stage, code, message);
};

const inside = (parent, child) => child.startsWith(parent + path.sep);
const temporary = (file) =>
  [os.tmpdir(), '/tmp', '/var/tmp', '/private/tmp'].some((root) => {
    try {
      return inside(fs.realpathSync(root), file);
    } catch {
      return false;
    }
  });

const executable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

async function verifyHash(file, expected) {
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected))
    fail('runtime', 'manifest-hash', 'Для файла браузера или библиотеки не задан SHA-256.');
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== expected)
    fail('runtime', 'runtime-integrity', 'SHA-256 файла browser runtime не совпадает.');
}

async function managedRuntime(manifestPath) {
  if (!path.isAbsolute(manifestPath)) fail('runtime', 'manifest-path', 'Путь к manifest должен быть абсолютным.');
  try {
    const file = fs.realpathSync(manifestPath);
    if (temporary(file)) fail('runtime', 'runtime-temporary', 'Browser runtime нельзя хранить во временном каталоге.');
    const root = path.dirname(file);
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      manifest.schema !== 1 ||
      typeof manifest.version !== 'string' ||
      !/^\d+\.\d+\.\d+\.\d+$/.test(manifest.version) ||
      !Array.isArray(manifest.libraryDirs) ||
      !Array.isArray(manifest.libraries)
    )
      fail('runtime', 'manifest-schema', 'Некорректная схема browser manifest.');
    const resolve = (relative) => {
      if (typeof relative !== 'string' || path.isAbsolute(relative) || !relative)
        fail('runtime', 'manifest-path', 'Файлы browser runtime задаются относительно manifest.');
      const logical = path.resolve(root, relative);
      const real = fs.realpathSync(logical);
      if (!inside(root, logical) || !inside(root, real))
        fail('runtime', 'manifest-path', 'Файл browser runtime выходит из своего каталога.');
      return logical;
    };
    const binary = resolve(manifest.browser?.file);
    if (!executable(binary)) fail('runtime', 'manifest-binary', 'Бинарник из browser manifest не исполняется.');
    await verifyHash(binary, manifest.browser.sha256);
    const dirs = [...new Set(manifest.libraryDirs.map(resolve))];
    if (dirs.length && process.platform !== 'linux')
      fail('runtime', 'manifest-platform', 'Пользовательские runtime libraries поддерживаются только на Linux.');
    const declared = new Set();
    for (const entry of manifest.libraries) {
      const library = resolve(entry?.file);
      if (!dirs.includes(path.dirname(library)) || !fs.statSync(library).isFile())
        fail('runtime', 'manifest-library', 'Библиотека должна находиться в одном из каталогов libraryDirs.');
      await verifyHash(library, entry.sha256);
      declared.add(library);
    }
    for (const dir of dirs)
      for (const name of fs.readdirSync(dir)) {
        if (!declared.has(path.join(dir, name)))
          fail('runtime', 'manifest-library', 'В каталоге библиотек есть файл без закреплённого SHA-256.');
      }
    return { binary, source: 'managed', version: manifest.version, libraryPath: dirs.join(path.delimiter) };
  } catch (e) {
    if (e instanceof BrowserPreflightError) throw e;
    fail(
      'runtime',
      'manifest-unreadable',
      'Не удалось прочитать manifest или один из закреплённых файлов browser runtime.',
    );
  }
}

const knownBins = (env) => [
  ...(env.HOME
    ? [
        path.join(env.HOME, '.local/bin/google-chrome'),
        path.join(env.HOME, '.local/opt/google-chrome/opt/google/chrome/google-chrome'),
      ]
    : []),
  ...(process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : []),
  ...(process.platform === 'linux'
    ? ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
    : []),
];

export async function resolveBrowser(env = process.env, standardPaths = knownBins(env)) {
  const localManifest = env.HOME && path.join(env.HOME, '.local/share/ocw/browser/current/manifest.json');
  if (env.CHROME_PATH) {
    if (!path.isAbsolute(env.CHROME_PATH) || !executable(env.CHROME_PATH))
      fail('discovery', 'invalid-chrome-path', 'CHROME_PATH должен указывать на доступный абсолютный путь к Chrome.');
    return { binary: env.CHROME_PATH, source: 'override', libraryPath: env.LD_LIBRARY_PATH };
  }
  if (env.OCW_BROWSER_MANIFEST || (localManifest && fs.existsSync(localManifest)))
    return managedRuntime(env.OCW_BROWSER_MANIFEST || localManifest);
  const fromPath = (env.PATH ?? '')
    .split(path.delimiter)
    .filter((directory) => path.isAbsolute(directory))
    .flatMap((directory) =>
      ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome.exe'].map((name) =>
        path.join(directory, name),
      ),
    );
  const binary = [...fromPath, ...standardPaths].find(executable);
  if (!binary) fail('discovery', 'not-found', 'Chrome/Chromium не найден в PATH runner и стандартных каталогах.');
  return { binary, source: 'discovery', libraryPath: env.LD_LIBRARY_PATH };
}

export function browserEnvironment(env, runtime) {
  const clean = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP'])
    if (env[key]) clean[key] = env[key];
  if (runtime.libraryPath) clean.LD_LIBRARY_PATH = runtime.libraryPath;
  return clean;
}
