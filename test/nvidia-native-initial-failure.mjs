import { Worker } from '../worker.mjs';
import { modelTiers } from '../model-tiers.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
const binary = process.env.OPENCODE_TEST_BIN;
if (!binary || !path.isAbsolute(binary)) throw new Error('OPENCODE_TEST_BIN must use trusted absolute native OpenCode');
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw-nvidia-native-failure-'));
const repo = path.join(temp, 'checkout');
const remote = path.join(temp, 'remote.git');
const attemptDir = path.join(temp, 'attempt');
const worktree = path.join(temp, 'worktree');
const home = path.join(temp, 'home');
const modelId = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const envFile = path.join(temp, 'worker.env');
const calls = [];
const provider = http.createServer(async (req, res) => {
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/chat/completions');
  const body = JSON.parse((await Array.fromAsync(req)).map(String).join(''));
  assert.equal(body.model, modelId);
  let progress;
  try {
    progress = JSON.parse(await fs.readFile(path.join(attemptDir, 'progress.json'), 'utf8'));
  } catch {}
  let marker = false;
  try {
    await fs.access(path.join(attemptDir, 'agent-started'));
    marker = true;
  } catch {}
  const status = calls.filter((c) => c.kind === 'provider').length === 0 ? 503 : 400;
  calls.push({ kind: 'provider', status, sessionId: progress?.sessionId ?? null, agentStartedMarker: marker });
  res.writeHead(status, { 'Content-Type': 'application/json', 'Retry-After': '0' }).end(
    JSON.stringify({
      error: {
        message: status === 503 ? 'Synthetic initial capacity failure' : 'Synthetic terminal request refusal',
        type: 'fixture',
      },
    }),
  );
});
const tracker = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer fixture-tracker-credential');
  assert.match(req.url, /^\/dev\/tasks\/42(?:\/start|\?notes=20)?$/);
  if (req.method === 'POST') {
    calls.push({ kind: 'tracker-start' });
    await Array.fromAsync(req);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({
      task: {
        id: 42,
        project: 'demo',
        status: 'queued',
        queueGeneration: 7,
        checklist: [],
        title: 'Public fixture',
        body: 'Read only',
      },
      notes: [],
    }),
  );
});
const listen = async (s) => {
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  return 'http://127.0.0.1:' + s.address().port;
};
const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, ...args], {
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: 'pipe',
  });
try {
  const inferURL = await listen(provider),
    trackingURL = await listen(tracker);
  await fs.mkdir(repo);
  await fs.mkdir(attemptDir);
  await fs.mkdir(path.join(home, '.config/opencode'), { recursive: true });
  git(temp, 'init', '--bare', '--initial-branch=main', remote);
  git(repo, 'init', '--initial-branch=main');
  await fs.writeFile(path.join(repo, 'README.md'), 'Public synthetic fixture only.');
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Initial fixture');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-u', 'origin', 'main');
  await fs.writeFile(
    path.join(home, '.config/opencode/opencode.json'),
    JSON.stringify({
      providers: {
        nvidia: {
          package: '@opencode/ai/providers/openai-compatible',
          env: ['NVIDIA_API_KEY'],
          name: 'NVIDIA fixture',
          settings: { baseURL: inferURL + '/v1' },
          models: { [modelId]: { name: 'Synthetic fixture' } },
        },
      },
      permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    }),
  );
  await fs.writeFile(
    envFile,
    'NVIDIA_API_KEY=fixture-inference-key-only\nTFC_PACK_URL=' +
      trackingURL +
      '\nTFC_PACK_TOKEN=fixture-tracker-credential\n',
  );
  const fakeStarts = [];
  const notices = [];
  const worker = new Worker(
    {
      stateDir: path.join(temp, 'state'),
      agentHome: home,
      agentName: 'fixture',
      projects: { demo: { repo } },
      modelSource: 'auto',
      modelTier: 'S',
      model: 'nvidia/' + modelId,
      modelChatUrl: inferURL + '/v1/chat/completions',
      maxAttempts: 4,
      retryBaseMs: 0,
      retryMaxMs: 0,
      pollMs: 25,
    },
    {
      async inspect() {
        return { LoadState: 'loaded', ActiveState: 'failed', SubState: 'failed', MainPID: 0, Result: 'exit-code' };
      },
      async start(row, run) {
        fakeStarts.push({ row, run, input: JSON.parse(await fs.readFile(path.join(run.dir, 'input.json'), 'utf8')) });
      },
    },
    null,
    {
      async note(id, message) {
        notices.push([id, message]);
      },
    },
  );
  worker.workspaceHygiene = async () => null;
  worker.networkUp = async () => true;
  const row = worker.store.add('demo', 'Dev-задача #42');
  const attempt = {
    dir: attemptDir,
    number: 1,
    startedAt: Date.now(),
    unit: 'fixture-native.service',
    activeMs: 0,
    worktree,
    branch: 'fixture-failure',
    provider: 'nvidia',
    executorId: 'main',
    model: 'nvidia/' + modelId,
  };
  const task = {
    id: row.id,
    devId: 42,
    project: 'demo',
    queueGeneration: 7,
    text: 'Public synthetic only.',
    attempts: [attempt],
  };
  const input = {
    task,
    attempt,
    project: { repo, profile: 'preparation' },
    config: {
      provider: 'nvidia',
      agentHome: home,
      agentName: 'OCWorker',
      model: attempt.model,
      environmentFile: envFile,
      opencode: binary,
      childIdleTimeoutMs: 12000,
      retryBaseMs: 0,
      retryMaxMs: 0,
      trackerCommand: [process.execPath, '--version'],
    },
    recordedWorktrees: [],
  };
  const inputPath = path.join(attemptDir, 'input.json');
  await fs.writeFile(inputPath, JSON.stringify(input));
  const child = spawn(process.execPath, ['runner.mjs', inputPath], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local/share'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const timer = setTimeout(() => child.kill('SIGKILL'), 35000);
  const exit = await new Promise((ok) => child.on('close', (code, signal) => ok({ code, signal })));
  clearTimeout(timer);
  let result;
  try {
    result = JSON.parse(await fs.readFile(path.join(attemptDir, 'result.json'), 'utf8'));
  } catch {}
  if (!calls.some((c) => c.kind === 'provider'))
    throw new Error(JSON.stringify({ exit, result, calls, output: output.slice(-2200) }));
  const first = calls.find((c) => c.kind === 'provider');
  assert.equal(first.status, 503);
  assert.equal(first.agentStartedMarker, true);
  assert.ok(first.sessionId);
  assert.equal(calls[0].kind, 'tracker-start');
  assert.equal(result?.ok, false);
  assert.equal(result.agentStarted, true);
  assert.equal(result.toolUsed, false);
  assert.equal(result.sessionId, first.sessionId);
  assert.equal(result.result.trim(), '');
  assert.equal(result.nvidiaNativeTransient?.status, 503);
  assert.equal(result.nvidiaNativeTransient.model, attempt.model);
  assert.equal(result.nvidiaNativeTransient.sessionId, result.sessionId);
  const running = worker.store.update(row.id, { status: 'running', slot: 0, queueGeneration: 7, attempts: [attempt] });
  await worker.reconcile(running);
  const old = worker.store.get(row.id);
  assert.equal(worker.store.nvidiaRouteFaults()[0]?.model, attempt.model);
  assert.equal(old.status, 'failed');
  assert.equal(old.attempts.length, 1);
  assert.equal(old.attempts[0].model, attempt.model);
  assert.equal(old.recovery, null);
  assert.equal(old.nvidiaFailover, null);
  const next = worker.store.add('demo', 'Dev-задача #43');
  await worker.launch(next);
  assert.equal(worker.store.get(next.id).status, 'blocked');
  assert.equal(fakeStarts.length, 0);
  const backupId = modelTiers.S[1];
  worker.availability.records = [
    {
      id: backupId,
      provider: 'nvidia',
      tier: 'S',
      status: 'available',
      offered: ['nvidia'],
      checkedAt: Date.now() - 1,
    },
  ];
  await worker.launch(next, 'freellmapi');
  assert.equal(fakeStarts.length, 0);
  await worker.launch(next, 'nvidia');
  assert.equal(fakeStarts.length, 1);
  const launched = fakeStarts[0];
  assert.equal(launched.run.number, 1);
  assert.equal(launched.run.model, 'nvidia/' + backupId);
  assert.equal(launched.input.config.model, 'nvidia/' + backupId);
  assert.equal(launched.run.recovery, undefined);
  assert.ok(notices.some(([id, body]) => id === 43 && body.includes('Резерв NVIDIA того же тира')));
  assert.equal(worker.store.get(row.id).attempts.length, 1);
  assert.match(await fs.readFile(path.join(launched.run.dir, 'journal.jsonl'), 'utf8'), /same-tier-new-admission/);
  worker.store.close();

  console.log(
    JSON.stringify({
      exit,
      trackerStarts: calls.filter((c) => c.kind === 'tracker-start').length,
      providerStatuses: calls.filter((c) => c.kind === 'provider').map((c) => c.status),
      firstRequestHadSession: !!first.sessionId,
      firstRequestHadAgentStartedMarker: first.agentStartedMarker,
      finalHadSession: !!result.sessionId,
      finalAgentStarted: result.agentStarted,
      finalToolUsed: result.toolUsed,
      finalStatus: result.network?.status,
      trustedNative503: result.nvidiaNativeTransient?.status,
      followingUntouchedTaskUsedReserve: fakeStarts.length === 1 && launched.run.model === 'nvidia/' + backupId,
      finalResumeable: result.resumeable,
    }),
  );
} finally {
  provider.close();
  tracker.close();
  if (process.env.OCW_KEEP_FAILURE_FIXTURE) console.log(temp);
  else await fs.rm(temp, { recursive: true, force: true });
}
