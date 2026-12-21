import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { git, run } from '../process.mjs';
import { Executor } from '../executor.mjs';
import { loadConfig } from '../config.mjs';
import { makePilotWorkspace } from '../pilot-workspace.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-local-prep-'));
const repo = path.join(root, 'registered-project');
const attemptDir = path.join(root, 'attempt');
const doc = 'docs/approved.md';
const committed = 'Committed synthetic text only\n';
const devId = 71002;
const nativeId = process.env.OCW_NATIVE_FIXTURE_PILOT_ID;
if (nativeId !== undefined) assert.match(nativeId, /^([1-4])\1{31}$/);
const fixtureQueueId = nativeId ?? 'fixture-queue-id';
const requests = [];
const tracker = http.createServer(async (req, res) => {
  const raw = await Array.fromAsync(req);
  requests.push({ path: req.url, method: req.method, input: raw.length ? JSON.parse(raw.join('')) : null });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ task: { id: devId, status: 'doing', queueGeneration: 2, checklist: [] } }));
});
await new Promise((ok) => tracker.listen(0, '127.0.0.1', ok));
try {
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await fs.mkdir(attemptDir);
  await fs.writeFile(path.join(repo, doc), committed);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'add', '.');
  await git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Initial docs',
  );
  const head = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
  await git(repo, 'update-index', '--add', '--cacheinfo', `160000,${head},unrelated-gitlink`);
  await fs.writeFile(path.join(repo, doc), 'DIRTY TRACKED TEXT MUST NOT LEAVE THE CLONE\n');
  await fs.writeFile(path.join(repo, '.env.local'), 'SYNTHETIC_SECRET_MUST_NOT_LEAVE_THE_CLONE');
  await git(repo, 'remote', 'add', 'origin', 'fixture-refuse::fixture-unreachable');
  // The fake transport makes accidental network access mechanically observable without contacting any host.
  const remoteMarker = path.join(root, 'remote-touched');
  const remote = path.join(root, 'git-remote-fixture-refuse');
  await fs.writeFile(remote, `#!/bin/sh\ntouch '${remoteMarker}'\nexit 99\n`, { mode: 0o700 });
  const snapshots = async () =>
    Promise.all([
      git(repo, 'status', '--porcelain=v1', '-z').then((x) => x.stdout),
      git(repo, 'show-ref').then((x) => x.stdout),
      git(repo, 'worktree', 'list', '--porcelain').then((x) => x.stdout),
      fs.readFile(path.join(repo, '.git/index')),
      fs.readFile(path.join(repo, doc)),
    ]);
  const before = await snapshots();
  const fake = path.join(root, 'opencode-checkpoint');
  await fs.writeFile(
    fake,
    `#!/bin/sh\n[ -z "$TFC_PACK_TOKEN" ] || exit 98\npwd > '${path.join(root, 'model-cwd')}'\nexit 17\n`,
    { mode: 0o700 },
  );
  const agentHome = path.join(root, 'unused-agent-home');
  const environmentFile = path.join(root, 'worker.env');
  await fs.writeFile(
    environmentFile,
    `FREELLMAPI_API_KEY=synthetic-fixture-key\nTFC_PACK_TOKEN=synthetic-tracker-key\nTFC_PACK_URL=http://127.0.0.1:${tracker.address().port}\n`,
    { mode: 0o600 },
  );
  const input = {
    task: {
      id: fixtureQueueId,
      devId,
      project: 'fixture-site',
      queueGeneration: 2,
      attempts: [{ number: 1 }],
      text: 'SYNTHETIC PRIVATE TRACKER BODY',
    },
    attempt: { dir: attemptDir, number: 1, pilot: true, worktree: null, branch: null },
    project: { repo },
    config: {
      agentHome,
      agentName: 'ocworker',
      model: 'freellmapi/auto:ocworker-free',
      freellmapiUrl: 'http://127.0.0.1:5000',
      provider: 'freellmapi',
      environmentFile,
      opencode: fake,
      freellmapiPilotDevIds: [71001, devId],
      freellmapiModelAllowlist: ['auto:ocworker-free'],
      freellmapiPilotFiles: {
        [devId]: { project: 'fixture-site', files: [doc], prompt: 'Review the synthetic text only.' },
      },
    },
  };
  const systemd = [];
  const originalRun = run.getImplementation();
  run.setImplementation(async (command, args) => {
    systemd.push({ command, args });
    return { stdout: '', code: 0 };
  });
  try {
    const executor = new Executor({ agentHome, stateDir: root, file: path.join(root, 'config', 'worker.json') });
    await executor.start(input.task, { ...input.attempt, unit: 'fixture.service' }, input.project);
    await executor.start(input.task, { ...input.attempt, unit: 'fixture-normal.service', pilot: false }, input.project);
  } finally {
    run.setImplementation(originalRun);
  }
  assert.equal(systemd[0].command, 'systemd-run');
  assert.ok(systemd[0].args.includes(`--property=ReadOnlyPaths=${repo}`));
  assert.ok(systemd[0].args.includes(`--property=ReadWritePaths=${attemptDir}`));
  assert.ok(systemd[0].args.includes(`--working-directory=${attemptDir}`));
  assert.ok(systemd[1].args.includes(`--property=ReadWritePaths=${repo} ${attemptDir} ${agentHome}`));
  assert.ok(systemd[1].args.includes(`--working-directory=${repo}`));
  const inputPath = path.join(attemptDir, 'input.json');
  await fs.writeFile(inputPath, JSON.stringify(input));
  const child = spawn(process.execPath, [new URL('../runner.mjs', import.meta.url).pathname, inputPath], {
    env: {
      ...process.env,
      PATH: `${root}:${process.env.PATH}`,
      GIT_DIR: path.join(root, 'invalid-git-dir'),
      GIT_OBJECT_DIRECTORY: path.join(root, 'wrong-objects'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  let stderr = '';
  child.stderr.on('data', (x) => (stderr += x));
  child.stdout.resume();
  await new Promise((ok) => child.once('close', ok));
  clearTimeout(timer);
  const review = (
    await fs.readFile(path.join(root, 'model-cwd'), 'utf8').catch(async (error) => {
      const result = await fs.readFile(path.join(attemptDir, 'result.json'), 'utf8').catch(() => '');
      throw new Error(`${error.message}; runner stderr: ${stderr}; result: ${result}`);
    })
  ).trim();
  assert.ok(path.basename(review).startsWith('pilot-review-'), stderr);
  assert.equal(await fs.readFile(path.join(review, doc), 'utf8'), committed);
  assert.equal(await fs.readFile(path.join(attemptDir, 'base.txt'), 'utf8'), head);
  const prompt = await fs.readFile(path.join(attemptDir, 'prompt.txt'), 'utf8');
  assert.match(prompt, /Review the synthetic text only/);
  assert.doesNotMatch(prompt, /SYNTHETIC PRIVATE TRACKER BODY/);
  assert.equal(requests.filter((x) => x.method === 'POST').length, 1);
  const claim = requests.find((x) => x.method === 'POST');
  assert.deepEqual(claim.input.queueClaim, { id: fixtureQueueId, generation: 2 });
  assert.equal(Object.hasOwn(claim.input, 'branch'), false);
  await assert.rejects(fs.stat(remoteMarker), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(review, '.env.local')), { code: 'ENOENT' });
  await assert.rejects(makePilotWorkspace({ repository: path.join(repo, 'docs'), root: attemptDir, files: [doc] }));
  await fs.writeFile(path.join(repo, '.git/objects/info/alternates'), path.join(root, 'other-objects') + '\n');
  await assert.rejects(makePilotWorkspace({ repository: repo, root: attemptDir, files: [doc] }), /alternates/);
  await fs.unlink(path.join(repo, '.git/objects/info/alternates'));
  assert.deepEqual(await snapshots(), before);
  const configPath = path.join(root, 'test-config.json');
  const ids = [71001, 71002, 71003, 71004, 71005, 71006];
  const baseConfig = {
    token: 'fixture-only-1234567890123456789012345',
    stateDir: root,
    agentHome,
    environmentFile,
    projects: { 'fixture-site': { repo } },
    freellmapiPilotDevIds: ids.slice(0, 2),
    freellmapiModelAllowlist: ['auto:ocworker-free'],
    freellmapiPilotFiles: Object.fromEntries(
      ids.slice(0, 2).map((id) => [id, input.config.freellmapiPilotFiles[devId]]),
    ),
  };
  async function checkConfig(conf) {
    await fs.writeFile(configPath, JSON.stringify(conf));
    return loadConfig(configPath);
  }
  assert.equal(
    (await checkConfig(baseConfig)).freellmapiPilotContractVersion,
    1,
    'existing two-ID definition still loads',
  );
  const v2 = {
    ...baseConfig,
    freellmapiPilotDevIds: ids,
    freellmapiPilotFiles: Object.fromEntries(
      ids.map((id) => [id, { ...input.config.freellmapiPilotFiles[devId], expectedFile: 'review.md' }]),
    ),
  };
  assert.equal((await checkConfig(v2)).freellmapiPilotContractVersion, 2);
  assert.equal(
    (
      await checkConfig({
        ...baseConfig,
        freellmapiPilotContractVersion: 2,
        freellmapiPilotFiles: Object.fromEntries(ids.slice(0, 2).map((id) => [id, v2.freellmapiPilotFiles[id]])),
      })
    ).freellmapiPilotContractVersion,
    2,
  );
  await assert.rejects(checkConfig({ ...v2, freellmapiPilotContractVersion: 1 }), /freellmapiPilotDevIds/);
  await assert.rejects(checkConfig({ ...v2, freellmapiPilotDevIds: [...ids, 71007] }), /freellmapiPilotDevIds/);
  await assert.rejects(
    checkConfig({ ...v2, freellmapiPilotDevIds: [...ids.slice(0, 5), ids[0]] }),
    /freellmapiPilotDevIds/,
  );
  for (const bad of [undefined, '../review.md', 'a/b.md', 'review.mdx', '.hidden.md', 'docs.md']) {
    await assert.rejects(
      checkConfig({
        ...v2,
        freellmapiPilotFiles: {
          ...v2.freellmapiPilotFiles,
          [devId]: {
            ...v2.freellmapiPilotFiles[devId],
            files: bad === 'docs.md' ? ['docs.md'] : [doc],
            expectedFile: bad,
          },
        },
      }),
      /freellmapiPilotFiles/,
    );
  }
  await assert.rejects(checkConfig({ ...v2, freellmapiModelAllowlist: ['auto:unused'] }), /ocworker-free/);

  const modes = nativeId
    ? ['stdout', 'write']
    : ['stdout', 'write', 'symlink', 'extra', 'blank', 'bad-utf8', 'too-many-lines', 'oversize', 'modified-input'];
  for (const mode of modes) {
    const dir = path.join(root, `case-${mode}`);
    await fs.mkdir(dir);
    const binary = path.join(dir, 'fake-opencode');
    await fs.writeFile(
      binary,
      String.raw`#!${process.execPath}
const fs = require('node:fs');
const http = require('node:http');
const {writeFileSync,symlinkSync} = fs;
const cmd = process.argv[2];
if (Object.keys(process.env).some(k => ['TFC_PACK_TOKEN','GH_TOKEN','NVIDIA_API_KEY'].includes(k))) process.exit(98);
if (cmd === 'serve') {
  const ok = { data: { id: 'ses_fixture', outcome: 'succeeded', time: { idle: Date.now() } } };
  const server = http.createServer((req, res) => {
    if (req.url === '/api/event') {
      res.writeHead(200, {'Content-Type':'text/event-stream'});
      res.write(': heartbeat\n\n');
      return;
    }
    if (req.url.includes('/log?')) {
      res.writeHead(200, {'Content-Type':'text/event-stream'}).end();
      return;
    }
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify(req.url.startsWith('/api/session?') || req.url === '/api/model' ? {data: []} : ok));
  });
  server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: 'http://127.0.0.1:'+server.address().port })));
  process.stdin.on('end', () => { server.closeAllConnections();server.close(); });
  process.stdin.resume();
} else if (cmd === 'run') {
  switch (${JSON.stringify(mode)}) {
    case 'stdout': break;
    case 'symlink': symlinkSync('docs/approved.md', 'review.md'); break;
    case 'blank': writeFileSync('review.md','   '); break;
    case 'bad-utf8': writeFileSync('review.md', Buffer.from([255,254,0])); break;
    case 'too-many-lines': writeFileSync('review.md','line\n'.repeat(201)); break;
    case 'oversize': writeFileSync('review.md','a'.repeat(16385)); break;
    default:
      writeFileSync('review.md','# Fixture review\n');
      if (${JSON.stringify(mode)} === 'extra') writeFileSync('unapproved.md','x');
      if (${JSON.stringify(mode)} === 'modified-input') writeFileSync('docs/approved.md','x');
  }
  console.log(JSON.stringify({type:'text',sessionID:'ses_fixture',part:{text:'I wrote the review'}}));
} else process.exit(97);
`,
      { mode: 0o700 },
    );
    const data = structuredClone(input);
    data.attempt.dir = dir;
    data.config.opencode = binary;
    data.config.freellmapiPilotContractVersion = 2;
    data.config.freellmapiPilotFiles[devId].expectedFile = 'review.md';
    const file = path.join(dir, 'input.json');
    await fs.writeFile(file, JSON.stringify(data));
    const processFixture = spawn(process.execPath, [new URL('../runner.mjs', import.meta.url).pathname, file], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    processFixture.stderr.on('data', (b) => (err += b));
    const runTimer = setTimeout(() => processFixture.kill('SIGKILL'), 15000);
    const code = await new Promise((ok) => processFixture.once('close', ok));
    clearTimeout(runTimer);
    const result = JSON.parse(
      await fs.readFile(path.join(dir, 'result.json'), 'utf8').catch((error) => {
        throw new Error(`Fixture ${mode} did not write result (exit=${code}, ${error.code}): ${err.slice(-2000)}`);
      }),
    );
    assert.equal(result.provenance.queueId, fixtureQueueId);
    assert.equal(result.provenance.queueGeneration, 2);
    assert.equal(result.provenance.attemptNumber, 1);
    assert.equal(result.agentStarted, true, JSON.stringify({ mode, result, err }));
    if (mode === 'write') {
      assert.equal(code, 0);
      assert.equal(result.ok, true);
      assert.equal(result.pilotArtifact.file, 'review.md');
      assert.equal(result.pilotArtifact.lines, 1);
      assert.match(result.pilotArtifact.sha256, /^[a-f0-9]{64}$/);
      if (nativeId && process.env.OCW_NATIVE_WITNESS_FIXTURE === '1') {
        const dirs = (await fs.readdir(dir)).filter((name) => /^pilot-review-[A-Za-z0-9]+$/.test(name));
        assert.equal(dirs.length, 1);
        await fs.copyFile(path.join(dir, dirs[0], 'review.md'), path.join(process.env.HOME, 'candidate.md'), 1);
      }
    } else {
      assert.equal(code, 1, mode);
      assert.equal(result.ok, false, mode);
      assert.equal(result.pilotArtifactFailed, true, mode);
      assert.equal(result.retryable, false, mode);
      assert.equal(result.resumeable, false, mode);
      assert.equal(result.pilotArtifact, undefined);
    }
  }
  assert.deepEqual(await snapshots(), before);
  console.log(
    nativeId
      ? 'PASS actual runner accepted one valid Markdown file and rejected stdout-only without retry; pinned source unchanged'
      : 'PASS actual runner accepted one valid Markdown file; rejected stdout-only, invalid files and input mutation without retry; pinned source unchanged',
  );
  if (nativeId)
    console.log(
      JSON.stringify({ id: nativeId, actualRunner: true, success: 'verified-artifact', failure: 'no-retry' }),
    );
} finally {
  await new Promise((ok) => tracker.close(ok));
  await fs.rm(root, { recursive: true, force: true });
}
