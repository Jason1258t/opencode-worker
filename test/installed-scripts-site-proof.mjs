// Real Site source fixture: no keys, no production URLs invoked, no gitlinks or parent package fallback.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';
import { installedScriptsReadEngine, prepareWorkspaces } from '../workspaces.mjs';
import { readProfile } from '../opencode-session.mjs';
const base = fs.realpathSync(process.argv[2]);
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'site-scripts-proof-')));
const wt = path.join(temp, 'attempt');
let child;
try {
  execFileSync('git', ['-C', base, 'worktree', 'add', '--detach', wt, 'HEAD'], { stdio: 'pipe' });
  const env = { PATH: process.env.PATH, HOME: path.join(temp, 'home') };
  fs.mkdirSync(env.HOME);
  assert.ok(!fs.existsSync(path.join(wt, '.gitmodules')));
  assert.ok(!fs.existsSync(path.join(wt, 'node_modules')));
  console.log(await prepareWorkspaces(base, wt, { env }));
  assert.equal(installedScriptsReadEngine(wt), path.join(wt, 'node_modules/@tfc/scripts/mcp/code-engine.mjs'));
  const config = JSON.parse(fs.readFileSync(path.join(wt, 'opencode.json')));
  const profile = JSON.parse(
    readProfile('tfc-plans', {}, {}, config.mcp.servers['tfc-pack-read'], { installedScripts: true }),
  );
  const server = profile.mcp['tfc-pack-read'];
  // Use only local protocol operations and an empty / pure arithmetic Code Mode fixture.
  child = spawn(server.command[0], server.command.slice(1), {
    cwd: wt,
    env: { ...env, TFC_CODE_ONLY: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = readline.createInterface({ input: child.stdout });
  let errors = '';
  child.stderr.on('data', (data) => {
    errors = (errors + data).slice(-2000);
  });
  let id = 0;
  const request = async (method, params = {}) => {
    const requestId = ++id;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        lines.removeListener('line', listener);
        reject(new Error(`MCP ${method} timeout: ${errors}`));
      }, 15000);
      function listener(line) {
        let response;
        try {
          response = JSON.parse(line);
        } catch {
          return;
        }
        if (response.id !== requestId) return;
        clearTimeout(timer);
        lines.removeListener('line', listener);
        if (response.error) reject(new Error(JSON.stringify(response.error)));
        else resolve(response.result);
      }
      lines.on('line', listener);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    return promise;
  };
  const initialized = await request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(initialized.serverInfo.name, 'tfc-pack-read');
  const catalog = await request('tools/list');
  assert.deepEqual(
    catalog.tools.map((x) => x.name),
    ['code'],
  );
  const result = await request('tools/call', { name: 'code', arguments: { code: 'return 40 + 2' } });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.match(JSON.stringify(result.content), /42/);
  const exited = once(child, 'close');
  child.stdin.end();
  await exited;
  console.log('Exact Site package installed in a real detached worktree; Code Mode-only server returns 42');
} finally {
  child?.kill();
  // This worktree and temp directory were created by this fixture only.
  if (fs.existsSync(wt)) execFileSync('git', ['-C', base, 'worktree', 'remove', '--force', wt], { stdio: 'pipe' });
  fs.rmSync(temp, { recursive: true, force: true });
}
