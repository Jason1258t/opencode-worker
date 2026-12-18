import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { git, run } from '../process.mjs';
import { Executor } from '../executor.mjs';
import { makePilotWorkspace } from '../pilot-workspace.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-local-prep-'));
const repo = path.join(root, 'registered-project');
const attemptDir = path.join(root, 'attempt');
const doc = 'docs/approved.md';
const committed = 'Committed synthetic text only\n';
const devId = 71002;
const requests = [];
const tracker = http.createServer(async (req, res) => {
  const raw = await Array.fromAsync(req);
  requests.push({ path: req.url, method: req.method, input: raw.length ? JSON.parse(raw.join('')) : null });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ task: { id: devId, queueGeneration: 2, checklist: [] } }));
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
      id: 'fixture-queue-id',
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
      model: 'freellmapi/auto:fixture-named-chain',
      freellmapiUrl: 'http://127.0.0.1:5000',
      provider: 'freellmapi',
      environmentFile,
      opencode: fake,
      freellmapiPilotDevIds: [71001, devId],
      freellmapiModelAllowlist: ['auto:fixture-named-chain'],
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
  assert.deepEqual(claim.input.queueClaim, { id: 'fixture-queue-id', generation: 2 });
  assert.equal(Object.hasOwn(claim.input, 'branch'), false);
  await assert.rejects(fs.stat(remoteMarker), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(review, '.env.local')), { code: 'ENOENT' });
  await assert.rejects(makePilotWorkspace({ repository: path.join(repo, 'docs'), root: attemptDir, files: [doc] }));
  await fs.writeFile(path.join(repo, '.git/objects/info/alternates'), path.join(root, 'other-objects') + '\n');
  await assert.rejects(makePilotWorkspace({ repository: repo, root: attemptDir, files: [doc] }), /alternates/);
  await fs.unlink(path.join(repo, '.git/objects/info/alternates'));
  assert.deepEqual(await snapshots(), before);
  console.log(
    'PASS real runner reached isolated OpenCode with pinned committed docs; dirty clone and unreachable origin untouched',
  );
} finally {
  await new Promise((ok) => tracker.close(ok));
  await fs.rm(root, { recursive: true, force: true });
}
