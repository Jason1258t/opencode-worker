import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '../process.mjs';
import { installedScriptsPin, installedScriptsReadEngine, prepareWorkspaces } from '../workspaces.mjs';
import { readProfile } from '../opencode-session.mjs';
const version = '0.2.1';
const spec = `https://github.com/Jason1258t/tfc-scripts/releases/download/v${version}/tfc-scripts-${version}.tgz`;
function write(root, file, value) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
}
function manifest(root, resolved = spec) {
  const dependencies = { '@tfc/scripts': spec };
  write(root, 'package.json', { dependencies });
  write(root, 'package-lock.json', {
    packages: { '': { dependencies }, 'node_modules/@tfc/scripts': { version, resolved, integrity: 'sha512-YWJj' } },
  });
}
function installed(root) {
  write(root, 'node_modules/@tfc/scripts/package.json', { name: '@tfc/scripts', version });
  write(root, 'node_modules/@tfc/scripts/mcp/code-engine.mjs', '');
  write(root, 'node_modules/quickjs-emscripten/package.json', { name: 'quickjs-emscripten', main: './index.js' });
  write(root, 'node_modules/quickjs-emscripten/index.js', '');
}
test('Installed Scripts uses the exact attempt lock and physical npm ci; legacy helper untouched', async (t) => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'installed-scripts-')));
  const repo = path.join(fixture, 'main');
  const wt = path.join(repo, 'attempt');
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  write(repo, 'scripts/worktree-workspaces.mjs', "throw new Error('legacy helper must not run');");
  installed(repo);
  manifest(wt);
  const before = run.getImplementation();
  let calls = 0;
  t.after(() => run.setImplementation(before));
  run.setImplementation(async (command, args, options) => {
    calls++;
    assert.equal(command, 'npm');
    assert.deepEqual(args, ['ci', '--ignore-scripts', '--no-audit', '--no-fund']);
    assert.equal(options.cwd, wt);
    installed(wt);
  });
  assert.equal(installedScriptsPin(wt).version, version);
  assert.throws(() => installedScriptsReadEngine(wt)); // cannot inherit main's install
  assert.match(await prepareWorkspaces(repo, wt), /0\.2\.1/);
  assert.equal(calls, 1);
  assert.equal(installedScriptsReadEngine(wt), path.join(wt, 'node_modules/@tfc/scripts/mcp/code-engine.mjs'));
  const server = { type: 'local', command: ['node', 'scripts/run.mjs', 'mcp/server-read.mjs'], environment: {} };
  assert.equal(readProfile('tfc-plans', {}, {}, server), null);
  const c = JSON.parse(readProfile('tfc-plans', {}, {}, server, { installedScripts: true }));
  assert.deepEqual(c.mcp['tfc-pack-read'].command, server.command);
  assert.equal(c.mcp['tfc-pack-read'].environment.TFC_CODE_ONLY, '1');
  assert.equal(
    readProfile(
      'tfc-plans',
      {},
      {},
      { ...server, command: ['node', 'scripts/run.mjs', 'mcp/server-write.mjs'] },
      { installedScripts: true },
    ),
    null,
  );
  fs.rmSync(path.join(wt, 'node_modules'), { recursive: true });
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(wt, 'node_modules'));
  await assert.rejects(prepareWorkspaces(repo, wt), /Внешняя ссылка/);
  assert.equal(calls, 1);
  assert.throws(() => installedScriptsReadEngine(wt), /Внешняя ссылка/);
  assert.ok(fs.existsSync(path.join(repo, 'node_modules/@tfc/scripts/mcp/code-engine.mjs')));
  manifest(wt, 'https://example.invalid/scripts.tgz');
  await assert.rejects(prepareWorkspaces(repo, wt), /lockfile/);
  assert.equal(calls, 1);
});
