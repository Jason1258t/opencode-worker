import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserEnvironment, resolveBrowser } from '../browser-runtime.mjs';
import { browserPreflight } from '../browser-preflight.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-test-browser-'));
const env = { HOME: tmp, PATH: path.join(tmp, 'missing-bin') };
const expected = (stage, code) => (error) => error.stage === stage && error.code === code;
const target = (binary) => ({ binary, source: 'fixture' });
const launcher = (name, body) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  return file;
};
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

try {
  const cli = path.join(tmp, 'browser-cli-alias.mjs');
  fs.symlinkSync(fileURLToPath(new URL('../browser-preflight.mjs', import.meta.url)), cli);
  const alias = spawnSync(process.execPath, [cli], {
    env: { ...env, CHROME_PATH: '/ocw-nonexistent-browser-fixture' },
    encoding: 'utf8',
  });
  assert.equal(alias.status, 1);
  assert.equal(JSON.parse(alias.stderr).code, 'invalid-chrome-path');
  await assert.rejects(resolveBrowser(env, []), expected('discovery', 'not-found'));
  await assert.rejects(
    resolveBrowser({ ...env, CHROME_PATH: 'chromium' }, []),
    expected('discovery', 'invalid-chrome-path'),
  );
  const fake = launcher('not-a-browser', "printf 'Google Chrome 133.0.0.0\\n'; exit 0");
  assert.equal((await resolveBrowser({ ...env, CHROME_PATH: fake }, [])).binary, fake);
  await assert.rejects(browserPreflight(target(fake), { env, profileRoot: tmp }), expected('launch', 'process-exit'));

  const noLoader = path.join(tmp, 'bad-loader');
  fs.writeFileSync(noLoader, '#!/nonexistent-ocw-loader\n', { mode: 0o700 });
  await assert.rejects(
    browserPreflight(target(noLoader), { env, profileRoot: tmp }),
    expected('loader', 'missing-loader'),
  );

  let missingLibrary = launcher(
    'missing-library',
    "printf '%s\\n' 'error while loading shared libraries: libasound.so.2: cannot open shared object file' >&2; exit 127",
  );
  if (process.platform === 'linux' && spawnSync('cc', ['--version']).status === 0) {
    fs.writeFileSync(path.join(tmp, 'lib.c'), 'int ocw_fixture(void){return 0;}');
    fs.writeFileSync(path.join(tmp, 'main.c'), 'extern int ocw_fixture(void); int main(void){return ocw_fixture();}');
    const compile = (args) => {
      const result = spawnSync('cc', args, { cwd: tmp, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    compile(['-shared', '-fPIC', 'lib.c', '-o', 'libocw-fixture.so']);
    compile(['main.c', '-L.', '-locw-fixture', '-Wl,-rpath,$ORIGIN', '-o', 'loader-fixture']);
    fs.unlinkSync(path.join(tmp, 'libocw-fixture.so'));
    missingLibrary = path.join(tmp, 'loader-fixture');
  }
  await assert.rejects(
    browserPreflight(target(missingLibrary), { env, profileRoot: tmp }),
    expected('loader', 'missing-library'),
  );

  const hung = launcher('hangs-before-cdp', `exec ${JSON.stringify(process.execPath)} -e 'setInterval(()=>{},1000)'`);
  await assert.rejects(
    browserPreflight(target(hung), { env, timeoutMs: 200, profileRoot: tmp }),
    expected('launch', 'startup-timeout'),
  );
  const runtime = { libraryPath: '/fixture/lib' };
  const clean = browserEnvironment(
    { ...env, TFC_PACK_TOKEN: 'synthetic secret', GOOGLE_APPLICATION_CREDENTIALS: '/secret' },
    runtime,
  );
  assert.deepEqual(clean, { ...env, LD_LIBRARY_PATH: '/fixture/lib' });

  const fakeManifest = path.join(tmp, 'manifest.json');
  fs.writeFileSync(fakeManifest, '{}');
  await assert.rejects(
    resolveBrowser({ ...env, OCW_BROWSER_MANIFEST: fakeManifest }),
    expected('runtime', 'runtime-temporary'),
  );

  // A managed candidate is staged by the operator in stable user storage, never in the per-attempt profile.
  const stable = fs.mkdtempSync(path.join(os.homedir(), '.ocw-browser-fixture-'));
  try {
    const binary = path.join(stable, 'chrome-fixture');
    fs.copyFileSync(fake, binary);
    const manifestFile = path.join(stable, 'manifest.json');
    const manifest = {
      schema: 1,
      version: '133.0.0.0',
      browser: { file: 'chrome-fixture', sha256: hash(binary) },
      libraryDirs: [],
      libraries: [],
    };
    if (process.platform === 'linux') {
      fs.mkdirSync(path.join(stable, 'lib'));
      const lib = path.join(stable, 'lib', 'libfixture.so');
      fs.writeFileSync(lib, 'synthetic dependency');
      manifest.libraryDirs.push('lib');
      manifest.libraries.push({ file: 'lib/libfixture.so', sha256: hash(lib) });
    }
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    const managedEnv = { ...env, OCW_BROWSER_MANIFEST: manifestFile };
    const installed = await resolveBrowser(managedEnv);
    assert.equal(installed.version, '133.0.0.0');
    assert.equal(installed.source, 'managed');
    if (process.platform === 'linux') {
      fs.writeFileSync(path.join(stable, 'lib', 'unverified.so'), '');
      await assert.rejects(resolveBrowser(managedEnv), expected('runtime', 'manifest-library'));
      fs.unlinkSync(path.join(stable, 'lib', 'unverified.so'));
    }
    fs.writeFileSync(binary, 'tampered');
    await assert.rejects(resolveBrowser(managedEnv), expected('runtime', 'runtime-integrity'));
  } finally {
    fs.rmSync(stable, { recursive: true, force: true });
  }
  assert.ok(!fs.readdirSync(tmp).some((file) => file.startsWith('ocw-browser-profile-')));
  console.log(
    'browser preflight: wrong PATH, override, false positive, loader/library, timeout, cleanup, manifest and env isolation OK',
  );

  // The wrapper/auth contract is independent of real-browser cold-start variability.
  const fakeCdp = path.join(tmp, 'fake-cdp.mjs');
  fs.writeFileSync(
    fakeCdp,
    `
    import fs from 'node:fs';
    if (process.argv.includes('--version')) { console.log('Google Chrome 133.0.0.0'); process.exit(0); }
    let pending = '';
    fs.createReadStream(null, { fd: 3, encoding: 'utf8' }).on('data', (text) => {
      pending += text;
      for (let i; (i = pending.indexOf('\\0')) >= 0;) {
        const { id, method } = JSON.parse(pending.slice(0, i));
        pending = pending.slice(i + 1);
        const png = Buffer.alloc(80);
        Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
        const result = {
          'Browser.getVersion': { product: 'HeadlessChrome/133.0.0.0' },
          'Target.createTarget': { targetId: 'target-fixture' },
          'Target.attachToTarget': { sessionId: 'session-fixture' },
          'Page.captureScreenshot': { data: png.toString('base64') },
          'Runtime.evaluate': { result: { value: true } },
        }[method] ?? {};
        fs.writeSync(4, JSON.stringify({ id, result }) + '\\0');
        if (method === 'Browser.close') process.exit(0);
      }
    });
  `,
  );
  const wrapperBrowser = launcher(
    'fake-browser-with-cdp',
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeCdp)} "$@"`,
  );
  const script = path.join(tmp, 'scripts', 'ui', 'shots.mjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(
    script,
    "if (!process.env.CHROME_PATH) process.exit(44); console.error('Firebase/App Check fixture'); process.exit(23);",
  );
  const invoked = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../browser-preflight.mjs', import.meta.url)), '--shots', 'fixture'],
    {
      env: { ...env, CHROME_PATH: wrapperBrowser },
      cwd: tmp,
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  assert.equal(invoked.status, 23, invoked.stderr);
  assert.equal(JSON.parse(invoked.stdout).ok, true);
  assert.match(invoked.stderr, /Firebase\/App Check fixture/);
  console.log('shots wrapper: deterministic CDP preflight does not reclassify downstream auth failure');

  if (process.env.OCW_TEST_BROWSER_REAL === '1') {
    const runtime = await resolveBrowser();
    // CI runners can occasionally be slow to launch the extra real Chrome process.
    // Retry once only for a launch timeout, with fresh cleanup/profile; never skip or relax the real pixel assertion.
    const real = () => browserPreflight(runtime, { timeoutMs: 30_000 });
    let result;
    try {
      result = await real();
    } catch (error) {
      if (!expected('launch', 'startup-timeout')(error)) throw error;
      console.warn('real Chromium: initial startup timed out; retrying once with a fresh profile');
      result = await real();
    }
    assert.ok(result.ok && result.width === 256 && result.height === 128 && result.bytes > 60);
    console.log(`real Chromium/CDP/PNG: ${result.version}, ${result.bytes} B, pixel fixture passed`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
