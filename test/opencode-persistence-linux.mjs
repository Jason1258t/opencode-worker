// Реальный SDK/CLI без prompts и провайдеров на чистом Linux runner.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
const component = fs.realpathSync(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persistence-linux-'));
const home = path.join(root, 'home'),
  project = path.join(root, 'project');
fs.mkdirSync(home);
fs.mkdirSync(project);
const command = path.join(component, 'opencode.mjs');
const env = {
  PATH: process.env.PATH,
  HOME: home,
  XDG_DATA_HOME: home + '/data',
  XDG_CONFIG_HOME: home + '/config',
  XDG_CACHE_HOME: home + '/cache',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_PASSWORD: 'offline-only-lease-not-provider-key',
};
const headers = {
  Authorization: 'Basic ' + Buffer.from('opencode:' + env.OPENCODE_PASSWORD).toString('base64'),
  'Content-Type': 'application/json',
  'x-opencode-directory': encodeURIComponent(project),
};
const children = new Set();
const bounded = async (promise, ms) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Offline proof timeout')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
async function boot(executionEnv = env) {
  const child = spawn(process.execPath, [command, 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd: project,
    env: executionEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  let errors = '';
  child.stderr.on('data', (data) => {
    errors = (errors + data).slice(-2000);
  });
  const lines = readline.createInterface({ input: child.stdout });
  const url = await bounded(
    new Promise((resolve, reject) => {
      lines.on('line', (line) => {
        try {
          const value = JSON.parse(line);
          if (value.url) resolve(value.url);
        } catch {
          /* Служебные строки SDK не являются URL. */
        }
      });
      child.once('exit', (code) => reject(Error('SDK boot failed: ' + code + ' ' + errors)));
    }),
    45000,
  );
  return { child, url };
}
async function request(server, endpoint, options = {}) {
  const reply = await fetch(server.url + endpoint, { headers, signal: AbortSignal.timeout(10000), ...options });
  assert.equal(reply.status, 200, await reply.clone().text());
  return reply;
}
async function stop(server, signal) {
  const ended = once(server.child, 'exit');
  if (signal) server.child.kill(signal);
  else server.child.stdin.end();
  const [code, exitSignal] = await bounded(ended, 15000);
  assert.equal(code, 0);
  assert.equal(exitSignal, null);
  await assert.rejects(fetch(server.url + '/api/info', { signal: AbortSignal.timeout(1000) }));
}
async function assertGone(pid) {
  for (let i = 0; i < 30; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await delay(100);
  }
  assert.fail('Scope оставил процесс ' + pid);
}
try {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid(), 0);
  assert.equal(
    execFileSync(process.execPath, [command, '--version'], { env, encoding: 'utf8' }).trim(),
    'opencode v2.1.4',
  );
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  const auth = JSON.parse(
    execFileSync(process.execPath, [command, 'auth', 'export', '--standalone'], {
      env: {
        ...env,
        HOME: empty,
        XDG_DATA_HOME: empty + '/data',
        XDG_CONFIG_HOME: empty + '/config',
        XDG_CACHE_HOME: empty + '/cache',
      },
      encoding: 'utf8',
      timeout: 20000,
    }),
  );
  assert.deepEqual(auth, []);
  fs.mkdirSync(home + '/config/opencode', { recursive: true });
  fs.writeFileSync(home + '/config/opencode/opencode.json', JSON.stringify({ model: 'fixture/global' }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: project, stdio: 'ignore' });
  fs.writeFileSync(project + '/opencode.json', JSON.stringify({ model: 'fixture/project' }));
  const mcpFile = path.join(root, 'mcp.mjs'),
    pidFile = path.join(root, 'mcp.pid');
  fs.writeFileSync(
    mcpFile,
    `import fs from 'node:fs';import readline from 'node:readline';fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));for await(const line of readline.createInterface({input:process.stdin})){let q;try{q=JSON.parse(line)}catch{continue}fs.appendFileSync(${JSON.stringify(pidFile + '.methods')},q.method+'\\n');if(q.id===undefined)continue;const result=q.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'owned',version:'1'}}:q.method==='tools/list'?{tools:[{name:'read_constant',description:'Read only fixture',inputSchema:{type:'object',properties:{}}}]}:{};console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));}`,
  );
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    model: 'fixture/inline',
    enabled_providers: [],
    permission: { '*': 'deny' },
    mcp: { servers: { fixed: { type: 'local', command: [process.execPath, mcpFile], codemode: false } } },
  });
  const first = await boot();
  assert.equal((await fetch(first.url + '/api/session')).status, 401);
  const config = await (await request(first, '/api/config')).json();
  const models = config.filter((row) => row.type === 'document' && row.info.model).map((row) => row.info.model.model);
  assert.deepEqual(models, ['global', 'project', 'inline']);
  fs.writeFileSync(project + '/read-fixture.txt', 'owned-read-ok');
  assert.equal(
    await (await request(first, '/api/fs/read/' + encodeURIComponent(project + '/read-fixture.txt'))).text(),
    'owned-read-ok',
  );
  const found = await (await request(first, '/api/fs/find?query=read-fixture&type=file')).json();
  assert.ok(JSON.stringify(found).includes('read-fixture.txt'));
  fs.writeFileSync(home + '/config/opencode/opencode.json', JSON.stringify({ model: 'fixture/updatedglobal' }));
  let reload = false;
  for (let i = 0; i < 50; i++) {
    if (JSON.stringify(await (await request(first, '/api/config')).json()).includes('updatedglobal')) {
      reload = true;
      break;
    }
    await delay(100);
  }
  assert.ok(reload);
  let connected = false;
  for (let i = 0; i < 50; i++) {
    const mcp = await (await request(first, '/api/mcp')).json();
    if (mcp.data?.some((row) => row.name === 'fixed' && row.status.status === 'connected')) {
      connected = true;
      break;
    }
    await delay(100);
  }
  assert.ok(connected);
  assert.ok(fs.readFileSync(pidFile + '.methods', 'utf8').includes('tools/list'));
  const pty = await (
    await request(first, '/api/pty', {
      method: 'POST',
      body: JSON.stringify({ command: '/bin/sh', args: ['-c', 'printf native-pty-ok; sleep 60'], cwd: project }),
    })
  ).json();
  const created = await (
    await request(first, '/api/session', {
      method: 'POST',
      body: JSON.stringify({ title: 'No model persistence proof' }),
    })
  ).json();
  const id = created.data.id;
  const endpoint = '/api/experimental/session/' + id + '/log?follow=false';
  const before = await (await request(first, endpoint)).text();
  const events = before
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5)));
  assert.equal(events[0].type, 'session.created');
  assert.equal(events[0].durable.seq, 0);
  assert.equal(events.at(-1).type, 'log.synced');
  const mcpPid = Number(fs.readFileSync(pidFile, 'utf8'));
  await stop(first);
  await assertGone(mcpPid);
  await assertGone(pty.data.pid);
  const second = await boot();
  assert.equal(await (await request(second, endpoint)).text(), before);
  await stop(second, 'SIGTERM');
  const sessions = JSON.parse(
    execFileSync(
      process.execPath,
      [command, 'session', 'list', '--standalone', '--format', 'json', '--max-count', '1000'],
      { env, cwd: project, encoding: 'utf8', timeout: 20000 },
    ),
  );
  assert.equal(sessions.find((row) => row.id === id)?.directory, project);
  const proof = {
    sourceComponent: true,
    linux: true,
    arch: process.arch,
    node: process.version,
    modelCalls: 0,
    authEmpty: true,
    configPrecedence: models,
    configReload: true,
    fileReadFind: true,
    mcpCatalog: true,
    nativePty: true,
    childrenClosed: true,
    eof: true,
    sigterm: true,
    sameSessionAndLog: true,
    cliSameDb: true,
    webUiParity: false,
    toolExecutionParity: false,
  };
  const output = process.env.OCW_PERSISTENCE_PROOF;
  if (output) fs.writeFileSync(output, JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
} finally {
  for (const child of children) child.kill('SIGTERM');
  await Promise.allSettled([...children].map((child) => bounded(once(child, 'exit'), 5000)));
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true });
}
