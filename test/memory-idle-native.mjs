// Только отдельный Linux runner: настоящие Worker, runner, systemd и OpenCode.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from '../worker.mjs';
import { loadConfig } from '../config.mjs';
import { Executor } from '../executor.mjs';
import { openNativeRelay } from './memory-idle-nvidia-relay.mjs';
import { nativeConfig, addNativeTask } from './memory-idle-native-config.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).trim();
const read = (file) => (fs.existsSync(file) ? json(file) : null);

await main();

async function main() {
  assert.equal(process.platform, 'linux', 'Нужен отдельный Linux runner');
  assert.notEqual(process.getuid(), 0, 'Контроллер не запускается от root');
  process.umask(0o077);
  const grantFile = process.argv[2];
  assert.ok(grantFile, 'Укажите защищённый одноразовый допуск оператора');
  const stat = fs.lstatSync(grantFile);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && !(stat.mode & 0o077));
  assert.equal(stat.uid, process.getuid());
  const grant = json(grantFile);
  assert.equal(grant.kind, 'ocw-memory-idle-native-v1');
  assert.equal(grant.uid, process.getuid());
  assert.equal(grant.machineSha256, sha('/etc/machine-id'));
  assert.equal(grant.sourceSha, git(source, 'rev-parse', 'HEAD'));
  assert.equal(git(source, 'status', '--porcelain', '--untracked-files=normal'), '');
  assert.ok(grant.expiresAt > Date.now() && grant.expiresAt < Date.now() + 3600000);
  assert.equal(grant.maxStarts, 2);
  assert.equal(grant.production, false);
  assert.match(grant.model, /^nvidia\/[A-Za-z0-9/_.-]+$/);
  assert.equal(sha(grant.opencode), grant.opencodeSha256);
  assert.equal(execFileSync(grant.opencode, ['--version'], { encoding: 'utf8' }).trim(), grant.opencodeVersion);
  assert.ok(Number.isInteger(grant.timeoutMs) && grant.timeoutMs >= 30000 && grant.timeoutMs <= 300000);
  assert.ok(
    Number.isInteger(grant.memoryIdleTimeoutMs) &&
      grant.memoryIdleTimeoutMs >= 250 &&
      grant.memoryIdleTimeoutMs <= 10000,
  );
  assert.ok(path.isAbsolute(grant.root) && path.isAbsolute(grant.agentHome));
  const root = fs.realpathSync(grant.root);
  assert.ok(!root.startsWith('/var/lib/ocworker/') && !root.startsWith('/opt/'));
  const rootStat = fs.lstatSync(grant.root);
  assert.ok(rootStat.isDirectory() && !rootStat.isSymbolicLink() && !(rootStat.mode & 0o077));
  assert.equal(rootStat.uid, process.getuid());
  const home = fs.realpathSync(grant.agentHome);
  assert.ok(home.startsWith(root + '/'), 'Оператор заранее готовит отдельный HOME внутри пустого root');
  assert.deepEqual(fs.readdirSync(root).sort(), [path.basename(home), 'credentials'].sort());
  const credentials = path.join(root, 'credentials');
  const credentialsStat = fs.lstatSync(credentials);
  assert.ok(credentialsStat.isDirectory() && !credentialsStat.isSymbolicLink() && !(credentialsStat.mode & 0o077));
  assert.equal(credentialsStat.uid, process.getuid());
  assert.equal(fs.realpathSync(grant.keyFile), path.join(credentials, 'nvidia.key'));
  assert.deepEqual(fs.readdirSync(credentials), ['nvidia.key']);
  assert.equal(path.dirname(home), root);
  // Одноразовое погашение до создания очереди и запуска любых unit. Повтор после сбоя запрещён.
  const consumed = fs.openSync(grantFile + '.consumed', 'wx', 0o600);
  fs.writeSync(consumed, JSON.stringify({ sourceSha: grant.sourceSha, at: Date.now() }));
  fs.fsyncSync(consumed);
  fs.closeSync(consumed);
  const control = path.join(root, 'control');
  fs.mkdirSync(control, { mode: 0o700 });
  fs.mkdirSync(path.join(root, 'evidence'), { mode: 0o700 });
  const repo = path.join(root, 'repo');
  git(root, 'init', '-b', 'main', repo);
  fs.writeFileSync(path.join(repo, 'draft'), 'base\n');
  fs.writeFileSync(
    path.join(repo, 'AGENTS.md'),
    'Only read. Do not edit, invoke tools, delegate, access network or contact a tracker. Answer the arithmetic question in the task.\n',
  );
  git(repo, 'add', '.');
  git(
    repo,
    '-c',
    'user.name=Native fixture',
    '-c',
    'user.email=native@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'Начало изолированной проверки',
  );
  const origin = path.join(root, 'origin.git');
  git(root, 'clone', '--bare', repo, origin);
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'fetch', 'origin');
  const peer = path.join(root, 'peer');
  git(repo, 'worktree', 'add', '-b', 'parallel', peer);
  fs.writeFileSync(path.join(peer, 'independent'), 'Не менять\n');
  const peerBefore = snapshot(peer);
  const starts = [];
  const token = randomBytes(32).toString('hex');
  // Только локальный трекер фикстуры. Это не доказательство доступа к production TaskService.
  const tracker = createServer(async (req, res) => {
    const body = (await Array.fromAsync(req)).map(String).join('');
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(403).end();
    if (req.method === 'POST' && req.url === '/dev/tasks/71021/start') {
      starts.push(JSON.parse(body));
      if (starts.length > 2) return res.writeHead(409).end();
    } else if (req.method !== 'GET' || !/^\/dev\/tasks\/71021(?:\?|$)/.test(req.url)) {
      return res.writeHead(403).end();
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ task: { id: 71021, status: 'doing', checklist: [], queueGeneration: 1 } }));
  });
  tracker.listen(0, '127.0.0.1');
  await once(tracker, 'listening');
  assert.equal(grant.maxProviderRequests, 2);
  assert.equal(grant.maxOutputTokens, 512);
  const keyStat = fs.lstatSync(grant.keyFile);
  assert.ok(keyStat.isFile() && !keyStat.isSymbolicLink() && !(keyStat.mode & 0o077));
  const relay = await openNativeRelay({
    key: fs.readFileSync(grant.keyFile, 'utf8').trim(),
    model: grant.model,
    maxRequests: grant.maxProviderRequests,
    maxTokens: grant.maxOutputTokens,
    evidenceFile: path.join(root, 'evidence/provider.jsonl'),
    firstResponsePauseMs: 3000,
  });
  const openCodeConfig = {
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    mcp: {},
    model: grant.model,
    small_model: grant.model,
    providers: {
      nvidia: {
        package: '@opencode/ai/providers/openai-compatible',
        env: ['NVIDIA_API_KEY'],
        name: 'NVIDIA native acceptance',
        settings: { baseURL: relay.url + '/v1' },
        models: { [grant.model.replace(/^nvidia\//, '')]: { name: grant.model } },
      },
    },
  };
  fs.mkdirSync(path.join(home, '.config/opencode'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, '.config/opencode/opencode.json'), JSON.stringify(openCodeConfig), { mode: 0o600 });
  // Runner читает только временные токены. Настоящий ключ и config остаются InaccessiblePaths.
  const envFile = path.join(root, 'environment');
  fs.writeFileSync(
    envFile,
    `TFC_PACK_URL=http://127.0.0.1:${tracker.address().port}\nTFC_PACK_TOKEN=${token}\nNVIDIA_API_KEY=${relay.token}\nOPENCODE_CONFIG_CONTENT=${JSON.stringify(openCodeConfig)}\n`,
  );
  const configFile = path.join(credentials, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify(
      nativeConfig({
        token,
        control,
        configFile,
        envFile,
        home,
        trackerCommand: [process.execPath, fileURLToPath(new URL('./memory-idle-native-tracker.mjs', import.meta.url))],
        opencode: grant.opencode,
        model: grant.model,
        agentName: 'NativeAcceptance',
        repo,
        memoryIdleTimeoutMs: grant.memoryIdleTimeoutMs,
        timeoutMs: grant.timeoutMs,
      }),
    ),
  );
  const config = loadConfig(configFile);
  let worker = new Worker(config);
  let witness;
  let success = false;
  const deadline = Date.now() + grant.timeoutMs;
  const task = addNativeTask(worker.store);
  const get = () => worker.store.get(task.id);
  const audit = [];
  try {
    witness = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('./memory-idle-native-witness.mjs', import.meta.url)),
        path.join(root, 'evidence'),
        task.id.replaceAll('-', ''),
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let witnessError = '';
    witness.stderr.on('data', (data) => {
      witnessError += String(data).slice(0, 1000);
    });
    worker.sample = { mode: 'normal', availableMiB: 8192 };
    worker.normalSince = Date.now() - config.settleMs;
    await worker.launch(get());
    assert.equal(get().attempts.length, 1);
    const attempt = get().attempts[0];
    await until(() => fs.existsSync(path.join(attempt.dir, 'agent-started')), deadline);
    await until(() => {
      const file = path.join(attempt.dir, 'session.jsonl');
      if (!fs.existsSync(file)) return false;
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .some((line) => {
          try {
            const event = JSON.parse(line);
            return event.k === 'step' && event.status === 'running';
          } catch {
            return false;
          }
        });
    }, deadline);
    const providerEvents = () =>
      fs.readFileSync(path.join(root, 'evidence/provider.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    await until(
      () => providerEvents().some((row) => ['pause-start', 'idle-unavailable'].includes(row.phase)),
      deadline,
    );
    assert.ok(
      providerEvents().some((row) => row.phase === 'pause-start'),
      'Ожидание idle не воспроизведено',
    );
    assert.ok(!providerEvents().some((row) => row.phase === 'pause-end'), 'Окно controlled pause уже завершилось');
    assert.ok(fs.existsSync(attempt.worktree));
    fs.writeFileSync(path.join(attempt.worktree, 'draft'), 'staged\n');
    git(attempt.worktree, 'add', 'draft');
    fs.writeFileSync(path.join(attempt.worktree, 'draft'), 'unstaged\n');
    fs.writeFileSync(path.join(attempt.worktree, 'untracked'), 'untracked\n');
    const before = snapshot(attempt.worktree);
    // Ускоренные пороги контроллера; реальное давление на память хоста не создаётся.
    worker.sample = { mode: 'pressure', availableMiB: 4096, memoryPsi: 15, checkedAt: Date.now() };
    await until(async () => {
      await worker.reconcile(get());
      return get().status !== 'running';
    }, deadline);
    assert.equal(get().status, 'blocked', 'Без полного native свидетельства продолжение запрещено');
    assert.equal(get().recovery?.memoryIdle, true);
    assert.equal(await worker.memoryUnitFree(attempt), true);
    assert.deepEqual(snapshot(attempt.worktree), before);
    assert.deepEqual(snapshot(peer), peerBefore);
    const recovery = get().recovery;
    audit.push({ phase: 'stopped', recovery, notBefore: get().notBefore });
    // Настоящее закрытие и повторное открытие SQLite; никакой правки маркеров/таймеров в БД.
    await worker.shutdown();
    worker = new Worker(config);
    worker.sample = { mode: 'pressure', availableMiB: 4096 };
    await worker.launch(get());
    assert.equal(get().attempts.length, 1);
    worker.sample = { mode: 'normal', availableMiB: 8192 };
    worker.normalSince = Date.now();
    await worker.launch(get());
    assert.equal(get().attempts.length, 1);
    await until(() => Date.now() >= get().notBefore && Date.now() - worker.normalSince >= config.settleMs, deadline);
    await worker.launch(get());
    assert.equal(get().attempts.length, 2);
    const second = get().attempts[1];
    assert.equal(second.recovery.sessionId, recovery.sessionId);
    assert.equal(second.branch, attempt.branch);
    assert.equal(second.worktree, attempt.worktree);
    assert.equal(second.model, attempt.model);
    assert.equal(get().queueGeneration, 1);
    await until(() => read(path.join(second.dir, 'result.json')), deadline);
    const result = json(path.join(second.dir, 'result.json'));
    assert.equal(result.ok, true);
    assert.equal(result.sessionId, recovery.sessionId);
    assert.equal(result.provenance.queueId, task.id);
    assert.equal(result.provenance.queueGeneration, 1);
    assert.equal(result.provenance.attemptNumber, 2);
    await until(() => worker.memoryUnitFree(second), deadline);
    assert.deepEqual(snapshot(attempt.worktree), before);
    assert.deepEqual(snapshot(peer), peerBefore);
    assert.equal(starts.length, 2);
    assert.equal(worker.store.hasReleaseEvidence(task.id), false);
    await until(async () => {
      await worker.reconcile(get());
      return Boolean(worker.store.attemptResult(task.id, 2));
    }, deadline);
    const terminal = worker.store.attemptResult(task.id, 2);
    assert.ok(terminal, 'Штатный reconcile сохраняет терминальную попытку');
    assert.ok(terminal.result?.workspaceHygiene, 'Отдельный post-аудит контроллера');
    assert.ok(fs.readFileSync(path.join(attempt.dir, 'journal.jsonl'), 'utf8').includes('workspace-hygiene-preflight'));
    assert.ok(fs.readFileSync(path.join(second.dir, 'journal.jsonl'), 'utf8').includes('workspace-hygiene-preflight'));
    for (let i = 0; i < 3; i++) await worker.launch(get());
    assert.equal(get().attempts.length, 2);
    assert.equal(starts.length, 2);
    assert.equal(witness.exitCode, null, witnessError);
    fs.writeFileSync(path.join(root, 'evidence/witness.stop'), 'stop');
    await Promise.race([
      once(witness, 'exit'),
      delay(5000).then(() => {
        witness.kill('SIGTERM');
        throw new Error('Witness timeout');
      }),
    ]);
    assert.equal(witness.exitCode, 0, witnessError);
    const observations = fs
      .readFileSync(path.join(root, 'evidence/witness.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse);
    const active = observations.find(
      (row) => row.number === 1 && row.ActiveState === 'active' && row.populated === '1',
    );
    const resumed = observations.find(
      (row) => row.number === 2 && row.ActiveState === 'active' && row.populated === '1',
    );
    assert.ok(active && resumed);
    assert.notEqual(active.InvocationID, resumed.InvocationID);
    assert.ok(
      observations.some(
        (row) =>
          row.number === 1 &&
          row.at < resumed.at &&
          row.at > active.at &&
          row.MainPID === '0' &&
          ['inactive', 'failed'].includes(row.ActiveState) &&
          row.populated !== '1',
      ),
    );
    success = true;
    fs.writeFileSync(
      path.join(root, 'evidence/verdict.json'),
      JSON.stringify(
        {
          sourceSha: grant.sourceSha,
          opencodeSha256: grant.opencodeSha256,
          model: grant.model,
          nativeSystemd: true,
          nativeOpenCode: true,
          simulatedControllerPressure: true,
          realHostPressure: false,
          productionTracker: false,
          productionAcceptance: false,
          launches: 2,
          resumes: 1,
          sameSession: true,
          sameGeneration: true,
          dirtyPreserved: true,
          parallelPreserved: true,
          audit,
        },
        null,
        2,
      ),
    );
  } finally {
    const cleanupErrors = [];
    for (const attempt of get().attempts) {
      const executor = new Executor(config);
      try {
        if (!(await worker.memoryUnitFree(attempt))) await executor.stop(attempt.unit);
      } catch (error) {
        cleanupErrors.push({ unit: attempt.unit, operation: 'stop', error: error.message });
      }
      try {
        await executor.captureJournal(attempt.unit, attempt.dir);
      } catch (error) {
        cleanupErrors.push({ unit: attempt.unit, operation: 'journal', error: error.message });
      }
    }
    if (witness && witness.exitCode === null) {
      try {
        fs.writeFileSync(path.join(root, 'evidence/witness.stop'), 'stop');
        await Promise.race([
          once(witness, 'exit'),
          delay(5000).then(() => {
            witness.kill('SIGKILL');
            throw new Error('Witness timeout');
          }),
        ]);
      } catch (error) {
        cleanupErrors.push({ operation: 'witness', error: error.message });
      }
    }
    const cleanup = await Promise.allSettled([
      relay.close(),
      new Promise((resolve) => {
        tracker.closeAllConnections();
        tracker.close(resolve);
      }),
      worker.stopping ? Promise.resolve() : worker.shutdown(),
    ]);
    cleanup.forEach((result, index) => {
      if (result.status === 'rejected')
        cleanupErrors.push({ operation: ['relay', 'tracker', 'worker'][index], error: result.reason.message });
    });
    fs.writeFileSync(path.join(root, 'evidence/cleanup.json'), JSON.stringify(cleanupErrors));
    fs.writeFileSync(
      path.join(root, 'evidence/status.json'),
      JSON.stringify({ success: success && !cleanupErrors.length, at: Date.now() }),
    );
    assert.equal(cleanupErrors.length, 0, 'Уборка фикстуры требует ручной сверки');
  }
}

async function until(check, deadline) {
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error('Истёк ограниченный срок native приёмки; результаты сохранены');
}

function snapshot(tree) {
  const files = git(tree, 'ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean);
  return {
    branch: git(tree, 'branch', '--show-current'),
    head: git(tree, 'rev-parse', 'HEAD'),
    index: sha(path.resolve(tree, git(tree, 'rev-parse', '--git-path', 'index'))),
    status: git(tree, 'status', '--porcelain=v1', '-uall'),
    files: Object.fromEntries(files.map((file) => [file, sha(path.join(tree, file))])),
  };
}
