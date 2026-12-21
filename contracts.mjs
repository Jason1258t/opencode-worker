#!/usr/bin/env node
/**
 * Проверки контрактов worker (dev #486): попытка, журнал, диагностика, восстановление, запись в origin.
 * Проверки изолированные: своя очередь, свои каталоги, настоящий git в temp, настоящий systemd user unit
 * для очистки дерева дочерних процессов. Ни сеть, ни живая очередь worker не затрагиваются: вместо GitHub —
 * поддельный ssh, вместо OpenCode — пустышка.
 *
 *   node contracts.mjs [--json]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { loadConfig } from './config.mjs';
import { checkWriteAccess, prepareMain, prepareTools, prepareWorkspaces, setAsideUntracked } from './workspaces.mjs';
import { fileURLToPath } from 'node:url';
import { observeOwnedMainFile } from './main-clone-cleanup.mjs';
import { Worker, workerVersion, completionCaveat } from './worker.mjs';
import { Executor, archiveAndRemove } from './executor.mjs';
import { detectLoop, SessionSilenceGuard, SessionFailureGuard } from './loop.mjs';
import { safeEndpoint, networkFailure, isNetworkFailure, probeNetwork, retrySafety } from './net.mjs';
import { createTrackerClient } from './tracker.mjs';
import { restoreCancelledAttempt } from './artifacts.mjs';
import { createUpdater } from './updater.mjs';
import { updateApiUrl } from './update.mjs';
import { run, runScoped } from './process.mjs';
import { TokenUsage, totalTokens } from './token-usage.mjs';
import { OpenCodeTree } from './opencode-tree.mjs';
import { confirmedExecution } from './opencode-session.mjs';
import { recoverAttempt, rootSessionForAttempt } from './recovery.mjs';
import { SessionChannel } from './session.mjs';
import { claimsStandUnavailable, standFactsText, standPreflight, standToolTouched } from './stand.mjs';
import { ensureAdvisorAgents } from './advisor.mjs';
import { fullModel } from './model-picker.mjs';
import { readResources, classifyResources } from './resources.mjs';

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');

const results = [];
async function step(group, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ group, name, ok: true, ms: Date.now() - started, detail: detail ?? '' });
  } catch (e) {
    results.push({ group, name, ok: false, ms: Date.now() - started, detail: e?.message ?? String(e) });
  }
}

const git = (repo, ...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Настоящий репозиторий с веткой и worktree: проверки восстановления работают с живым git. */
function makeRepo(root) {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'contracts@example.com');
  git(repo, 'config', 'user.name', 'Contracts');
  git(repo, 'config', 'core.quotePath', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'base');
  return repo;
}

/** Поддельный systemd: состояние unit задаётся тестом, запуск и остановка ничего не трогают. */
class FakeExecutor {
  constructor(state = {}) {
    this.state = state;
    this.started = [];
    this.stopped = [];
  }
  async inspect(unit) {
    return {
      MainPID: '0',
      ...(this.state[unit] ?? { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', Result: 'success' }),
    };
  }
  async start(task, attempt, project, { retainResult = false } = {}) {
    this.started.push(attempt.unit);
    this.state[attempt.unit] = {
      LoadState: 'loaded',
      ActiveState: 'active',
      SubState: 'running',
      Result: 'success',
      ...(retainResult && {
        Id: attempt.unit,
        RemainAfterExit: 'yes',
        InvocationID: 'a'.repeat(32),
        ExecMainPID: '12345',
        ExecMainStartTimestampMonotonic: '456',
        MainPID: '12345',
      }),
    };
  }
  async stop(unit) {
    this.stopped.push(unit);
    this.state[unit] = { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', Result: 'success' };
  }
  startEvidence() {
    return true;
  }
  async mode() {}
}

/** Поддельный opencode: печатает сохранённую сессию — продолжение можно проверить без провайдера. */
function makeOpencode(root, session) {
  const file = path.join(root, 'opencode.mjs');
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node\nconst args = process.argv.slice(2);\nif (args[0] === 'session') console.log(JSON.stringify(${JSON.stringify(session)}));\nelse console.log('[]');\n`,
    { mode: 0o755 },
  );
  return file;
}

/** Изолированный worker: своя очередь, свой каталог, свой проект. */
function makeWorker(temp, { repo, opencode = 'opencode', timeoutMs = 1000, tracker = null, extra = {} } = {}) {
  const stateDir = path.join(temp, 'control');
  const agentHome = path.join(temp, 'agent');
  fs.mkdirSync(path.join(agentHome, '.config', 'opencode'), { recursive: true, mode: 0o700 });
  const environmentFile = path.join(temp, 'worker.env');
  fs.writeFileSync(environmentFile, 'NVIDIA_API_KEY=contract-key\n', { mode: 0o600 });
  const file = path.join(temp, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        token: 'contract-token-0000000000000000000000000000',
        stateDir,
        agentHome,
        environmentFile,
        opencode,
        model: 'nvidia/contract/model',
        modelSource: 'manual',
        projects: { 'tfc-plans': { repo } },
        timeoutMs,
        idleTimeoutMs: 3600000,
        pollMs: 250,
        ...extra,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const config = loadConfig(file);
  const executor = new FakeExecutor();
  return { worker: new Worker(config, executor, undefined, tracker), config, executor, stateDir };
}

/**
 * Погасшая попытка с сетевым сбоем провайдера после старта агента — как в бою: настоящий worktree,
 * сессия в журнале, result.json с resumeable и погасший unit. Для второй попытки worktree уже есть.
 */
function crashAttempt(worker, executor, repo, temp, taskId, { resumeable = true } = {}) {
  const running = worker.store.get(taskId);
  const attempt = running.attempts.at(-1);
  if (!fs.existsSync(attempt.worktree)) git(repo, 'worktree', 'add', '-b', attempt.branch, attempt.worktree, 'main');
  fs.writeFileSync(
    path.join(attempt.dir, 'output.log'),
    JSON.stringify({ sessionID: 'ses_net1', type: 'text' }) + '\n',
    { mode: 0o600 },
  );
  fs.writeFileSync(path.join(attempt.dir, 'base.txt'), git(repo, 'rev-parse', 'HEAD'), { mode: 0o600 });
  worker.config.opencode = makeOpencode(temp, [{ id: 'ses_net1', directory: attempt.worktree }]);
  const failure = {
    operation: 'model',
    endpoint: '',
    status: null,
    cause: { code: 'ENETUNREACH', message: 'ENETUNREACH' },
  };
  fs.appendFileSync(
    path.join(attempt.dir, 'journal.jsonl'),
    JSON.stringify({
      at: Date.now(),
      stage: 'model',
      event: 'error',
      status: 'error',
      detail: 'ENETUNREACH: was there a typo in the url or port?',
      error: { message: 'ENETUNREACH: Was there a typo in the url or port?', ...failure },
    }) + '\n',
    { mode: 0o600 },
  );
  executor.state[attempt.unit] = { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', Result: 'failed' };
  fs.writeFileSync(
    path.join(attempt.dir, 'result.json'),
    JSON.stringify({
      ok: false,
      error: 'ENETUNREACH: Was there a typo in the url or port?',
      retryable: false,
      resumeable,
      sessionId: 'ses_net1',
      agentStarted: true,
      toolUsed: false,
      provenance: { queueId: running.id, attemptNumber: attempt.number, rootSessionId: 'ses_net1' },
      network: failure,
      finishedAt: Date.now(),
      result: '',
    }),
    { mode: 0o600 },
  );
  return attempt;
}

/** Репозиторий проверки: настоящий git, коммитчик Contracts. */
function gitDir(dir, { bare = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main', ...(bare ? ['--bare'] : []));
  git(dir, 'config', 'user.email', 'contracts@example.com');
  git(dir, 'config', 'user.name', 'Contracts');
  return dir;
}

/** «GitHub» без сети: bare-репозитории plans (ключ основной копии) и addons (ключ tools). */
const REMOTES = ['plans', 'addons', 'server', 'cli', 'scripts', 'core', 'nested'];
function makeRemotes(root) {
  const remotes = path.join(root, 'remotes');
  for (const name of REMOTES) gitDir(path.join(remotes, `${name}.git`), { bare: true });
  return remotes;
}

/** Ссылки в обоих «дальних» репозиториях: dry-run не должен добавить ни одной. */
const remoteRefs = (remotes) =>
  REMOTES.flatMap((name) =>
    git(path.join(remotes, `${name}.git`), 'for-each-ref', '--format=%(refname)')
      .split('\n')
      .filter(Boolean),
  );

/** «Кто-то ещё слил» в репозиторий name: его main уходит вперёд, проверяемые клоны отстают. */
function advanceRemote(root, remotes, name) {
  const other = path.join(root, `${name}-other`);
  // stderr — подальше: пустой bare-репозиторий git сопровождает предупреждением в каждую проверку
  execFileSync('git', ['clone', '-q', path.join(remotes, `${name}.git`), other], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  git(other, 'config', 'user.email', 'contracts@example.com');
  git(other, 'config', 'user.name', 'Contracts');
  fs.writeFileSync(path.join(other, 'later.txt'), 'later\n');
  git(other, 'add', '.');
  git(other, 'commit', '-q', '-m', 'later');
  git(other, 'push', '-q', path.join(remotes, `${name}.git`), 'HEAD:refs/heads/main');
}

/**
 * Поддельный ssh вместо GitHub: git настоящий, ответы транспорта задаёт FAKE_SSH — JSON { deny, stderr, exit, hang }.
 * upload-pack обслуживает локальные bare-репозитории; deny (all | origin | tools) отвечает на receive-pack отказом.
 * Каждый вызов записывается в log: по нему видны опции ssh и команды git.
 */
function makeFakeSsh(file, remotes, log) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const cfg = JSON.parse(process.env.FAKE_SSH ?? '{}');
if (args.includes('-G')) console.log('port 22');
else if (cfg.hang) spawnSync('sleep', ['20'], { stdio: 'ignore' });
else {
  const positional = args.filter(
    (arg, i) => !arg.startsWith('-') && !['-F', '-o', '-i', '-p', '-l'].includes(args[i - 1]),
  );
  const command = positional[1] ?? '';
  const kind = /^git-(upload|receive)-pack/.exec(command)?.[1];
  const target = /owner\\/(plans|addons|server|cli|scripts|core|nested)\\.git/.exec(command)?.[1];
  // Ключ не даёт записи: origin — plans, tools — addons
  const denied =
    kind === 'receive' &&
    (cfg.deny === 'all' || cfg.deny === target || (cfg.deny === 'tools' && target === 'addons') || (cfg.deny === 'origin' && target === 'plans'));
  if (denied) {
    process.stderr.write(cfg.stderr ?? '');
    process.exit(cfg.exit ?? 128);
  }
  if (!kind || !target) {
    process.stderr.write('unexpected ssh command ' + command);
    process.exit(127);
  }
  process.exit(
    spawnSync('git', [kind + '-pack', ${JSON.stringify(remotes)} + '/' + target + '.git'], { stdio: 'inherit' }).status ?? 1,
  );
}
`,
    { mode: 0o755 },
  );
}
const sshCalls = (log) =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

/**
 * Основная копия с origin и tools: два клона с разными remote, у tools HEAD отсоединён, как у сабмодуля.
 * Хук pre-push в обоих падает и оставляет след — проверка записи его запускать не должна.
 */
function makeWriteFixture(root) {
  const remotes = makeRemotes(root);
  const repo = gitDir(path.join(root, 'repo'));
  const tools = gitDir(path.join(repo, 'tools'));
  const hookMarker = path.join(root, 'pre-push-ran');
  const hooks = path.join(root, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-push'), `#!/bin/sh\ntouch '${hookMarker}'\nexit 1\n`, { mode: 0o755 });
  for (const [dir, file, url] of [
    [repo, 'README.md', 'git@github.com:owner/plans.git'],
    [tools, 'addon.txt', 'git@github-addons:owner/addons.git'],
  ]) {
    fs.writeFileSync(path.join(dir, file), 'base\n');
    git(dir, 'add', file);
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'remote', 'add', 'origin', url);
    git(dir, 'config', 'core.hooksPath', hooks);
  }
  git(tools, 'checkout', '-q', '--detach');
  fs.writeFileSync(
    path.join(repo, '.gitmodules'),
    '[submodule "tools"]\npath = tools\nurl = git@github-addons:owner/addons.git\n',
  );
  git(repo, 'add', '.gitmodules');
  git(repo, 'update-index', '--add', '--cacheinfo', `160000,${git(tools, 'rev-parse', 'HEAD')},tools`);
  git(repo, 'commit', '-q', '-m', 'Объявлен подмодуль');
  const ssh = path.join(root, 'fake-ssh.mjs');
  const sshLog = path.join(root, 'ssh.jsonl');
  const sshConfig = path.join(root, 'ssh-config');
  fs.writeFileSync(sshConfig, '', { mode: 0o600 });
  makeFakeSsh(ssh, remotes, sshLog);
  return {
    root,
    repo,
    remotes,
    hookMarker,
    sshConfig,
    /** Окружение попытки: та же команда ssh, что задаёт runner (GIT_SSH_COMMAND). */
    env(fake = {}) {
      return {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_SSH_COMMAND: `'${ssh}' -F '${sshConfig}' -o BatchMode=yes -o StrictHostKeyChecking=yes`,
        FAKE_SSH: JSON.stringify(fake),
      };
    },
    calls: () => sshCalls(sshLog),
  };
}

/**
 * Попытка runner.mjs целиком — без агента, трекера и сети: проект с сабмодулем tools (его remote — алиас
 * с другим ключом), поддельный ssh первым в PATH под именем ssh (его вызывает GIT_SSH_COMMAND раннера),
 * opencode — пустышка. run() готовит каталог попытки и запускает runner так же, как демон.
 */
function makeRunnerFixture(root, { packages = false } = {}) {
  const remotes = makeRemotes(root);
  const addons = gitDir(path.join(root, 'addons'));
  fs.writeFileSync(path.join(addons, 'addon.txt'), 'base\n');
  git(addons, 'add', '.');
  git(addons, 'commit', '-q', '-m', 'base');
  git(addons, 'push', '-q', path.join(remotes, 'addons.git'), 'HEAD:refs/heads/main');
  const source = gitDir(path.join(root, 'source'));
  fs.writeFileSync(path.join(source, 'README.md'), 'base\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'base');
  fs.writeFileSync(
    path.join(source, '.gitmodules'),
    '[submodule "tools"]\n\tpath = tools\n\turl = git@github-addons:owner/addons.git\n',
  );
  git(source, 'update-index', '--add', '--cacheinfo', `160000,${git(addons, 'rev-parse', 'HEAD')},tools`);
  if (packages) addPackageSubmodules(source, root, remotes);
  git(source, 'add', '.gitmodules');
  git(source, 'commit', '-q', '-m', 'tools');
  git(source, 'push', '-q', path.join(remotes, 'plans.git'), 'HEAD:refs/heads/main');
  // Указатель tools отстаёт от main репозитория аддонов, как после чужого слияния
  advanceRemote(root, remotes, 'addons');
  const repo = path.join(root, 'projects', 'tfc-plans');
  fs.mkdirSync(path.dirname(repo), { recursive: true });
  execFileSync('git', ['clone', '-q', path.join(remotes, 'plans.git'), repo]);
  git(repo, 'config', 'user.email', 'contracts@example.com');
  git(repo, 'config', 'user.name', 'Contracts');
  git(repo, 'remote', 'set-url', 'origin', 'git@github.com:owner/plans.git');
  const bin = path.join(root, 'bin');
  const sshLog = path.join(root, 'ssh.jsonl');
  makeFakeSsh(path.join(bin, 'ssh'), remotes, sshLog);
  const agentHome = path.join(root, 'agent');
  const environmentFile = path.join(root, 'worker.env');
  fs.writeFileSync(environmentFile, 'NVIDIA_API_KEY=contract-key\n', { mode: 0o600 });
  const file = path.join(root, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      token: 'contract-token-0000000000000000000000000000',
      stateDir: path.join(root, 'control'),
      agentHome,
      environmentFile,
      opencode: makeOpencode(root, []),
      model: 'nvidia/contract/model',
      modelSource: 'manual',
      projects: { 'tfc-plans': { repo } },
    }),
    { mode: 0o600 },
  );
  const config = loadConfig(file);
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  return {
    root,
    repo,
    source,
    remotes,
    agentHome,
    env(fake = {}) {
      return {
        ...process.env,
        HOME: home,
        GIT_TERMINAL_PROMPT: '0',
        GIT_SSH_COMMAND: `'${path.join(bin, 'ssh')}' -F '${path.join(agentHome, '.ssh/config')}' -o BatchMode=yes -o StrictHostKeyChecking=yes`,
        FAKE_SSH: JSON.stringify(fake),
      };
    },
    calls: () => sshCalls(sshLog),
    run(name, fake = {}, project = {}) {
      const dir = path.join(root, 'attempts', name);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const input = path.join(dir, 'input.json');
      fs.writeFileSync(
        input,
        JSON.stringify({
          task: { id: `task-${name}`, devId: 701, text: 'Dev-задача #701', attempts: [{ number: 1 }] },
          attempt: {
            number: 1,
            unit: `ocw-${name}.service`,
            dir,
            worktree: path.join(repo, '.claude', 'worktrees', name),
            branch: `feat/${name}`,
          },
          project: { ...config.projects['tfc-plans'], ...project },
          config,
          provider: null,
          model: 'nvidia/contract/model',
        }),
        { mode: 0o600 },
      );
      const run = spawnSync(process.execPath, [runner, input], {
        cwd: repo,
        // Свой HOME: глобальный gitconfig машины проверки не влияет на команды git попытки
        env: {
          ...process.env,
          HOME: home,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          FAKE_SSH: JSON.stringify(fake),
        },
        encoding: 'utf8',
      });
      const read = (file) => fs.readFileSync(path.join(dir, file), 'utf8');
      return {
        status: run.status,
        stderr: run.stderr,
        result: JSON.parse(read('result.json')),
        journal: read('journal.jsonl')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
        agentStarted: fs.existsSync(path.join(dir, 'agent-started')),
        worktrees: git(repo, 'worktree', 'list').split('\n').filter(Boolean).length,
      };
    },
  };
}

/**
 * Служба гигиены основной копии в клоне проекта — подставной `scripts/workspaces.mjs`: настоящий скрипт проекта
 * ведёт себя так же на своих данных, здесь важен контракт вызова и коды возврата. Поведение задаёт repair.json
 * в корне фикстуры (code, stderr, report, restore — действительно восстановить отслеживаемые файлы),
 * вызовы пишутся в repair-calls.jsonl.
 */
function addRepairService(fx) {
  fs.mkdirSync(path.join(fx.source, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(fx.source, 'scripts/workspaces.mjs'),
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const root = ${JSON.stringify(fx.root)};
fs.appendFileSync(
  path.join(root, 'repair-calls.jsonl'),
  JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n',
);
const file = path.join(root, 'repair.json');
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
if (config.restore) execFileSync('git', ['checkout', '--', '.'], { cwd: process.cwd() });
if (config.stderr) process.stderr.write(config.stderr + '\\n');
process.stdout.write(
  JSON.stringify(
    config.report ?? {
      repo: process.cwd(),
      mode: 'apply',
      main: { branch: 'main', head: '', originMain: '' },
      items: [],
      resolved: 0,
      unresolved: [],
      archive: null,
    },
  ),
);
process.exitCode = config.code ?? 0;
`,
  );
  git(fx.source, 'add', 'scripts/workspaces.mjs');
  git(fx.source, 'commit', '-q', '-m', 'Служба гигиены');
  git(fx.source, 'push', '-q', path.join(fx.remotes, 'plans.git'), 'HEAD:refs/heads/main');
  return fx;
}

/** Вызовы подставной службы: по ним видно, что runner позвал её с нужными аргументами из основной копии. */
const repairCalls = (fx) =>
  fs.existsSync(path.join(fx.root, 'repair-calls.jsonl'))
    ? fs
        .readFileSync(path.join(fx.root, 'repair-calls.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

/** Ответ подставной службы на следующий запуск. */
const setRepair = (fx, config) => fs.writeFileSync(path.join(fx.root, 'repair.json'), JSON.stringify(config));

/** Четыре новых пакета и вложенный модуль: транспорт Git остаётся полностью локальным. */
const PACKAGE_MODULES = [
  ['server', 'server'],
  ['cli', 'cli'],
  ['scripts', 'scripts'],
  ['core', 'packages/core'],
];
function addPackageSubmodules(source, root, remotes) {
  const nested = gitDir(path.join(root, 'nested-source'));
  fs.writeFileSync(path.join(nested, 'nested.txt'), 'nested');
  git(nested, 'add', '.');
  git(nested, 'commit', '-q', '-m', 'Вложенный пакет');
  git(nested, 'push', '-q', path.join(remotes, 'nested.git'), 'HEAD:refs/heads/main');
  for (const [name, rel] of PACKAGE_MODULES) {
    const dir = gitDir(path.join(root, `${name}-source`));
    fs.writeFileSync(path.join(dir, `${name}.txt`), name);
    if (name === 'scripts') {
      fs.writeFileSync(
        path.join(dir, '.gitmodules'),
        '[submodule "nested"]\npath = nested\nurl = git@github-nested:owner/nested.git\n',
      );
      fs.writeFileSync(
        path.join(dir, 'ready.mjs'),
        `import fs from 'node:fs';
for (const rel of ['server/server.txt','cli/cli.txt','scripts/scripts.txt','packages/core/core.txt','scripts/nested/nested.txt'])
  if (!fs.existsSync(rel)) throw new Error('Пустой подмодуль до npm ci: ' + rel);
fs.writeFileSync('.prepared', 'ready');`,
      );
    }
    git(dir, 'add', '.');
    if (name === 'scripts')
      git(dir, 'update-index', '--add', '--cacheinfo', `160000,${git(nested, 'rev-parse', 'HEAD')},nested`);
    git(dir, 'commit', '-q', '-m', name);
    git(dir, 'push', '-q', path.join(remotes, `${name}.git`), 'HEAD:refs/heads/main');
    fs.appendFileSync(
      path.join(source, '.gitmodules'),
      `[submodule "${name}"]\npath = ${rel}\nurl = git@github-tfc-${name}:owner/${name}.git\n`,
    );
    git(source, 'update-index', '--add', '--cacheinfo', `160000,${git(dir, 'rev-parse', 'HEAD')},${rel}`);
  }
  fs.writeFileSync(
    path.join(source, 'package.json'),
    JSON.stringify({
      name: 'package-fixture',
      version: '1.0.0',
      private: true,
      scripts: { prepare: 'node scripts/ready.mjs' },
    }),
  );
  fs.writeFileSync(
    path.join(source, 'package-lock.json'),
    JSON.stringify({
      name: 'package-fixture',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: { '': { name: 'package-fixture', version: '1.0.0', hasInstallScript: true } },
    }),
  );
  fs.writeFileSync(path.join(source, '.gitignore'), '.prepared\nnode_modules/\n.claude/\n');
  git(source, 'add', 'package.json', 'package-lock.json', '.gitignore');
}

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-contracts-')));
const runner = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runner.mjs');

/**
 * Поддельный трекер: состояния dev-задач и вызовы воркера записываются. release повторяет решение
 * настоящего клиента: queued и своя doing возвращаются в «Надо», чужая и закрытая — только запись;
 * свежая постановка в очередь (queuedAt позже unlessQueuedAfter) возвратом не отменяется.
 */
function makeFakeTracker(agentName = 'OpenCode') {
  const tasks = new Map();
  const calls = [];
  return {
    siteUrl: 'http://localhost:5173/dev',
    url: 'http://tracker.example',
    tasks,
    calls,
    seed(id, status, assignee, queuedAt = null) {
      tasks.set(id, { id, status, assignee, queuedAt });
    },
    failGet: false,
    async queued() {
      return [...tasks.values()].filter((t) => t.status === 'queued');
    },
    async note(devId, text) {
      calls.push(['note', devId, text]);
    },
    async queue(devId, note) {
      calls.push(['queue', devId, note]);
    },
    async publish() {},
    async release(devId, note, { unlessQueuedAfter = 0 } = {}) {
      const task = tasks.get(devId);
      const own =
        String(task?.assignee ?? '')
          .trim()
          .toLowerCase() === agentName.toLowerCase();
      if (task?.status === 'queued' && (task.queuedAt ?? 0) > unlessQueuedAfter) {
        calls.push(['note', devId, note]);
        return;
      }
      if (task && (task.status === 'queued' || (task.status === 'doing' && own))) {
        task.status = 'todo';
        task.assignee = null;
        calls.push(['patch-todo', devId, note]);
        return;
      }
      calls.push(['note', devId, note]);
    },
    async request(method, endpoint, body) {
      if (this.failGet && method === 'GET') throw new Error('трекер недоступен');
      const id = Number(/tasks\/(\d+)$/.exec(String(endpoint))?.[1]);
      const task = tasks.get(id);
      calls.push([method, endpoint, body]);
      if (method === 'GET') return { task };
      if (task && method === 'PATCH') {
        if (body?.status !== undefined) task.status = body.status;
        if (body?.assignee !== undefined) task.assignee = body.assignee;
      }
      return { ok: true };
    },
  };
}

try {
  const repo = makeRepo(temp);
  const { worker, config, executor } = makeWorker(temp, { repo });

  // api.mjs поднимает HTTP-службу: мёртвый импорт роняет её ещё до listen, а проверки этого не видели
  await step(
    'Модели',
    'Готовая модель запускает задачу, пока другая проба удерживается; проверки не дублируются',
    async () => {
      const deferred = () => {
        let resolve;
        const promise = new Promise((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };
      const wait = async (promise) => {
        let timer;
        try {
          return await Promise.race([
            promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('Контрольный запрос не дошёл до ожидаемой границы')), 5000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      const first = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
      const second = 'moonshotai/kimi-k3.1-pro';
      let firstGate = deferred(),
        secondGate = deferred(),
        firstEntered = deferred(),
        secondEntered = deferred();
      let firstOk = true,
        secondOk = false,
        firstCalls = 0,
        secondCalls = 0;
      const answer = (res, ok) => {
        res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ok ? { choices: [{ message: { content: 'OK' } }] } : { error: 'проба недоступна' }));
      };
      const server = http.createServer((req, res) => {
        if (req.url === '/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [first, second].map((id) => ({ id })) }));
          return;
        }
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const model = JSON.parse(Buffer.concat(chunks).toString()).model;
          if (model === first) {
            firstCalls++;
            firstEntered.resolve();
            void firstGate.promise.then(() => answer(res, firstOk));
          } else {
            secondCalls++;
            secondEntered.resolve();
            void secondGate.promise.then(() => answer(res, secondOk));
          }
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${server.address().port}`;
      const fx = makeWorker(path.join(temp, 'background-model'), {
        repo,
        timeoutMs: 60000,
        extra: {
          modelTier: 'S',
          modelCatalogUrl: `${url}/models`,
          modelChatUrl: `${url}/chat`,
          modelCheckDeadlineMs: 20000,
          modelControlTimeoutMs: 5000,
        },
      });
      const w = fx.worker,
        ex = fx.executor;
      const oldBypass = process.env.NO_PROXY;
      process.env.NO_PROXY = '127.0.0.1';
      w.sensor = () => ({ availableMiB: 8000, swapFreeMiB: 2000, memoryPsi: 0, checkedAt: Date.now() });
      w.providerReady = async () => true;
      w.ensureAvailability = async () => {};
      w.checkOpencodeVersion = async () => {};
      w.normalSince = Date.now() - 60000;
      let pending;
      try {
        const task = w.store.add('tfc-plans', 'Dev-задача #95 «Фоновый подбор» — dev_get id=95');
        await w.tick();
        await wait(firstEntered.promise);
        assert.equal(w.store.get(task.id).attempts.length, 0, 'строка config.model не подтверждает холодный запуск');
        pending = w.ensureModel({ force: true });
        const joined = w.ensureModel({ force: true });
        firstGate.resolve();
        await wait(secondEntered.promise);
        assert.equal(w.modelReadiness().ok, true, 'первый подтверждённый кандидат уже доступен');
        let finished = false;
        void pending.then(() => {
          finished = true;
        });
        await w.tick();
        assert.equal(w.store.get(task.id).status, 'running');
        assert.equal(w.store.get(task.id).attempts[0].model, `nvidia/${first}`);
        let inspections = 0;
        const inspect = ex.inspect.bind(ex);
        ex.inspect = async (...args) => {
          inspections++;
          return inspect(...args);
        };
        await w.tick();
        assert.ok(inspections > 0, 'сверка запущенного unit не ждёт медленную пробу');
        assert.equal(ex.started.length, 1, 'задача не запускается повторно');
        assert.equal(finished, false, 'второй запрос всё ещё удерживается');
        assert.equal(firstCalls, 1);
        assert.equal(secondCalls, 1, 'force присоединяется к проверке');
        secondGate.resolve();
        assert.equal((await pending).ok, true);
        await joined;

        // Свежий отказ выбранной модели отменяет старое подтверждение до ответа запасной.
        firstGate = deferred();
        secondGate = deferred();
        firstEntered = deferred();
        secondEntered = deferred();
        firstOk = false;
        secondOk = true;
        pending = w.ensureModel({ force: true });
        await wait(firstEntered.promise);
        assert.equal(w.modelReadiness().ok, true, 'последний проверенный выбор доступен во время обновления');
        firstGate.resolve();
        await wait(secondEntered.promise);
        assert.equal(w.modelReadiness().ok, false, 'известный отказ не маскируется старым кешем');
        secondGate.resolve();
        assert.equal((await pending).ok, true);
        assert.equal(w.modelReadiness().model, `nvidia/${second}`);

        // Результат ответа, пришедшего после shutdown, не переписывает выбранную модель.
        firstGate = deferred();
        firstEntered = deferred();
        firstOk = true;
        pending = w.ensureModel({ force: true });
        await wait(firstEntered.promise);
        const saved = fs.readFileSync(fx.config.file, 'utf8');
        w.stopping = true;
        firstGate.resolve();
        await pending;
        assert.equal(fs.readFileSync(fx.config.file, 'utf8'), saved);
        return 'первый успех запускает задачу; медленная проба не блокирует tick; force без дублей; отказ кеша и shutdown безопасны';
      } finally {
        firstGate.resolve();
        secondGate.resolve();
        if (pending) await pending;
        w.store.close();
        if (oldBypass === undefined) delete process.env.NO_PROXY;
        else process.env.NO_PROXY = oldBypass;
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  );

  await step(
    'Модели',
    'HTTP 202 не ждёт проверку: один job, наблюдаемый прогресс, отказ и повтор без дублей',
    async () => {
      const deferred = () => {
        let resolve;
        const promise = new Promise((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const wait = async (promise) => {
        let timer;
        try {
          return await Promise.race([
            promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('HTTP-проверка моделей не дошла до ожидаемой границы')), 5000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      const until = (predicate) =>
        wait(
          (async () => {
            while (!predicate()) await delay(5);
          })(),
        );
      const fx = makeWorker(path.join(temp, 'model-check-api'), {
        repo,
        extra: { modelCheckDeadlineMs: 2000, modelAvailabilityDeadlineMs: 1500, pollMs: 250 },
      });
      const w = fx.worker;
      const { createApi } = await import('./api.mjs');
      const server = createApi(w);
      const disconnectSeen = deferred();
      server.on('request', (req) => {
        if (req.headers['x-contract-disconnect'] === '1') disconnectSeen.resolve();
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      const base = `http://127.0.0.1:${address.port}`;
      const request = async (method, route) => {
        const response = await fetch(base + route, {
          method,
          headers: { Authorization: `Bearer ${fx.config.token}` },
        });
        return { status: response.status, data: await response.json() };
      };
      const waitJob = (jobId, status) =>
        wait(
          (async () => {
            let last;
            for (let i = 0; i < 200; i++) {
              const response = await request('GET', `/model/check/${jobId}`);
              assert.equal(response.status, 200);
              last = response.data;
              if (last.status === status) return last;
              await delay(5);
            }
            throw new Error(`Job ${jobId} не достиг ${status}: ${JSON.stringify(last)}`);
          })(),
        );
      const modelGate = deferred();
      const availabilityGate = deferred();
      const availabilityEntered = deferred();
      let modelCalls = 0,
        availabilityCalls = 0,
        availabilityRuns = 0,
        failModel = false;
      w.ensureModel = async ({ force } = {}) => {
        modelCalls++;
        assert.equal(force, true);
        if (failModel) throw new Error('локальный сбой контрольной пробы');
        await modelGate.promise;
        return { ok: true, model: w.config.model };
      };
      // Настоящий single-flight ensureAvailability поверх медленного локального stub прохода.
      const ensureAvailability = w.ensureAvailability.bind(w);
      w.ensureAvailability = (...args) => {
        availabilityCalls++;
        return ensureAvailability(...args);
      };
      w._refreshAvailability = async () => {
        availabilityRuns++;
        availabilityEntered.resolve();
        await availabilityGate.promise;
        w.availability = { ...w.availability, checking: false, error: null };
        return w.availability;
      };
      let disconnected;
      try {
        // Уже идущий фоновый проход доступности ручной job обязан дождаться, а не обойти.
        const existingAvailability = w.ensureAvailability({ force: true });
        await wait(availabilityEntered.promise);
        assert.equal(availabilityCalls, 1);
        assert.equal(availabilityRuns, 1);

        const first = await request('POST', '/model/check');
        assert.equal(first.status, 202, 'ответ получен, хотя модель ещё удерживается');
        assert.equal(first.data.status, 'running');
        assert.match(first.data.jobId, /^[0-9a-f]{32}$/);
        assert.equal(first.data.statusUrl, `/model/check/${first.data.jobId}`);
        assert.equal(first.data.progress.phase, 'model');
        assert.equal(first.data.result, null);
        assert.equal(first.data.deadlineMs, 3500);
        assert.equal(first.data.deadlineAt, first.data.startedAt + first.data.deadlineMs);
        assert.ok(first.data.pollIntervalMs > 0 && first.data.pollIntervalMs <= first.data.deadlineMs);
        const jobId = first.data.jobId;

        const repeatedModel = await request('POST', '/model/check');
        assert.equal(repeatedModel.status, 202);
        assert.equal(repeatedModel.data.jobId, jobId);
        assert.equal(modelCalls, 1, 'повтор не запускает второй ensureModel');
        assert.equal(availabilityCalls, 1, 'повтор не запускает ensureAvailability');
        assert.equal(availabilityRuns, 1);
        const runningModel = await request('GET', first.data.statusUrl);
        assert.equal(runningModel.status, 200);
        assert.equal(runningModel.data.status, 'running');
        assert.equal(runningModel.data.progress.phase, 'model');
        const unknown = await request('GET', '/model/check/00000000000000000000000000000000');
        assert.equal(unknown.status, 404);

        modelGate.resolve();
        await until(() => availabilityCalls === 2);
        assert.equal(availabilityRuns, 1, 'ручной job присоединился к уже идущему проходу доступности');
        const repeatedAvailability = await request('POST', '/model/check');
        assert.equal(repeatedAvailability.data.jobId, jobId);
        assert.equal(modelCalls, 1);
        assert.equal(availabilityCalls, 2, 'повтор не добавляет вызов ensureAvailability');
        assert.equal(availabilityRuns, 1, 'и не запускает параллельный проход');
        const runningAvailability = await request('GET', first.data.statusUrl);
        assert.equal(runningAvailability.data.progress.phase, 'availability');

        // Недочитанное HTTP-тело и разрыв TCP-соединения не являются отменой серверного job.
        disconnected = net.connect(address.port, '127.0.0.1');
        disconnected.on('error', () => {});
        await new Promise((resolve) => disconnected.once('connect', resolve));
        disconnected.write(
          [
            'POST /model/check HTTP/1.1',
            `Host: 127.0.0.1:${address.port}`,
            `Authorization: Bearer ${fx.config.token}`,
            'X-Contract-Disconnect: 1',
            'Content-Length: 128',
            'Connection: keep-alive',
            '',
            '{',
          ].join('\r\n'),
        );
        await wait(disconnectSeen.promise);
        disconnected.destroy();
        assert.equal(disconnected.destroyed, true);
        const afterDisconnect = await request('GET', first.data.statusUrl);
        assert.equal(afterDisconnect.data.status, 'running');
        assert.equal(afterDisconnect.data.jobId, jobId);
        assert.equal(modelCalls, 1);
        assert.equal(availabilityCalls, 2);
        assert.equal(availabilityRuns, 1);

        availabilityGate.resolve();
        await existingAvailability;
        const succeeded = await waitJob(jobId, 'succeeded');
        assert.equal(succeeded.error, null);
        assert.equal(succeeded.progress.phase, 'done');
        assert.ok(succeeded.finishedAt >= succeeded.startedAt);
        assert.equal(succeeded.result.model, w.config.model, 'terminal result содержит modelState');
        assert.equal(succeeded.result.checkJob.jobId, jobId);
        const modelWithJob = await request('GET', '/model');
        assert.equal(modelWithJob.data.checkJob.jobId, jobId);
        assert.equal(modelWithJob.data.checkJob.status, 'succeeded');

        failModel = true;
        const failedPost = await request('POST', '/model/check');
        assert.equal(failedPost.status, 202);
        assert.notEqual(failedPost.data.jobId, jobId);
        const failed = await waitJob(failedPost.data.jobId, 'failed');
        assert.match(failed.error, /локальный сбой контрольной пробы/);
        assert.equal(failed.progress.phase, 'failed');
        assert.equal(failed.result.model, w.config.model, 'и ошибка оставляет наблюдаемый modelState');
        const modelAfterFailure = await request('GET', '/model');
        assert.equal(modelAfterFailure.data.checkJob.status, 'failed', 'failed job больше не активен');

        failModel = false;
        const retry = await request('POST', '/model/check');
        assert.equal(retry.status, 202);
        assert.notEqual(retry.data.jobId, failedPost.data.jobId, 'после ошибки разрешён новый job');
        await waitJob(retry.data.jobId, 'succeeded');
        const oldFailure = await request('GET', failedPost.data.statusUrl);
        assert.equal(oldFailure.status, 200);
        assert.equal(oldFailure.data.status, 'failed');
        return 'быстрый 202; join без дублей; running/result по HTTP; обрыв безопасен; failed и новый job; 404';
      } finally {
        modelGate.resolve();
        availabilityGate.resolve();
        disconnected?.destroy();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        w.store.close();
      }
    },
  );

  await step(
    'Модели',
    'CLI model --check: настоящий процесс, медленный provider, дедлайн и восстановление без второго POST',
    async () => {
      const deferred = () => {
        let resolve;
        const promise = new Promise((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const until = async (predicate, label) => {
        for (let i = 0; i < 500; i++) {
          if (predicate()) return;
          await delay(10);
        }
        throw new Error(`Не дождались: ${label}`);
      };
      const modelId = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
      const answerChat = (res, ok = true) => {
        if (res.destroyed) return;
        res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(ok ? { choices: [{ message: { content: 'OK' } }] } : { error: 'локальный отказ модели' }),
        );
      };
      let chatCalls = 0,
        catalogCalls = 0;
      let chatBehavior = async (res) => answerChat(res);
      const provider = http.createServer((req, res) => {
        if (req.url === '/models') {
          catalogCalls++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: modelId }] }));
          return;
        }
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          chatCalls++;
          void chatBehavior(res).catch((error) => {
            if (!res.destroyed) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: error.message }));
            }
          });
        });
      });
      await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
      const providerBase = `http://127.0.0.1:${provider.address().port}`;
      const fx = makeWorker(path.join(temp, 'model-check-cli'), {
        repo,
        extra: {
          model: `nvidia/${modelId}`,
          modelTier: 'S',
          modelCatalogUrl: `${providerBase}/models`,
          modelChatUrl: `${providerBase}/chat`,
          modelCatalogTimeoutMs: 3000,
          modelControlTimeoutMs: 3000,
          modelCheckDeadlineMs: 3000,
          modelAvailabilityDeadlineMs: 3000,
          modelProbeConcurrency: 1,
        },
      });
      const w = fx.worker;
      const { createApi } = await import('./api.mjs');
      const api = createApi(w);
      await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
      const apiBase = `http://127.0.0.1:${api.address().port}`;
      const apiRequest = async (route) => {
        const response = await fetch(apiBase + route, {
          headers: { Authorization: `Bearer ${fx.config.token}` },
          signal: AbortSignal.timeout(1000),
        });
        return { status: response.status, data: await response.json() };
      };
      const waitApiJob = async (jobId, wanted = 'succeeded') => {
        let last;
        for (let i = 0; i < 500; i++) {
          const response = await apiRequest(`/model/check/${jobId}`);
          assert.equal(response.status, 200);
          last = response.data;
          if (last.status === wanted) return last;
          await delay(10);
        }
        throw new Error(`Job ${jobId} не достиг ${wanted}: ${JSON.stringify(last)}`);
      };

      // Узкий loopback-proxy управляет только транспортом: POST уже принят API, но его ответ клиенту потерян.
      let postCount = 0,
        dropPostAfterTerminal = false,
        lastPostJob = null,
        lostPostJobId = null;
      const statusReads = [];
      const proxy = http.createServer((req, res) => {
        void (async () => {
          const upstream = await fetch(apiBase + req.url, {
            method: req.method,
            headers: { Authorization: req.headers.authorization },
            signal: AbortSignal.timeout(5000),
          });
          const text = await upstream.text();
          const data = JSON.parse(text);
          if (req.method === 'POST' && req.url === '/model/check') {
            postCount++;
            lastPostJob = data;
          }
          if (req.method === 'GET' && req.url.startsWith('/model/check/')) statusReads.push(data);
          if (req.method === 'POST' && req.url === '/model/check' && dropPostAfterTerminal) {
            dropPostAfterTerminal = false;
            lostPostJobId = data.jobId;
            await waitApiJob(data.jobId);
            req.socket.destroy();
            return;
          }
          res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(text);
        })().catch((error) => {
          if (!res.destroyed) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: error.message }));
          }
        });
      });
      await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const proxyBase = `http://127.0.0.1:${proxy.address().port}`;
      const root = path.dirname(fileURLToPath(import.meta.url));
      const children = new Set();
      const startCli = (...args) => {
        const child = spawn(process.execPath, [path.join(root, 'ocw.mjs'), ...args], {
          cwd: root,
          env: {
            ...process.env,
            OCW_URL: proxyBase,
            OCW_TOKEN: fx.config.token,
            OCW_CLIENT_CONFIG: path.join(temp, 'model-check-cli-no-client.json'),
            NO_PROXY: 'localhost,127.0.0.1,::1',
            no_proxy: 'localhost,127.0.0.1,::1',
            HTTPS_PROXY: 'http://127.0.0.1:1',
            HTTP_PROXY: 'http://127.0.0.1:1',
            https_proxy: 'http://127.0.0.1:1',
            http_proxy: 'http://127.0.0.1:1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        children.add(child);
        let stdout = '',
          stderr = '',
          exited = false;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        let timer;
        const done = new Promise((resolve, reject) => {
          child.on('error', reject);
          child.on('close', (code, signal) => {
            clearTimeout(timer);
            exited = true;
            children.delete(child);
            if (signal) reject(new Error(`CLI завершился сигналом ${signal}: ${stderr}`));
            else resolve({ code, stdout, stderr });
          });
        });
        timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`CLI не завершился за 10 секунд: ${stderr}`));
        }, 10000);
        return { child, done, hasExited: () => exited };
      };

      let firstGate = deferred(),
        heldGate = deferred();
      let background = null;
      try {
        // Сквозной успех: 202 и первый running наблюдаются, пока настоящий provider ещё удерживает контрольный ответ.
        const firstEntered = deferred();
        chatBehavior = async (res) => {
          firstEntered.resolve();
          await firstGate.promise;
          answerChat(res);
        };
        const first = startCli('model', '--check', '--json');
        await until(() => lastPostJob?.status === 'running', 'быстрый POST 202');
        const firstJobId = lastPostJob.jobId;
        await until(
          () => statusReads.some((job) => job.jobId === firstJobId && job.status === 'running'),
          'первый GET running',
        );
        await firstEntered.promise;
        assert.equal(first.hasExited(), false, 'CLI не ждёт медленный provider внутри POST');
        firstGate.resolve();
        const firstResult = await first.done;
        assert.equal(firstResult.code, 0, firstResult.stderr);
        const firstState = JSON.parse(firstResult.stdout);
        assert.equal(firstState.checkJob.jobId, firstJobId);
        assert.equal(firstState.checkJob.status, 'succeeded');
        assert.equal(firstState.model, `nvidia/${modelId}`);
        assert.ok(
          statusReads.filter((job) => job.jobId === firstJobId).length >= 2,
          'есть polling до terminal success',
        );
        assert.ok(chatCalls >= 2 && catalogCalls >= 2, 'проверка прошла через реальный локальный mock-provider');

        // Длинная серверная проверка уже идёт; у нового job искусственно короткий только клиентский срок ожидания.
        const heldEntered = deferred();
        chatBehavior = async (res) => {
          heldEntered.resolve();
          await heldGate.promise;
          answerChat(res);
        };
        background = w.ensureModel({ force: true });
        await heldEntered.promise;
        w.config.modelCheckDeadlineMs = 80;
        w.config.modelAvailabilityDeadlineMs = 70;
        const callsBeforeHeld = { chat: chatCalls, catalog: catalogCalls };
        const held = startCli('model', '--check', '--json');
        const heldResult = await held.done;
        assert.equal(heldResult.code, 0, heldResult.stderr);
        const heldJob = JSON.parse(heldResult.stdout);
        assert.equal(heldJob.status, 'running');
        assert.match(heldResult.stderr, /Проверка продолжается/);
        assert.ok(heldResult.stderr.includes(heldJob.jobId));
        assert.doesNotMatch(
          `${heldResult.stdout}\n${heldResult.stderr}`,
          /aborted due to timeout|operation was aborted/i,
        );
        assert.deepEqual(
          { chat: chatCalls, catalog: catalogCalls },
          callsBeforeHeld,
          'ручной job присоединился к удерживаемой серверной проверке',
        );

        const repeated = startCli('model', '--check', '--json');
        const repeatedResult = await repeated.done;
        assert.equal(repeatedResult.code, 0, repeatedResult.stderr);
        assert.equal(JSON.parse(repeatedResult.stdout).jobId, heldJob.jobId);
        assert.deepEqual(
          { chat: chatCalls, catalog: catalogCalls },
          callsBeforeHeld,
          'повторный CLI во время running не создал вторую проверку',
        );
        w.config.modelCheckDeadlineMs = 3000;
        w.config.modelAvailabilityDeadlineMs = 3000;
        heldGate.resolve();
        await background;
        background = null;
        const released = await waitApiJob(heldJob.jobId);
        assert.equal(released.result.checkJob.jobId, heldJob.jobId, 'результат остался доступен по прежнему jobId');

        // Ответ POST потерян после terminal: восстановление идёт через GET /model и GET statusUrl, нового POST нет.
        chatBehavior = async (res) => answerChat(res);
        dropPostAfterTerminal = true;
        const postsBeforeLoss = postCount;
        const chatsBeforeLoss = chatCalls;
        const recovered = startCli('model', '--check', '--json');
        const recoveredResult = await recovered.done;
        assert.equal(recoveredResult.code, 0, recoveredResult.stderr);
        const recoveredState = JSON.parse(recoveredResult.stdout);
        assert.ok(lostPostJobId, 'API принял POST, ответ которого потерян');
        assert.equal(recoveredState.checkJob.jobId, lostPostJobId);
        assert.equal(recoveredState.checkJob.status, 'succeeded');
        assert.equal(postCount, postsBeforeLoss + 1, 'не было слепого второго POST после terminal');
        assert.ok(chatCalls > chatsBeforeLoss, 'потерянный POST действительно запустил provider-проверку');
        assert.match(recoveredResult.stderr, /Повторный POST не выполнялся/);

        // Terminal failed — понятная ошибка и ненулевой исход, а обычный model не запускает новую проверку.
        chatBehavior = async (res) => answerChat(res, false);
        const failed = startCli('model', '--check', '--json');
        const failedResult = await failed.done;
        assert.equal(failedResult.code, 1);
        const failedJob = JSON.parse(failedResult.stdout);
        assert.equal(failedJob.status, 'failed');
        assert.ok(failedResult.stderr.includes(failedJob.jobId));
        assert.match(failedResult.stderr, /Проверка моделей не удалась/);
        const postsBeforePlain = postCount;
        const plain = startCli('model', '--json');
        const plainResult = await plain.done;
        assert.equal(plainResult.code, 0, plainResult.stderr);
        assert.equal(JSON.parse(plainResult.stdout).checkJob.jobId, failedJob.jobId);
        assert.equal(postCount, postsBeforePlain);
        return 'spawned CLI: 202/poll/success; deadline=running с jobId; join без дублей; lost POST восстановлен; failed=1';
      } finally {
        firstGate.resolve();
        heldGate.resolve();
        w.config.modelCheckDeadlineMs = 3000;
        w.config.modelAvailabilityDeadlineMs = 3000;
        if (background) await background;
        for (const child of children) child.kill('SIGKILL');
        proxy.closeAllConnections();
        api.closeAllConnections();
        provider.closeAllConnections();
        await Promise.all([
          new Promise((resolve) => proxy.close(resolve)),
          new Promise((resolve) => api.close(resolve)),
          new Promise((resolve) => provider.close(resolve)),
        ]);
        w.store.close();
      }
    },
  );

  await step('Исполнители', 'Два слота, точная история, устойчивая пауза и изоляция HTTP', async () => {
    const root = path.join(temp, 'scoped-executors');
    const repo = makeRepo(root);
    const { worker, config, executor } = makeWorker(root, {
      repo,
      extra: { freellmapiEnabled: true, freellmapiKey: 'fixture-profile-key-not-a-secret' },
    });
    worker.providerReady = async () => true;
    worker.backgroundActivity = async () => null;
    worker.taskPairs = () => [
      { provider: 'nvidia', model: 'test', eligible: true, quotaOk: true, score: 2 },
      { provider: 'freellmapi', model: 'test', eligible: true, quotaOk: true, score: 1 },
    ];
    const { createApi } = await import('./api.mjs');
    const server = createApi(worker);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const post = (route, token = config.token) =>
      fetch(`http://127.0.0.1:${server.address().port}${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      });
    const main = worker.store.add('tfc-plans', 'Dev-задача #6001');
    const alt = worker.store.add('tfc-plans', 'Dev-задача #6002');
    const legacy = worker.store.add('tfc-plans', 'Dev-задача #6003');
    const both = worker.store.add('tfc-plans', 'Dev-задача #6004');
    const later = worker.store.add('tfc-plans', 'Dev-задача #6005');
    try {
      assert.equal((await post('/executors/freellmapi/pause', 'wrong')).status, 401);
      assert.equal((await post('/executors/nvidia/pause')).status, 404);
      assert.deepEqual(await (await post('/executors/freellmapi/pause')).json(), {
        ok: true,
        executorId: 'freellmapi',
        paused: true,
      });
      await worker.launch(alt, 'freellmapi');
      assert.equal(worker.store.get(alt.id).status, 'pending');
      await worker.launch(main, 'nvidia');
      assert.equal(worker.store.get(main.id).status, 'running');
      await post('/executors/freellmapi/resume');
      await post('/executors/main/pause');
      await worker.launch(alt, 'freellmapi');
      const now = Date.now();
      worker.store.update(legacy.id, {
        status: 'failed',
        attempts: [{ number: 1, startedAt: now - 100, finishedAt: now, outcome: 'failed' }],
      });
      const snapshot = await worker.snapshot();
      assert.equal(snapshot.currentByExecutor.main.queueId, main.id);
      assert.equal(snapshot.currentByExecutor.freellmapi.queueId, alt.id);
      assert.equal(snapshot.instances.find((row) => row.id === 'main').paused, true);
      assert.equal(snapshot.instances.find((row) => row.id === 'main').status, 'busy');
      assert.equal(snapshot.waiting.find((row) => row.queueId === both.id).executorId, null);
      assert.deepEqual(snapshot.waiting.find((row) => row.queueId === both.id).eligibleExecutorIds, [
        'freellmapi',
        'main',
      ]);
      assert.equal(snapshot.history.find((row) => row.queueId === legacy.id).executorId, null);
      assert.equal(executor.stopped.length, 0);
      assert.equal(worker.store.paused(), false);
      worker.reserveTaskQuota = async () => {
        worker.setExecutorPaused('freellmapi', true);
        return { id: 33 };
      };
      let released = 0;
      worker.store.releaseQuota = (id) => (released = id);
      await worker.launch(later, 'freellmapi');
      assert.equal(released, 33);
      assert.equal(worker.store.get(later.id).status, 'pending');
      assert.equal(worker.store.get(alt.id).status, 'running');
      const mainState = worker.store.get(main.id);
      worker.store.update(main.id, {
        status: 'completed',
        attempts: mainState.attempts.map((attempt) => ({ ...attempt, outcome: 'completed', finishedAt: Date.now() })),
      });
      const secondaryOnly = await worker.snapshot();
      assert.equal(secondaryOnly.currentByExecutor.main, null);
      assert.equal(secondaryOnly.currentByExecutor.freellmapi.queueId, alt.id);
      assert.equal(secondaryOnly.history.find((row) => row.queueId === main.id).executorId, 'main');
      // Both inactive and unknown histories survive the legacy global window with a hard envelope bound.
      const sample = (number, provider, finishedAt) => ({
        number,
        provider,
        finishedAt,
        startedAt: finishedAt - 1,
        outcome: 'failed',
        error: 'я'.repeat(300),
      });
      const nowHistory = Date.now();
      worker.store.update(main.id, {
        attempts: Array.from({ length: 36 }, (_, i) => sample(i + 1, 'nvidia', nowHistory + i + 1)),
      });
      worker.store.update(legacy.id, {
        attempts: [
          ...Array.from({ length: 20 }, (_, i) => sample(i + 1, 'freellmapi', nowHistory - 100 - i)),
          sample(21, undefined, nowHistory + 200),
        ],
      });
      const retained = (await worker.snapshot()).history;
      assert.equal(retained.length, 45);
      assert.equal(retained[0].executorId, null);
      assert.equal(retained.filter((row) => row.executorId === 'main').length, 29);
      assert.equal(retained.filter((row) => row.executorId === 'freellmapi').length, 15);
      assert.equal(retained.filter((row) => row.executorId === 'freellmapi')[0].number, 1);
      assert.equal(new Set(retained.map((row) => `${row.queueId}:${row.number}`)).size, retained.length);
      assert.ok(retained.every((row, i) => i === 0 || row.finishedAt <= retained[i - 1].finishedAt));
      assert.ok(Buffer.byteLength(JSON.stringify(retained)) < 48 * 1024);
      const older = worker.store.get(legacy.id).attempts.filter((attempt) => attempt.provider);
      worker.store.update(legacy.id, {
        attempts: [...older, ...Array.from({ length: 31 }, (_, i) => sample(100 + i, undefined, nowHistory + 200 + i))],
      });
      const cap = await worker.snapshot();
      assert.equal(cap.history.length, 60);
      assert.equal(cap.history.filter((row) => row.executorId === null).length, 30);
      assert.equal(cap.history.filter((row) => row.executorId === 'main').length, 15);
      assert.equal(cap.history.filter((row) => row.executorId === 'freellmapi').length, 15);
      assert.ok(Buffer.byteLength(JSON.stringify(cap)) < 256 * 1024);
      await post('/executors/main/resume');
      assert.equal(worker.executorPaused('freellmapi'), true);
      assert.equal(worker.store.get(alt.id).status, 'running');
      await post('/executors/main/pause');
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await worker.shutdown();
    }
    const reopened = new Worker(config, new FakeExecutor());
    try {
      assert.equal(reopened.executorPaused('main'), true);
      assert.equal(reopened.executorPaused('freellmapi'), true);
      reopened.config.freellmapiEnabled = false;
      assert.throws(() => reopened.setExecutorPaused('freellmapi', false), { statusCode: 404 });
      assert.equal(reopened.store.paused(), false);
    } finally {
      await reopened.shutdown();
    }
  });

  await step('Восстановление', 'Поздний child не заменяет root и worktree исходной попытки', async () => {
    const dir = path.join(temp, 'session-provenance');
    const repo = makeRepo(dir);
    const worktree = path.join(dir, 'worktree');
    const attempts = path.join(dir, 'attempt');
    fs.mkdirSync(attempts);
    git(repo, 'worktree', 'add', '-b', 'session-provenance', worktree, 'main');
    const base = git(repo, 'rev-parse', 'main');
    fs.writeFileSync(path.join(attempts, 'base.txt'), base);
    fs.writeFileSync(path.join(worktree, 'uncommitted.txt'), 'preserve');
    const sessionId = 'ses_root123';
    const child = 'ses_child123';
    const attempt = { dir: attempts, worktree, branch: 'session-provenance', number: 1 };
    const { config, worker } = makeWorker(dir, {
      repo,
      opencode: makeOpencode(dir, [
        { id: sessionId, directory: worktree },
        { id: child, directory: worktree, parentID: sessionId },
      ]),
    });
    try {
      fs.writeFileSync(path.join(attempts, 'progress.json'), JSON.stringify({ sessionId: child }));
      fs.writeFileSync(
        path.join(attempts, 'output.log'),
        [sessionId, child].map((id) => JSON.stringify({ sessionID: id })).join('\n'),
      );
      await assert.rejects(() => rootSessionForAttempt(attempt), /не доказан/);
      fs.writeFileSync(
        path.join(attempts, 'session.jsonl'),
        [
          { k: 'session', v: 2, sessionID: sessionId },
          { k: 'session', v: 2, sessionID: child, parentID: sessionId },
          { k: 'text', v: 2, sessionID: child, parentID: sessionId },
        ]
          .map((event) => JSON.stringify(event))
          .join('\n'),
      );
      assert.equal(await rootSessionForAttempt(attempt), sessionId);
      fs.writeFileSync(
        path.join(attempts, 'progress.json'),
        JSON.stringify({ sessionId: child, rootSessionId: sessionId }),
      );
      const recovered = await recoverAttempt({ repo }, attempt, config);
      assert.equal(recovered.sessionId, sessionId);
      assert.equal(recovered.worktree, worktree);
      assert.equal(recovered.base, base);
      assert.equal(fs.readFileSync(path.join(worktree, 'uncommitted.txt'), 'utf8'), 'preserve');
    } finally {
      await worker.shutdown();
    }
  });

  await step(
    'Восстановление',
    'Отложенный tracker done и поздний result не меняют исход попытки и не запускают модель',
    async () => {
      const dir = path.join(temp, 'late-completion-evidence');
      const tracker = makeFakeTracker();
      const repo = makeRepo(dir);
      const { config, executor, worker } = makeWorker(dir, { repo, tracker });
      const devId = 6855;
      tracker.seed(devId, 'doing', 'OpenCode');
      const task = worker.store.add('tfc-plans', `Dev-задача #${devId}`);
      const attemptDir = path.join(dir, 'attempt');
      fs.mkdirSync(attemptDir);
      const attempt = { dir: attemptDir, number: 1, startedAt: Date.now() - 10_000 };
      worker.store.update(task.id, { status: 'pending', attempts: [attempt], trackerOutcome: 'release' });
      const message = 'Попытка прервана без результата (systemd: неизвестно)';
      worker.finalizeAttempt(task, attempt, {
        outcome: 'failed',
        reason: 'failed',
        result: { ok: false, error: message },
      });
      worker.store.update(task.id, { attempts: [attempt] });
      const stored = worker.store.attemptResult(task.id, 1);
      const later = {
        ok: true,
        finishedAt: stored.finalizedAt + 100,
        result: 'private fixture',
        provenance: { queueId: task.id, attemptNumber: 1 },
      };
      const resultPath = path.join(attemptDir, 'result.json');
      fs.writeFileSync(resultPath, JSON.stringify(later));
      fs.utimesSync(resultPath, new Date(), new Date(later.finishedAt));
      try {
        const evidence = worker.lateResultEvidence(task, attempt, stored);
        assert.equal(evidence.adopted, false);
        assert.equal(evidence.provenance, 'attempt-identity');
        assert.equal(evidence.outcome, 'completed');
        assert.ok(!JSON.stringify(evidence).includes('private fixture'));
        worker.finalizeAttempt(task, attempt, { outcome: 'completed', reason: 'completed', result: later });
        assert.deepEqual(worker.store.attemptResult(task.id, 1), stored);
        assert.equal(attempt.error, message);
        assert.equal(fs.readFileSync(path.join(attemptDir, 'journal.jsonl'), 'utf8').trim().split('\n').length, 1);
        tracker.failGet = true;
        await worker.flushTracker();
        assert.equal(worker.store.get(task.id).trackerOutcome, 'release');
        tracker.failGet = false;
        tracker.seed(devId, 'done', 'OpenCode');
        await worker.shutdown();
        const reopened = new Worker(config, executor, undefined, tracker);
        try {
          await reopened.flushTracker();
          await reopened.adoptTrackerQueue([]);
          await reopened.flushTracker();
          const final = reopened.store.get(task.id);
          assert.equal(final.trackerDisposition, 'done');
          assert.equal(final.trackerOutcome, 'done');
          assert.equal(final.attempts[0].outcome, 'failed');
          assert.equal(executor.stopped.length + executor.started.length, 0);
          assert.equal(tracker.calls.filter(([kind]) => ['note', 'patch-todo'].includes(kind)).length, 0);
          assert.equal(tracker.tasks.get(devId).status, 'done');
        } finally {
          await reopened.shutdown();
        }
      } finally {
        if (!worker.stopping) await worker.shutdown();
      }
    },
  );

  await step('Восстановление', 'Отсутствующую в полном снимке shared-попытку не запускаем до сверки', async () => {
    const dir = path.join(temp, 'stale-shared-queue');
    const tracker = makeFakeTracker();
    const repo = makeRepo(dir);
    const { config, executor, worker } = makeWorker(dir, { repo, tracker });
    const devId = 6856;
    tracker.seed(devId, 'doing', 'OpenCode');
    const task = worker.store.add('tfc-plans', `Dev-задача #${devId}`, null, 2);
    const attempt = { number: 1, outcome: 'failed', worktree: path.join(dir, 'saved-worktree') };
    const prior = worker.store.update(task.id, { status: 'pending', attempts: [attempt] });
    const row = { id: devId, project: 'tfc-plans', queueGeneration: 2, workerMayTake: true };
    try {
      tracker.failGet = true;
      await worker.adoptTrackerQueue([]);
      assert.equal(worker.store.get(task.id).trackerQueueHold, true);
      assert.equal(worker.store.get(task.id).updatedAt, prior.updatedAt);
      assert.equal(await worker.nextReady(), null);
      await worker.launch(prior, 'nvidia');
      assert.equal(executor.started.length, 0);
      assert.deepEqual(worker.store.get(task.id).attempts, [attempt]);
      await worker.shutdown();
      const reopened = new Worker(config, executor, undefined, tracker);
      try {
        tracker.failGet = false;
        tracker.seed(devId, 'queued', 'OpenCode');
        await reopened.adoptTrackerQueue([]);
        assert.equal(await reopened.nextReady(), null, 'точечный GET не заменяет полный снимок');
        await reopened.adoptTrackerQueue([{ ...row, queueGeneration: 1 }]);
        assert.equal(await reopened.nextReady(), null, 'устаревшее поколение не подтверждает попытку');
        await reopened.adoptTrackerQueue([row]);
        const resumedCandidate = await reopened.nextReady();
        assert.equal(resumedCandidate.id, task.id);
        assert.equal(resumedCandidate.trackerQueueHold, undefined);
        assert.equal(resumedCandidate.updatedAt, prior.updatedAt);
        assert.deepEqual(resumedCandidate.attempts, [attempt]);
        await reopened.adoptTrackerQueue([]);
        await reopened.adoptTrackerQueue([{ ...row, queueGeneration: 3, title: 'Явная новая постановка' }]);
        const newCandidate = await reopened.nextReady();
        const previous = reopened.store.get(task.id);
        assert.notEqual(newCandidate.id, task.id);
        assert.equal(newCandidate.queueGeneration, 3);
        assert.deepEqual(newCandidate.attempts, []);
        assert.equal(previous.trackerDisposition, 'superseded');
        assert.deepEqual(previous.attempts, [attempt]);
        assert.equal(executor.started.length + executor.stopped.length, 0);
      } finally {
        await reopened.shutdown();
      }
    } finally {
      if (!worker.stopping) await worker.shutdown();
    }
  });

  await step('Модули', 'API воркера загружается и отдаёт createApi', async () => {
    const api = await import('./api.mjs');
    assert.equal(typeof api.createApi, 'function');
    return 'api.mjs разобран';
  });

  await step('Модели', 'Адаптер сохраняет владельца NVIDIA в id модели OpenCode', () => {
    assert.equal(
      fullModel('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b'),
      'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
    );
    assert.equal(fullModel('nvidia', 'moonshotai/kimi-k3.1-pro'), 'nvidia/moonshotai/kimi-k3.1-pro');
  });

  await step(
    'Итог сессий',
    'Переданный остаток — оговорка, обычное исследование не получает ложное предупреждение',
    () => {
      assert.equal(completionCaveat({ result: 'Остаток работы вынесен в задачу #818.' }).completionKind, 'handoff');
      assert.equal(completionCaveat({ warning: 'Предупреждение CLI' }).warning, 'Предупреждение CLI');
      for (const result of [
        'Исследование готово. MVP передан в задачу #818.',
        'Не проверено на сервере. Проверка описана в #818.',
        'Остаток работы не передан в задачу #818.',
        'Остаток отсутствует.\n\nРезультат исследования передан в #818.',
      ])
        assert.deepEqual(completionCaveat({ result }), {});
    },
  );

  await step('Итог сессий', 'Код 1 CLI допускает только свежий подтверждённый успех сервера', async () => {
    const root = { id: 'ses_root', outcome: 'succeeded', idleAt: 2000 };
    const args = {
      exit: { code: 1, signal: null },
      sessionId: 'ses_root',
      startedAt: 1000,
      evidence: { root, childrenIdle: true },
    };
    assert.equal(confirmedExecution(args), true);
    for (const outcome of ['failed', 'interrupted', undefined]) {
      assert.equal(
        confirmedExecution({ ...args, evidence: { root: { ...root, outcome }, childrenIdle: true } }),
        false,
      );
    }
    for (const idleAt of [999, null, NaN, undefined]) {
      assert.equal(confirmedExecution({ ...args, evidence: { root: { ...root, idleAt }, childrenIdle: true } }), false);
    }
    for (const patch of [
      { sessionId: 'ses_other' },
      { startedAt: NaN },
      { evidence: null },
      { evidence: { root, childrenIdle: false } },
      { errorEvent: 'ошибка модели' },
      { failure: new Error('зацикливание') },
      { exit: { code: 2, signal: null } },
      { exit: { code: null, signal: 'SIGTERM' } },
      { exit: { code: 1, signal: 'SIGTERM' } },
    ])
      assert.equal(confirmedExecution({ ...args, ...patch }), false);
    return 'старый idle, чужая сессия, активный исполнитель, ошибка и сигнал не маскируются';
  });

  await step('Итог сессий', 'Токены и шаги считаются по сессиям дерева без двойного счёта', async () => {
    const usage = new TokenUsage('ses_root');
    const stepEvent = (sessionID, assistantMessageID, tokens, created) => ({
      type: 'session.step.ended',
      id: `event-${sessionID}-${assistantMessageID}`,
      created,
      data: { sessionID, assistantMessageID, tokens },
    });
    usage.accept(
      stepEvent('ses_root', 'msg-1', { input: 100, output: 10, reasoning: 2, cache: { read: 5, write: 1 } }, 1000),
    );
    usage.accept(stepEvent('ses_child', 'msg-2', { input: 50, output: 5 }, 2000));
    // Повтор того же шага и доигрыш его полей не удваивают сумму
    usage.accept(
      stepEvent('ses_root', 'msg-1', { input: 100, output: 10, reasoning: 2, cache: { read: 5, write: 1 } }, 1000),
    );
    usage.accept(
      stepEvent('ses_root', 'msg-1', { input: 100, output: 10, reasoning: 2, cache: { read: 6, write: 1 } }, 1100),
    );
    // Суммаризация входит в токены сессии, но не в число шагов
    usage.accept({
      type: 'session.compaction.ended',
      id: 'event-compaction-1',
      created: 1200,
      data: { sessionID: 'ses_child', tokens: { input: 7, output: 3 } },
    });
    const totals = usage.sessionTotals();
    const root = totals.get('ses_root');
    const child = totals.get('ses_child');
    assert.deepEqual(root.tokens, { input: 100, output: 10, reasoning: 2, cacheRead: 6, cacheWrite: 1 });
    assert.equal(root.steps, 1);
    assert.equal(root.startedAt, 1000);
    assert.equal(root.finishedAt, 1000, 'повтор шага не сдвигает границу его завершения');
    assert.deepEqual(child.tokens, { input: 57, output: 8 });
    assert.equal(child.steps, 1, 'суммаризация не считается шагом');
    assert.equal(child.startedAt, 1200);
    assert.equal(child.finishedAt, 2000);
    const sum = [...totals.values()].reduce((n, row) => n + totalTokens(row.tokens), 0);
    assert.equal(sum, totalTokens(usage.tokens), 'сумма по сессиям совпадает с общим расходом дерева');
    return 'ведущая и исполнитель посчитаны отдельно, повторы не задвоены';
  });

  await step('Итог сессий', 'Итог дерева содержит роль, модель и статус каждой сессии', async () => {
    const tree = new OpenCodeTree({
      sessionId: 'ses_root',
      request: async () => ({ data: [] }),
      readLog: async () => {},
      emit: () => {},
      redact: (text) => String(text).replace('secret-token', '[скрыто]'),
      secrets: () => [],
      identity: { model: { providerID: 'nvidia', id: 'model-root' } },
    });
    tree.register({
      id: 'ses_child',
      parentID: 'ses_root',
      title: 'secret-token subagent',
      model: { id: 'model-child' },
    });
    tree.accept({
      type: 'session.step.ended',
      created: 1100,
      data: { sessionID: 'ses_root', assistantMessageID: 'msg-root', tokens: { input: 10, output: 2 } },
    });
    tree.accept({
      type: 'session.step.failed',
      created: 1200,
      data: { sessionID: 'ses_child', assistantMessageID: 'msg-child', tokens: { input: 5, output: 1 } },
    });
    const rows = tree.usageRows();
    assert.equal(rows.length, 2, 'сессии без шагов в итог не попадают');
    assert.equal(rows[0].role, 'ведущий');
    assert.equal(rows[0].title, 'Ведущая сессия');
    assert.equal(rows[0].model, 'nvidia/model-root');
    assert.equal(rows[0].status, 'completed');
    assert.deepEqual(rows[0].tokens, { input: 10, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(rows[1].role, 'исполнитель');
    assert.equal(rows[1].title, '[скрыто] subagent', 'название сессии очищено от секретов');
    assert.equal(rows[1].model, 'model-child');
    assert.equal(rows[1].status, 'failed');
    assert.equal(rows[1].steps, 1);
    return 'роль, модель, статус и токены по каждой сессии';
  });

  await step('Итог сессий', 'Финальный транскрипт уходит с usage[] и исходом попытки', async () => {
    const dir = path.join(temp, 'attempt-usage');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'session.jsonl'),
      JSON.stringify({ v: 2, id: 'step-1', k: 'step', t: 1500, title: 'Шаг', status: 'completed', tokens: 12 }) + '\n',
    );
    fs.writeFileSync(
      path.join(dir, 'usage.json'),
      JSON.stringify([
        {
          role: 'ведущий',
          title: 'Ведущая сессия',
          model: 'nvidia/model-root',
          status: 'completed',
          startedAt: 1000,
          finishedAt: 1600,
          tokens: { input: 10, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          steps: 1,
        },
        {
          role: 'исполнитель',
          title: 'Исполнитель',
          model: 'model-child',
          status: 'failed',
          startedAt: 1200,
          finishedAt: 1500,
          tokens: { input: 5, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          steps: 1,
        },
      ]),
    );
    const posted = [];
    const tracker = {
      stream: async () => {},
      request: async (method, endpoint, body) => posted.push({ method, endpoint, body }),
    };
    const task = {
      id: 'queue-1',
      devId: 77,
      attempts: [{ number: 1, dir, outcome: 'failed', startedAt: 1000, finishedAt: 2000, transcript: null }],
    };
    const store = { list: () => [task], get: () => task, update: (_id, patch) => Object.assign(task, patch) };
    const channel = new SessionChannel({ tracker, store, readLog: () => '' });
    channel.finals.set('queue-1#1', { taskId: 'queue-1', number: 1 });
    await channel.flushFinals();
    assert.equal(posted.length, 1);
    const body = posted[0].body;
    assert.equal(body.final, true);
    assert.equal(body.outcome, 'failed');
    assert.equal(body.usage.length, 2);
    assert.equal(body.usage[0].status, 'failed', 'ведущая получает исход попытки, а не последнее событие дерева');
    assert.equal(body.usage[0].finishedAt, 2000);
    assert.equal(body.usage[1].status, 'failed');
    assert.equal(body.usage[1].steps, 1);
    assert.equal(task.attempts[0].transcript, 'done', 'итог не заливается повторно');
    return 'usage[] приложен к финалу и попытка помечена залитой';
  });

  await step(
    'Состояние воркера',
    'Снимок отражает реальные проверки, прогресс и подтверждённое обновление',
    async () => {
      const { worker: w } = makeWorker(path.join(temp, 'snapshot-activity'), { repo });
      try {
        w.providerReady = async () => true;
        assert.equal((await w.snapshot()).activity, null);
        w.model.checking = true;
        w.model.progress = { checked: 1, total: 3, percent: 33, token: 'не публиковать' };
        let shot = await w.snapshot();
        assert.deepEqual(shot.activity, {
          kind: 'checking-models',
          detail: 'Проверяются модели',
          progress: { checked: 1, total: 3, percent: 33 },
        });
        const task = w.store.add('tfc-plans', 'Dev-задача #96 «Фоновая проверка» — dev_get id=96');
        await w.launch(w.store.get(task.id));
        shot = await w.snapshot();
        assert.equal(shot.current.devId, 96, 'фоновая активность не скрывает текущую задачу');
        assert.equal(shot.activity.kind, 'checking-models');
        w.model.checking = false;
        w.availability.checking = true;
        assert.equal((await w.snapshot()).activity.kind, 'checking-providers');
        w.availability.checking = false;
        w.workerUpdate.checking = true;
        assert.equal((await w.snapshot()).activity.kind, 'checking-updates');
        w.workerUpdate.checking = false;
        w.opencodeUpdate.checking = true;
        assert.equal((await w.snapshot()).activity.kind, 'checking-cli');
        w.opencodeUpdate.checking = false;
        let calls = 0;
        w.readWorkerUpdateJob = async () => {
          calls++;
          return { jobId: 'own-job', status: 'running' };
        };
        w.workerUpdate.lastJobStatus = 'accepted';
        assert.equal((await w.snapshot()).activity, null, 'одного старого accepted без jobId недостаточно');
        assert.equal(calls, 0);
        w.workerUpdate.lastJobId = 'own-job';
        assert.equal((await w.snapshot()).activity.kind, 'updating-worker');
        w.readWorkerUpdateJob = async () => ({ jobId: 'own-job', status: 'failed' });
        assert.equal((await w.snapshot()).activity, null, 'завершённое задание перестаёт быть активностью');
        assert.equal(w.workerUpdate.lastJobStatus, 'failed');
        w.workerUpdate.lastJobStatus = 'accepted';
        w.readWorkerUpdateJob = async () => {
          throw new Error('недоступно');
        };
        shot = await w.snapshot();
        assert.equal(shot.activity, null, 'недоступный updater не подтверждает обновление');
        assert.match(shot.update.error, /Не удалось уточнить/);
        w.workerUpdate.lastJobId = null;
        w.workerUpdate.enabled = true;
        w.workerUpdate.autoApply = false;
        w.workerUpdate.repo = repo;
        const checking = w.checkWorkerUpdate();
        assert.equal(w.workerUpdate.checking, true, 'признак выставлен до завершения git');
        await checking;
        assert.equal(w.workerUpdate.checking, false, 'успех снимает признак');
        w.workerUpdate.repo = null;
        w.workerUpdate.targetVersion = {
          toString() {
            throw new Error('ошибка конфигурации');
          },
        };
        assert.equal((await w.checkWorkerUpdate()).ok, false);
        assert.equal(w.workerUpdate.checking, false, 'ошибка тоже снимает признак');
        w.workerUpdate.targetVersion = null;
        assert.equal((await w.snapshot()).activity, null);
        return 'все виды активности и прогресс; работающая задача сохранена; terminal/ошибка снимают признаки';
      } finally {
        w.store.close();
      }
    },
  );

  await step(
    'Состояние воркера',
    'Исчезнувший PID не означает нехватку памяти, ошибка системных метрик остаётся ошибкой',
    () => {
      const proc = path.join(temp, 'proc-race');
      fs.mkdirSync(path.join(proc, 'pressure'), { recursive: true });
      fs.writeFileSync(
        path.join(proc, 'meminfo'),
        'MemAvailable: 8388608 kB\nSwapFree: 2097152 kB\nSwapTotal: 2097152 kB\n',
      );
      fs.writeFileSync(path.join(proc, 'pressure/memory'), 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
      const readdir = fs.readdirSync;
      const readFile = fs.readFileSync;
      try {
        fs.readdirSync = (dir, options) => {
          if (dir !== proc) return readdir(dir, options);
          if (options?.withFileTypes) throw Object.assign(new Error('исчезнувший /proc/9999'), { code: 'ENOENT' });
          return [...readdir(dir, options), '9999'];
        };
        const sample = readResources(config, proc);
        assert.equal(sample.availableMiB, 8192);
        assert.deepEqual(sample.minecraftPids, []);
        assert.equal(classifyResources(sample, config), 'normal');
        fs.readFileSync = (file, ...args) => {
          if (file === path.join(proc, 'meminfo'))
            throw Object.assign(new Error('нет прав на meminfo'), { code: 'EACCES' });
          return readFile(file, ...args);
        };
        assert.throws(() => readResources(config, proc), { code: 'EACCES' }, 'отказ системной метрики нельзя скрывать');
        fs.readFileSync = readFile;
        fs.unlinkSync(path.join(proc, 'pressure/memory'));
        assert.throws(() => readResources(config, proc), { code: 'ENOENT' }, 'потеря PSI тоже остаётся ошибкой');
        return 'гонка списка PID не роняет сенсор; отказ meminfo и отсутствие PSI не маскируются';
      } finally {
        fs.readdirSync = readdir;
        fs.readFileSync = readFile;
      }
    },
  );

  await step('Обновление', 'Проверка обновления воркера: legacy-сравнение версий без сети (repo: null)', async () => {
    const current = workerVersion();
    assert.ok(current, 'версия воркера должна читаться из package.json рядом с кодом');
    // Старый конфиг без раздела workerUpdate: проверка выключена, ничего не ломается
    const old = makeWorker(path.join(temp, 'update-off'), { repo });
    assert.equal(old.config.workerUpdate.enabled, false, 'по умолчанию проверка выключена');
    assert.equal(old.config.workerUpdate.checkMs, 3600000, 'интервал проверки по умолчанию — час');
    await old.worker.checkWorkerUpdate();
    const off = old.worker.status().update;
    assert.equal(off.enabled, false);
    assert.equal(off.available, false, 'выключенная проверка не обещает обновление');
    assert.equal(off.message, null);
    old.worker.store.close();
    // Цель новее текущей версии (repo: null — ls-remote не запускается): обновление доступно
    const next = makeWorker(path.join(temp, 'update-on'), {
      repo,
      extra: { workerUpdate: { enabled: true, targetVersion: '99.0.0', checkMs: 3600000, repo: null } },
    });
    assert.equal(next.config.workerUpdate.repo, null, 'repo: null — сверка с origin/main отключена');
    await next.worker.checkWorkerUpdate();
    const on = next.worker.status().update;
    assert.equal(on.enabled, true);
    assert.equal(on.current, current, 'текущая версия — из package.json');
    assert.equal(on.targetVersion, '99.0.0');
    assert.equal(on.available, true, 'целевая версия новее текущей — обновление доступно');
    assert.match(on.message ?? '', /99\.0\.0/, 'в сообщении видна целевая версия');
    assert.ok(on.checkedAt > 0, 'момент проверки записан');
    // Снимок воркера отдаёт то же состояние
    const shot = await next.worker.snapshot();
    assert.deepEqual(shot.update, on, 'снимок отдаёт то же состояние проверки');
    next.worker.store.close();
    // Без цели обновление не предлагается
    const noTarget = makeWorker(path.join(temp, 'update-notarget'), {
      repo,
      extra: { workerUpdate: { enabled: true, targetVersion: null, checkMs: 3600000, repo: null } },
    });
    await noTarget.worker.checkWorkerUpdate();
    const none = noTarget.worker.status().update;
    assert.equal(none.available, false, 'без целевой версии обновление не предлагается');
    assert.equal(none.message, null);
    noTarget.worker.store.close();
    return `версия ${current}, цель 99.0.0 — обновление доступно; без цели и без флага — не предлагается`;
  });

  await step(
    'Обновление',
    'repo: null отключает git ls-remote и updater даже при autoApply: true; без поля — доверенный GitHub URL',
    async () => {
      const gitCalls = [];
      const updaterCalls = [];
      const originalRun = run.getImplementation();
      run.setImplementation(async (_command, args) => {
        gitCalls.push([_command, ...args].join(' '));
        throw new Error('git/ls-remote не должен вызываться при workerUpdate.repo === null');
      });
      const dir = path.join(temp, 'update-no-network');
      let w = null;
      try {
        w = makeWorker(dir, {
          repo,
          extra: {
            workerUpdate: {
              enabled: true,
              autoApply: true,
              targetVersion: '99.0.0',
              checkMs: 3600000,
              repo: null,
            },
          },
        }).worker;
        // Заглушка на отправку задания в ocw-updater: реальный сокет /run/ocw-updater/updater.sock не задействуется.
        w.submitWorkerUpdate = async (_revision) => {
          updaterCalls.push({ revision: _revision });
          return { ok: false, error: 'stubbed: не должно вызываться при repo: null' };
        };
        const result = await w.checkWorkerUpdate();
        const st = w.status().update;
        assert.equal(gitCalls.length, 0, 'при repo: null git ls-remote не вызывается — 0 вызовов');
        assert.deepEqual(updaterCalls, [], 'при repo: null задание в updater не отправляется');
        assert.equal(w.workerUpdate.repo, null, 'состояние хранит repo: null, а не доверенный GitHub URL');
        assert.equal(st.enabled, true);
        assert.equal(st.available, true, 'legacy-сравнение: цель новее текущей — обновление доступно');
        assert.equal(st.latestRevision, null, 'без сверки с origin/main ревизия отсутствует');
        assert.equal(st.error, null, 'нет ошибки сети при отключённом репозитории');
        assert.match(st.message ?? '', /99\.0\.0/, 'в сообщении видна целевая версия');
        assert.equal(result.available, true, 'checkWorkerUpdate вернул available');

        // Отсутствие поля workerUpdate.repo: используется доверенный GitHub URL, сеть не задействуется.
        const noField = makeWorker(path.join(dir, 'no-field'), { repo });
        const defaultUrl = 'https://github.com/Jason1258t/opencode-worker.git';
        assert.equal(noField.config.workerUpdate.repo, defaultUrl, 'без поля repo — доверенный GitHub URL');
        assert.equal(noField.worker.workerUpdate.repo, defaultUrl, 'в состоянии — доверенный GitHub URL');
        assert.equal(noField.worker.status().update.enabled, false, 'без раздела workerUpdate проверка выключена');
        noField.worker.store.close();
        return 'repo: null — нет вызовов git и updater, доступность через targetVersion; без поля — доверенный URL';
      } finally {
        run.setImplementation(originalRun);
        if (w) w.store.close();
      }
    },
  );

  await step('Обновление', 'ls-remote недоступен — откат на legacy-сравнение, ошибка в состоянии', async () => {
    const failed = makeWorker(path.join(temp, 'update-lsremote-fail'), {
      repo,
      extra: {
        workerUpdate: {
          enabled: true,
          targetVersion: '99.0.0',
          checkMs: 3600000,
          repo: 'https://127.0.0.1:9/ocw-absent.git',
        },
      },
    });
    await failed.worker.checkWorkerUpdate();
    const state = failed.worker.status().update;
    assert.match(state.error ?? '', /ls-remote/, 'ошибка ls-remote записана в состояние');
    assert.equal(state.available, true, 'при недоступной сети работает сравнение с targetVersion');
    failed.worker.store.close();
    return 'отказ ls-remote не ломает проверку: legacy-сравнение ответило, ошибка видна в /status';
  });

  await step('Обновление', 'Служба обновления не подменяет адрес API константой', async () => {
    // Поддельное обновление запоминает параметры службы; сама служба слушает только loopback на свободном порту.
    const calls = [];
    const stateDir = fs.mkdtempSync(path.join(temp, 'updater-'));
    const updater = createUpdater({
      stateDir,
      performUpdate: async (options) => {
        calls.push(options);
        return { ok: true, revisionVerified: true };
      },
    });
    await new Promise((resolve, reject) => {
      updater.once('error', reject);
      updater.listen(0, '127.0.0.1', resolve);
    });
    try {
      const base = `http://127.0.0.1:${updater.address().port}`;
      const accepted = await fetch(`${base}/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 'a'.repeat(40) }),
      });
      assert.equal(accepted.status, 202, 'задание принято службой');
      const { jobId } = await accepted.json();
      let job;
      for (let i = 0; i < 500 && !['succeeded', 'failed', 'interrupted'].includes(job?.status); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        job = await (await fetch(`${base}/jobs/${jobId}`)).json();
      }
      assert.equal(job?.status, 'succeeded', 'поддельное обновление выполнено');
      assert.deepEqual(
        calls,
        [{ revision: 'a'.repeat(40), timeout: 60, sudo: false }],
        'адрес API служба не передаёт: его определяет update.mjs',
      );
      // Сам адрес: явный параметр, затем клиентский файл воркера, и только без них — loopback
      const client = { url: 'http://100.109.147.20:8790', token: 'x'.repeat(32) };
      assert.equal(updateApiUrl({}, client), client.url, 'адрес — из клиентского файла воркера');
      assert.equal(updateApiUrl({ apiUrl: 'http://127.0.0.1:1' }, client), 'http://127.0.0.1:1');
      assert.equal(updateApiUrl({}, { token: 'x'.repeat(32) }), 'http://127.0.0.1:8790', 'без url — loopback');
      return 'служба не передаёт apiUrl; update.mjs берёт адрес из клиентского файла воркера';
    } finally {
      updater.closeAllConnections();
      await new Promise((resolve) => updater.close(resolve));
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  await step('Обновление', 'update.sh не молчит при недоступном API, адрес — из config.json', async () => {
    const script = path.join(process.cwd(), 'update.sh');
    // Синтаксис скрипта корректен (страховка на случай опечатки в условиях errexit).
    execFileSync('bash', ['-n', script], { encoding: 'utf8' });
    const text = fs.readFileSync(script, 'utf8');
    assert.ok(text.includes('api_url_from_config'), 'скрипт читает адрес API из config.json');
    assert.ok(/fail "API не отвечает по/.test(text), 'скрипт явно сообщает причину при недоступном API');
    assert.ok(/проверьте --api-url \/ config\.json/.test(text), 'в ошибке указано, где исправить адрес');
    // Логика адреса из config.json (host + порт), повторяемая отдельно от скрипта.
    const cfgDir = fs.mkdtempSync(path.join(temp, 'cfg-'));
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ host: '100.109.147.20', port: 8790 }));
    const url = execFileSync('node', ['--input-type=module', '-', path.join(cfgDir, 'config.json')], {
      input: `import { readFileSync } from 'node:fs';\nconst c = JSON.parse(readFileSync(process.argv[2], 'utf8'));\nprocess.stdout.write('http://' + c.host + ':' + Number(c.port));\n`,
      encoding: 'utf8',
    }).trim();
    assert.equal(url, 'http://100.109.147.20:8790', 'адрес API — host:port из config.json');
    fs.rmSync(cfgDir, { recursive: true, force: true });
    return 'update.sh синтаксически верен; адрес API берётся из config.json, при недоступности — явная ошибка';
  });

  await step('Зависимости', 'Worktree загружает пакеты своей ветки и восстанавливает ссылки', async () => {
    const fixture = path.join(temp, 'workspace-fixture');
    fs.mkdirSync(path.join(fixture, 'scripts'), { recursive: true });
    // Проект предоставляет собственный helper: контракт воркера — вызвать его для нужного worktree.
    fs.writeFileSync(
      path.join(fixture, 'scripts/worktree-workspaces.mjs'),
      `import fs from 'node:fs'; import path from 'node:path';
export function linkWorkspaces(wt) {
  const packages = { core: 'packages/core', scripts: 'scripts', cli: 'cli', 'pack-server': 'server/pack-server' };
  const dir = path.join(wt, 'node_modules/@tfc');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, rel] of Object.entries(packages)) {
    const link = path.join(dir, name);
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(path.relative(dir, path.join(wt, rel)), link, 'dir');
  }
  return 'workspace-ссылки готовы';
}`,
    );
    const wt = path.join(fixture, 'branch');
    const packages = { core: 'packages/core', scripts: 'scripts', cli: 'cli', 'pack-server': 'server/pack-server' };
    for (const [name, dir] of Object.entries(packages)) {
      fs.mkdirSync(path.join(wt, dir), { recursive: true });
      fs.writeFileSync(
        path.join(wt, dir, 'package.json'),
        JSON.stringify({ name: `@tfc/${name}`, exports: './index.mjs' }),
      );
      fs.writeFileSync(path.join(wt, dir, 'index.mjs'), `export default ${JSON.stringify(dir)};`);
    }
    fs.writeFileSync(
      path.join(wt, 'check.mjs'),
      Object.entries(packages)
        .map(
          ([name, dir], i) =>
            `import value${i} from '@tfc/${name}'; if(value${i} !== ${JSON.stringify(dir)}) process.exit(1);`,
        )
        .join('\n'),
    );
    await prepareWorkspaces(fixture, wt);
    for (const [name, dir] of Object.entries(packages))
      assert.equal(fs.realpathSync(path.join(wt, 'node_modules/@tfc', name)), path.join(wt, dir));
    execFileSync(process.execPath, [path.join(wt, 'check.mjs')]);
    fs.unlinkSync(path.join(wt, 'node_modules/@tfc/core'));
    fs.symlinkSync(repo, path.join(wt, 'node_modules/@tfc/core'), 'dir');
    await prepareWorkspaces(fixture, wt);
    execFileSync(process.execPath, [path.join(wt, 'check.mjs')]);
    return 'все четыре пакета загружаются из ветки, устаревшая ссылка исправляется';
  });

  await step('Зависимости', 'После merge новый пакет установлен, lock и дерево чистые', async () => {
    const root = path.join(temp, 'dependency-fixture');
    fs.mkdirSync(root);
    const main = makeRepo(root);
    fs.writeFileSync(path.join(main, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(
      path.join(main, 'package.json'),
      JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*'] }),
    );
    const npm = (...args) => execFileSync('npm', args, { cwd: main, stdio: 'pipe' });
    npm('install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund');
    git(main, 'add', '.');
    git(main, 'commit', '-m', 'Исходные зависимости');
    git(main, 'checkout', '-b', 'new-dependency');
    fs.mkdirSync(path.join(main, 'packages/new'), { recursive: true });
    fs.writeFileSync(
      path.join(main, 'packages/new/package.json'),
      JSON.stringify({ name: 'new-dependency', version: '1.0.0', main: 'index.js' }),
    );
    fs.writeFileSync(path.join(main, 'packages/new/index.js'), 'module.exports = 515;');
    npm('install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund');
    git(main, 'add', '.');
    git(main, 'commit', '-m', 'Новый пакет');
    git(main, 'checkout', 'main');
    git(main, 'merge', '--no-ff', 'new-dependency', '-m', 'Слияние');
    assert.equal(fs.existsSync(path.join(main, 'node_modules/new-dependency')), false);
    const lock = fs.readFileSync(path.join(main, 'package-lock.json'), 'utf8');
    await prepareMain(main, process.env);
    assert.equal(fs.readFileSync(path.join(main, 'package-lock.json'), 'utf8'), lock);
    assert.equal(git(main, 'status', '--porcelain'), '');
    execFileSync(process.execPath, ['-e', "if(require('new-dependency') !== 515) process.exit(1)"], { cwd: main });
    fs.writeFileSync(path.join(main, 'package.json'), '{broken');
    await assert.rejects(() => prepareMain(main, process.env));
    return 'новая зависимость доступна; lock не изменён; ошибка npm ci останавливает запуск';
  });

  await step('Зависимости', 'Незакоммиченный файл основной копии переносится в каталог попытки', async () => {
    const root = path.join(temp, 'stray-fixture');
    fs.mkdirSync(root);
    const main = makeRepo(root);
    fs.writeFileSync(path.join(main, '.gitignore'), 'trace.log\n');
    git(main, 'add', '.gitignore');
    git(main, 'commit', '-m', 'Игнорируемые файлы');
    fs.mkdirSync(path.join(main, 'docs', 'plans'), { recursive: true });
    fs.writeFileSync(path.join(main, 'docs', 'plans', 'план.md'), 'план\n');
    fs.writeFileSync(path.join(main, 'trace.log'), 'локальный\n');
    fs.appendFileSync(path.join(main, 'README.md'), 'изменено\n');
    const stray = path.join(root, 'attempt', 'main-clone-stray');
    const { moved, failed } = await setAsideUntracked(main, stray);
    assert.deepEqual(moved, ['docs/plans/план.md']);
    assert.deepEqual(failed, []);
    assert.equal(fs.readFileSync(path.join(stray, 'docs', 'plans', 'план.md'), 'utf8'), 'план\n');
    assert.equal(fs.existsSync(path.join(main, 'docs')), false, 'опустевшие каталоги убраны из основной копии');
    assert.equal(fs.readFileSync(path.join(main, 'trace.log'), 'utf8'), 'локальный\n', 'игнорируемый файл на месте');
    assert.equal(fs.readFileSync(path.join(main, 'README.md'), 'utf8'), 'base\nизменено\n');
    // Помощник git обрезает пробелы: « M README.md» читается как «M README.md».
    assert.equal(git(main, 'status', '--porcelain'), 'M README.md', 'изменённый отслеживаемый файл не тронут');
    assert.deepEqual(await setAsideUntracked(main, stray), { moved: [], failed: [] }, 'чистая копия переносов не даёт');
    return 'файл сохранён с тем же содержимым и именем; игнорируемый и изменённый файлы не тронуты';
  });

  await step('Гигиена основной копии', 'Раннер восстанавливает только подтверждённый след', async () => {
    const fx = makeRunnerFixture(path.join(temp, 'known-clone-cleanup'));
    fs.appendFileSync(path.join(fx.repo, '.git/info/exclude'), '\n.claude/worktrees/\n');
    const worktree = path.join(fx.repo, '.claude/worktrees/ocw-served-1');
    git(fx.repo, 'worktree', 'add', '-b', 'feat/ocw-served-1', worktree, 'HEAD');
    const old = 'подтверждённый след\n';
    for (const file of ['README.md', 'trace.txt']) {
      fs.writeFileSync(path.join(worktree, file), old);
      fs.writeFileSync(path.join(fx.repo, file), old);
    }
    git(worktree, 'add', '.');
    git(worktree, 'commit', '-m', 'Обслуженная работа');
    const manifest = {
      version: 1,
      repo: fx.repo,
      worktree,
      baseHead: git(fx.repo, 'rev-parse', 'HEAD'),
      sourceCommit: git(worktree, 'rev-parse', 'HEAD'),
      sourceTree: git(worktree, 'rev-parse', 'HEAD^{tree}'),
      files: ['README.md', 'trace.txt'].map((file) => observeOwnedMainFile(fx.repo, file)),
    };
    const run = fx.run('known-clone-cleanup', {}, { ownedMainCleanup: manifest });
    assert.equal(run.result.setupBlocked, undefined, run.result.error);
    assert.equal(fs.readFileSync(path.join(fx.repo, 'README.md'), 'utf8'), 'base\n');
    assert.equal(fs.existsSync(path.join(fx.repo, 'trace.txt')), false);
    assert.equal(run.journal.find((entry) => entry.event === 'known-cleanup-plan')?.status, 'info');
    assert.equal(run.journal.find((entry) => entry.event === 'known-cleanup')?.status, 'ok');
    assert.ok(run.journal.some((entry) => entry.stage === 'tracker' && entry.event === 'start'));
    return 'реальный runner под существующим замком очистил два известных пути и дошёл до трекера';
  });

  await step('Гигиена основной копии', 'Чужая правка и старый скрипт гигиены не запускают очистку', async () => {
    const fx = addRepairService(makeRunnerFixture(path.join(temp, 'unknown-clone-cleanup')));
    git(fx.repo, 'fetch', path.join(fx.remotes, 'plans.git'), 'main');
    git(fx.repo, 'merge', '--ff-only', 'FETCH_HEAD');
    setRepair(fx, { code: 0, restore: true });
    const text = 'правка автора\n';
    fs.writeFileSync(path.join(fx.repo, 'README.md'), text);
    fs.writeFileSync(path.join(fx.repo, 'keep.txt'), text);
    const run = fx.run('unknown-clone-cleanup');
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.result.setupBlocked, true);
    assert.equal(run.result.agentStarted, false);
    assert.equal(run.worktrees, 1);
    assert.match(run.result.error, /без подтверждённого происхождения/);
    assert.deepEqual(repairCalls(fx), []);
    for (const file of ['README.md', 'keep.txt']) assert.equal(fs.readFileSync(path.join(fx.repo, file), 'utf8'), text);
    return 'даже работающий старый --repair-main не запускается, файлы не перемещаются и не переписываются';
  });

  await step('Гигиена основной копии', 'Расхождение истории main не вызывает общий reset', async () => {
    const fx = addRepairService(makeRunnerFixture(path.join(temp, 'divergent-clone-cleanup')));
    fs.writeFileSync(path.join(fx.repo, 'mine.txt'), 'локальная работа\n');
    git(fx.repo, 'add', 'mine.txt');
    git(fx.repo, 'commit', '-m', 'Локальная работа');
    const localHead = git(fx.repo, 'rev-parse', 'HEAD');
    git(fx.repo, 'branch', 'keep-local', localHead);
    const run = fx.run('divergent-clone-cleanup');
    assert.equal(run.result.setupBlocked, true);
    assert.match(run.result.error, /историю main, основная копия не сбрасывалась/);
    assert.equal(git(fx.repo, 'rev-parse', 'HEAD'), localHead);
    assert.equal(fs.readFileSync(path.join(fx.repo, 'mine.txt'), 'utf8'), 'локальная работа\n');
    return 'локальный коммит и файлы сохранены, решение истории остаётся оператору';
  });

  await step(
    'Гигиена основной копии',
    'Коммит только на локальном main не сбрасывается и не объявляется без веток',
    async () => {
      const fx = addRepairService(makeRunnerFixture(path.join(temp, 'local-only-main-commit')));
      fs.writeFileSync(path.join(fx.repo, 'only-local.txt'), 'только на локальном main\n');
      git(fx.repo, 'add', 'only-local.txt');
      git(fx.repo, 'commit', '-m', 'Только на локальном main');
      const localHead = git(fx.repo, 'rev-parse', 'HEAD');
      // origin/main уходит вперёд отдельным коммитом — main и origin/main расходятся, merge --ff-only упадёт
      advanceRemote(fx.root, fx.remotes, 'plans');
      git(fx.repo, 'fetch', path.join(fx.remotes, 'plans.git'), '+main:refs/remotes/origin/main');
      const run = fx.run('local-only-main-commit');
      assert.equal(run.result.setupBlocked, true);
      assert.match(run.result.error, /достижимы только из локальной main/);
      assert.match(run.result.error, /их нет в origin и в других ветках/);
      assert.ok(!run.result.error.includes('не принадлежат ни одной ветке'), run.result.error);
      assert.equal(git(fx.repo, 'rev-parse', 'HEAD'), localHead);
      assert.equal(fs.readFileSync(path.join(fx.repo, 'only-local.txt'), 'utf8'), 'только на локальном main\n');
      return 'локальный коммит и файл на месте, ошибка не утверждает отсутствие веток';
    },
  );

  await step('Попытка', 'Таймаут завершает попытку и задача ссылается на неё', async () => {
    const task = worker.store.add('tfc-plans', 'Dev-задача #1 «Проверка» — dev_get id=1');
    await worker.launch(worker.store.get(task.id));
    const running = worker.store.get(task.id);
    const attempt = running.attempts.at(-1);
    attempt.activeMs = config.timeoutMs + 1000;
    executor.state[attempt.unit] = {
      LoadState: 'loaded',
      ActiveState: 'active',
      SubState: 'running',
      Result: 'success',
    };
    await worker.reconcile(running);
    const after = worker.store.get(task.id);
    assert.equal(after.status, 'failed');
    assert.equal(after.attempts.at(-1).outcome, 'failed');
    assert.equal(after.attempts.at(-1).reason, 'timeout');
    assert.equal(after.result.attempt, attempt.number, 'итог задачи должен ссылаться на актуальную попытку');
    assert.equal(after.result.outcome, 'failed');
    const stored = worker.store.attemptResult(task.id, attempt.number);
    assert.equal(stored.outcome, 'failed');
    assert.equal(stored.reason, 'timeout');
    return `попытка ${attempt.number}: ${stored.outcome}/${stored.reason}`;
  });

  await step('Попытка', 'Результат попытки неизменяем', async () => {
    const task = worker.store.list().at(-1);
    const attempt = task.attempts.at(-1);
    const before = worker.store.attemptResult(task.id, attempt.number);
    worker.store.finalizeAttempt(task.id, attempt.number, {
      outcome: 'completed',
      reason: 'completed',
      result: { ok: true },
    });
    const after = worker.store.attemptResult(task.id, attempt.number);
    assert.equal(after.outcome, before.outcome, 'первая финализация должна побеждать');
    assert.equal(after.reason, before.reason);
    return 'повторная финализация не меняет результат';
  });

  await step('Попытка', 'Отмена показывает отменённую попытку, а не результат прошлой', async () => {
    const task = worker.store.list().at(-1);
    // Вторая попытка: worktree настоящий, чтобы отмена сняла его и сохранила архив
    const worktree = path.join(repo, '.claude', 'worktrees', `ocw-${task.id.replaceAll('-', '')}-2`);
    git(repo, 'worktree', 'add', '-b', `feat/ocw-1-contract-2`, worktree, 'main');
    fs.writeFileSync(path.join(worktree, 'черновик.txt'), 'незакоммичено\n');
    const attempt = {
      number: 2,
      unit: `ocw-${task.id.replaceAll('-', '')}-2.service`,
      dir: path.join(config.stateDir, 'runs', task.id, '2'),
      worktree,
      branch: `feat/ocw-1-contract-2`,
      startedAt: Date.now(),
      activeMs: 1000,
      resourceMode: null,
    };
    fs.mkdirSync(attempt.dir, { recursive: true, mode: 0o700 });
    worker.store.update(task.id, {
      status: 'running',
      attempts: [...worker.store.get(task.id).attempts, attempt],
      result: { attempt: 1, outcome: 'failed', reason: 'timeout', ok: false, error: 'старый результат' },
    });
    executor.state[attempt.unit] = {
      LoadState: 'loaded',
      ActiveState: 'active',
      SubState: 'running',
      Result: 'success',
    };
    const cancelled = await worker.cancel(task.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.result.attempt, 2, 'итог должен ссылаться на отменённую попытку');
    assert.equal(cancelled.result.outcome, 'cancelled');
    assert.notEqual(cancelled.result.error, 'старый результат');
    const first = worker.store.attemptResult(task.id, 1);
    assert.equal(first.outcome, 'failed', 'результат первой попытки остаётся своим');
    assert.ok(fs.existsSync(path.join(attempt.dir, 'cancelled-worktree.tar.gz')), 'архив отмены должен остаться');
    return 'итог: попытка 2, отмена; результат попытки 1 не изменился';
  });

  await step('Восстановление', 'Отменённый worktree восстанавливается из архива', async () => {
    const task = worker.store.list().at(-1);
    const attempt = task.attempts.at(-1);
    const restored = await restoreCancelledAttempt(config.projects['tfc-plans'], attempt);
    assert.equal(restored.restored, true);
    assert.ok(fs.existsSync(path.join(restored.worktree, 'черновик.txt')), 'незакоммиченный файл должен вернуться');
    const status = git(restored.worktree, 'status', '--porcelain');
    assert.match(status, /черновик\.txt/);
    return `worktree ${restored.worktree} восстановлен, изменений в нём: ${status.split('\n').length}`;
  });

  await step('Восстановление', 'Продолжение сохраняет историю попыток', async () => {
    const task = worker.store.list().at(-1);
    const attempt = task.attempts.at(-1);
    // Сессия OpenCode в журнале — по ней продолжение понимает, что возобновлять
    fs.writeFileSync(
      path.join(attempt.dir, 'output.log'),
      JSON.stringify({ sessionID: 'ses_contract123', type: 'text' }) + '\n',
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(attempt.dir, 'base.txt'), git(repo, 'rev-parse', 'HEAD'), { mode: 0o600 });
    const opencode = makeOpencode(temp, [{ id: 'ses_contract123', directory: attempt.worktree }]);
    worker.config.opencode = opencode;
    const scheduled = await worker.retry(task.id, { resume: true });
    assert.equal(scheduled.status, 'pending');
    assert.equal(scheduled.attempts.length, task.attempts.length, 'история попыток не должна теряться');
    assert.equal(scheduled.recovery.sessionId, 'ses_contract123');
    assert.equal(scheduled.recovery.from, attempt.number);
    return `продолжение из попытки ${attempt.number}, попыток в записи: ${scheduled.attempts.length}`;
  });

  await step('Журнал', 'Логи читаются целиком курсором, строки не рвутся', async () => {
    const task = worker.store.list().at(-1);
    const attempt = task.attempts.at(-1);
    const lines = Array.from({ length: 40 }, (_, i) => JSON.stringify({ i, text: 'строка '.repeat(20) }));
    const content = lines.join('\n') + '\n';
    fs.writeFileSync(path.join(attempt.dir, 'output.log'), content, { mode: 0o600 });
    let offset = 0;
    let collected = '';
    let guard = 0;
    for (;;) {
      const chunk = worker.logs(task.id, { attempt: attempt.number, offset, limit: 512 });
      assert.ok(chunk.text.length > 0 || chunk.complete, 'пустой кусок при незавершённом чтении');
      if (chunk.text && !chunk.complete)
        assert.ok(chunk.text.endsWith('\n'), 'кусок должен обрываться на границе строки');
      collected += chunk.text;
      offset = chunk.next;
      if (chunk.complete) break;
      if ((guard += 1) > 200) throw new Error('чтение не завершилось');
    }
    assert.equal(collected, content, 'всё содержимое журнала должно читаться без потерь');
    assert.equal(collected.split('\n').filter(Boolean).length, lines.length);
    const filtered = worker.logs(task.id, { attempt: attempt.number, offset: 0, limit: 1 << 20, filter: '"i":7' });
    assert.equal(filtered.text.split('\n').filter(Boolean).length, 1, 'фильтр должен оставлять одну строку');
    return `прочитано ${collected.length} байт за ${guard + 1} курсоров`;
  });

  await step('Журнал', 'Стадии и вызовы инструментов пишутся отдельными потоками', async () => {
    const task = worker.store.list().at(-1);
    const attempt = task.attempts.at(-1);
    const journal = path.join(attempt.dir, 'journal.jsonl');
    fs.appendFileSync(
      journal,
      JSON.stringify({ at: Date.now(), stage: 'tool', event: 'call', status: 'ok', detail: 'shell: npm test' }) + '\n',
      { mode: 0o600 },
    );
    const tools = path.join(attempt.dir, 'tools.jsonl');
    fs.appendFileSync(tools, JSON.stringify({ at: Date.now(), name: 'bash', title: 'npm test', status: 'ok' }) + '\n', {
      mode: 0o600,
    });
    const journalChunk = worker.logs(task.id, { attempt: attempt.number, stream: 'journal', limit: 1 << 20 });
    assert.match(journalChunk.text, /"stage":"tool"/);
    const toolsChunk = worker.logs(task.id, { attempt: attempt.number, stream: 'tools', limit: 1 << 20 });
    assert.match(toolsChunk.text, /"name":"bash"/);
    return 'журнал стадий и история инструментов читаются отдельно';
  });

  await step('Диагностика', 'Диагностика показывает попытки, артефакты и повтор шага', async () => {
    const task = worker.store.list().at(-1);
    const attempt = task.attempts.at(-1);
    const failure = JSON.stringify({
      at: Date.now(),
      stage: 'tool',
      event: 'call',
      status: 'error',
      detail: 'fetch https://example.com/api?section=stand',
      error: {
        message: 'fetch failed',
        cause: { code: 'ECONNREFUSED', message: 'fetch failed' },
        endpoint: 'https://example.com/api',
      },
    });
    fs.appendFileSync(path.join(attempt.dir, 'journal.jsonl'), `${failure}\n`, { mode: 0o600 });
    fs.appendFileSync(path.join(attempt.dir, 'journal.jsonl'), `${failure}\n`, { mode: 0o600 });
    const diagnosis = await worker.diagnose(task.id);
    assert.equal(diagnosis.task.id, task.id);
    assert.ok(diagnosis.attempts.length >= 2, 'все попытки должны быть видны');
    assert.ok(diagnosis.attempts.at(-1).artifacts.length > 0, 'артефакты должны быть перечислены');
    assert.equal(diagnosis.loop.detected, true, 'повтор одного шага без прогресса должен распознаваться');
    assert.match(diagnosis.loop.reason, /example\.com/);
    return `попыток: ${diagnosis.attempts.length}, повтор: ${diagnosis.loop.repeats}`;
  });

  await step('Повтор шага', 'Повтор с прогрессом зацикливанием не считается', async () => {
    const attempts = [
      {
        number: 1,
        journal: [
          { at: 1, stage: 'tool', event: 'call', status: 'error', detail: 'fetch https://example.com/api' },
          { at: 2, stage: 'check', event: 'ok', status: 'ok', detail: 'тесты прошли' },
          { at: 3, stage: 'tool', event: 'call', status: 'error', detail: 'fetch https://example.com/api' },
        ],
        commits: 1,
      },
    ];
    const loop = detectLoop(attempts);
    assert.equal(loop.detected, false, 'между повторами был прогресс — это не зацикливание');
    const stalled = detectLoop([
      {
        number: 1,
        journal: [
          { at: 1, stage: 'tool', event: 'call', status: 'error', detail: 'fetch https://example.com/api' },
          { at: 2, stage: 'tool', event: 'call', status: 'error', detail: 'fetch https://example.com/api' },
        ],
        commits: 0,
      },
    ]);
    assert.equal(stalled.detected, true);
    assert.equal(stalled.repeats, 2);
    return 'прогресс отличает повтор от зацикливания';
  });

  await step('Сбой сети', 'Сетевой сбой после старта агента назначает продолжение сессии', async () => {
    const task = worker.store.add('tfc-plans', 'Dev-задача #2 «Сбой сети» — dev_get id=2');
    await worker.launch(worker.store.get(task.id));
    const attempt = crashAttempt(worker, executor, repo, temp, task.id);
    await worker.reconcile(worker.store.get(task.id));
    const after = worker.store.get(task.id);
    assert.equal(after.status, 'pending', 'сбой сети не снимает задачу с очереди');
    assert.equal(after.recovery?.sessionId, 'ses_net1', 'назначено продолжение сессии');
    assert.equal(after.recovery?.from, attempt.number);
    assert.equal(after.retryCount, 1, 'продолжение расходует попытку');
    assert.ok(after.notBefore > Date.now() - 2000, 'запуск продолжения — с задержкой');
    await worker.launch(after);
    const launched = worker.store.get(task.id);
    assert.equal(launched.attempts.length, 2);
    assert.equal(launched.attempts[1].recovery?.sessionId, 'ses_net1');
    assert.equal(launched.attempts[1].branch, attempt.branch, 'ветка продолжения — прежняя');
    assert.equal(launched.attempts[1].worktree, attempt.worktree, 'worktree продолжения — прежний');
    assert.ok(executor.started.includes(launched.attempts[1].unit), 'unit продолжения запущен');
    return `попытка 2 продолжает сессию попытки 1 в ${attempt.branch}`;
  });

  await step('Сбой сети', 'Предел попыток останавливает автопродолжение', async () => {
    const task = worker.store.add('tfc-plans', 'Dev-задача #3 «Сбой сети» — dev_get id=3');
    await worker.launch(worker.store.get(task.id));
    await crashAttempt(worker, executor, repo, temp, task.id);
    worker.store.update(task.id, { retryCount: config.maxAttempts - 1 });
    await worker.reconcile(worker.store.get(task.id));
    const after = worker.store.get(task.id);
    assert.equal(after.status, 'failed', 'после предела попыток — финальный сбой');
    assert.equal(after.recovery ?? null, null, 'продолжение не назначается');
    assert.equal(after.result.attempt, 1, 'итог ссылается на погасшую попытку');
    return `попыток ${after.attempts.length}, статус ${after.status}`;
  });

  await step('Сбой сети', 'Одно подтверждённое сетевое автопродолжение не открывает второй запуск', async () => {
    const task = worker.store.add('tfc-plans', 'Dev-задача #4 «Сбой сети» — dev_get id=4');
    await worker.launch(worker.store.get(task.id));
    await crashAttempt(worker, executor, repo, temp, task.id);
    await worker.reconcile(worker.store.get(task.id));
    assert.equal(worker.store.get(task.id).status, 'pending');
    await worker.launch(worker.store.get(task.id));
    await crashAttempt(worker, executor, repo, temp, task.id);
    await worker.reconcile(worker.store.get(task.id));
    const after = worker.store.get(task.id);
    assert.equal(after.status, 'failed', 'повторное автопродолжение запрещено');
    assert.equal(after.attempts.length, 2);
    assert.equal(after.recovery, null);
    return 'единственное автопродолжение не создаёт третью попытку';
  });

  await step(
    'Инстанс',
    'Такт передаёт модель и профили исполнителям, неподходящая модель не расходует попытку',
    async () => {
      const fixture = makeWorker(path.join(temp, 'instance-model'), { repo, extra: { modelTier: 'S' } });
      const { worker: w, config: c, executor: ex } = fixture;
      try {
        w.sensor = () => ({ availableMiB: 8000, swapFreeMiB: 2000, memoryPsi: 0, checkedAt: Date.now() });
        w.providerReady = async () => true;
        w.checkOpencodeVersion = async () => {};
        w.ensureModel = async () => ({ ok: true });
        w.normalSince = Date.now() - 60000;
        const task = w.store.add('tfc-plans', 'Dev-задача #91 «Модель инстанса» — dev_get id=91');
        w.model.delegation = {
          S: [{ id: 'foreign/model', provider: 'freellmapi', fullModel: 'freellmapi/foreign/model', ok: true }],
        };
        await w.tick();
        const blocked = w.store.get(task.id);
        assert.equal(blocked.status, 'blocked', 'чужой провайдер не подменяет модель слота');
        assert.equal(blocked.attempts.length, 0, 'неподходящая модель не создаёт попытку');
        assert.equal(blocked.retryCount ?? 0, 0);
        assert.equal(ex.started.length, 0);
        const selected = {
          id: 'contract/selected',
          provider: 'nvidia',
          fullModel: 'nvidia/contract/selected',
          ok: true,
        };
        w.model.delegation = {
          S: [{ id: 'contract/slower', provider: 'nvidia', fullModel: 'nvidia/contract/slower', ok: true }, selected],
          A: [{ id: 'contract/unavailable', provider: 'nvidia', fullModel: 'nvidia/contract/unavailable', ok: false }],
        };
        w.model.selection = selected;
        await w.tick();
        const running = w.store.get(task.id);
        assert.equal(running.status, 'running');
        assert.equal(running.slot, 0);
        assert.equal(running.attempts.length, 1);
        assert.equal(running.attempts[0].model, selected.fullModel);
        const input = JSON.parse(fs.readFileSync(path.join(running.attempts[0].dir, 'input.json'), 'utf8'));
        assert.deepEqual(input.config.modelDelegation, w.model.delegation);
        const oc = JSON.parse(fs.readFileSync(path.join(c.agentHome, '.config/opencode/opencode.json'), 'utf8'));
        assert.equal(oc.agents['ocw-advisor'].model, selected.fullModel);
        assert.equal(oc.agents['ocw-tier-s'].model, 'nvidia/contract/slower');
        assert.ok(oc.providers.nvidia.models['contract/slower'], 'модель исполнителя зарегистрирована до старта');
        assert.ok(oc.providers.nvidia.models['contract/selected'], 'модель ведущего зарегистрирована до старта');
        assert.equal(oc.agents['ocw-tier-a'], undefined, 'неуспешная проба не создаёт профиль исполнителя');
        assert.doesNotThrow(() => ensureAdvisorAgents(c, null), 'пустой подбор не роняет настройку профилей');
        return 'неподходящий провайдер ожидает без попытки; доступная модель запускает инстанс с профилями и делегированием';
      } finally {
        w.store.close();
      }
    },
  );

  await step('Systemd restart', 'Неизвестный и ложный not-found не освобождают слот после перезапуска', async () => {
    const fixture = makeWorker(path.join(temp, 'restart-hold-slot'), {
      repo,
      timeoutMs: 1200000,
      extra: { freellmapiEnabled: true, freellmapiKey: 'fixture-disconnected-free-key', settleMs: 1000 },
    });
    let w = fixture.worker;
    const ex = fixture.executor;
    const realNow = Date.now;
    let now = realNow() + 2000;
    try {
      const first = w.store.add('tfc-plans', 'Dev-задача #961 «Исполнитель жив» — dev_get id=961');
      await w.launch(w.store.get(first.id));
      const attempt = w.store.get(first.id).attempts.at(-1);
      const next = w.store.add('tfc-plans', 'Dev-задача #962 «Следующая задача» — dev_get id=962');
      w.store.close();
      w = new Worker(fixture.config, ex);
      Date.now = () => now;
      w.sensor = () => ({ availableMiB: 8000, swapFreeMiB: 2000, memoryPsi: 0, checkedAt: now });
      w.normalSince = now - 60_000;
      w.providerReady = async () => true;
      w.freellmapiReady = async () => false;
      w.checkOpencodeVersion = async () => {};
      w.ensureAvailability = async () => {};
      w.ensureModel = async () => ({ ok: true, model: fixture.config.model });
      w.nextReady = async ({ provider } = {}) => (!provider || provider === 'nvidia' ? w.store.get(next.id) : null);
      let s = null;
      let inspected = 0;
      ex.inspect = async () => {
        inspected++;
        if (s === null) throw Error('manager temporarily unavailable');
        return s;
      };
      ex.runnerPresence = () => true;
      for (let i = 0; i < 10; i++) {
        if (i === 1) s = { ActiveState: 'inactive', SubState: 'dead' }; // неполный ответ
        await w.tick();
        const current = w.store.get(first.id);
        const observation = current.attempts.at(-1).systemdObservation;
        assert.equal(current.status, 'running');
        assert.equal(observation.kind, 'unknown');
        assert.ok(observation.observations <= 5 && observation.nextAt - now <= 15000);
        assert.equal(w.activeByProvider().nvidia.systemdObservation.kind, 'unknown');
        const count = inspected;
        await w.tick();
        assert.equal(inspected, count, 'не опрашивать до следующего срока');
        now = observation.nextAt;
      }
      s = { LoadState: 'not-found', ActiveState: 'inactive', SubState: 'dead', MainPID: '0' };
      await w.tick();
      let observation = w.store.get(first.id).attempts.at(-1).systemdObservation;
      assert.equal(observation.kind, 'unloaded-unverified', 'скан видит прежний процесс');
      now = observation.nextAt;
      s = { LoadState: 'loaded', ActiveState: 'active', SubState: 'running', MainPID: '12345' };
      await w.tick();
      assert.equal(w.store.get(first.id).status, 'running');
      assert.equal(w.store.get(first.id).attempts.at(-1).systemdObservation, undefined);
      assert.equal(w.store.get(next.id).attempts.length, 0);
      assert.deepEqual(ex.started, [attempt.unit], 'другой NVIDIA unit не запущен');
      assert.equal(w.store._busyProviders().has(0), true);
      s = { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', MainPID: '0', Result: 'success' };
      fs.writeFileSync(path.join(attempt.dir, 'result.json'), JSON.stringify({ ok: true }));
      await w.reconcile(w.store.get(first.id));
      assert.equal(w.store.get(first.id).status, 'completed', 'подтверждённый терминал завершает результат');
      assert.equal(w.store._busyProviders().has(0), false);
      return 'неопределённость, потеря unit и тот же активный процесс переживают restart без второго NVIDIA-запуска';
    } finally {
      Date.now = realNow;
      w.store.close();
    }
  });

  await step(
    'Systemd restart',
    'Подтверждённый терминал ждёт результат, реальное отсутствие ограничено выдержкой',
    async () => {
      const { worker: w, executor: ex } = makeWorker(path.join(temp, 'restart-terminal-grace'), { repo });
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        for (const load of ['loaded', 'not-found']) {
          const task = w.store.add('tfc-plans', `Dev-задача #${load === 'loaded' ? 963 : 964} «Systemd ${load}»`);
          await w.launch(w.store.get(task.id));
          const get = () => w.store.get(task.id);
          const a = get().attempts.at(-1);
          ex.state[a.unit] = { LoadState: load, ActiveState: 'inactive', SubState: 'dead', MainPID: '0' };
          ex.runnerPresence = () => false;
          if (load === 'not-found') now += 16000;
          await w.reconcile(get());
          const seen = get().attempts.at(-1).systemdObservation;
          assert.equal(seen.kind, load === 'loaded' ? 'terminal' : 'unloaded');
          assert.equal(get().status, 'running');
          if (load === 'loaded') {
            now += 5001;
          } else {
            now += 15001;
            await w.reconcile(get());
            assert.equal(get().status, 'running', 'одного отрицательного наблюдения недостаточно');
            now = get().attempts.at(-1).systemdObservation.nextAt;
          }
          await w.reconcile(get());
          assert.equal(get().status, 'failed');
          assert.match(get().result.error, /Попытка прервана без результата/);
          assert.equal(w.store._busyProviders().has(0), false);
        }
        return 'достоверная остановка без результата выдерживает grace; действительно исчезнувший unit проверен повторно';
      } finally {
        Date.now = realNow;
        w.store.close();
      }
    },
  );

  await step('Снимок #971', 'Точный retained lifecycle и запреты проверяются через worker.reconcile', async () => {
    for (const scenario of [
      'disabled',
      'success',
      'first-read-failure',
      'false-first-bind',
      'lost-start-reply',
      'restart-before-bind',
      'missing-binding',
      'stale-boot',
      'wrong-identity',
      'cancel',
      'failure',
      'live-child',
      'unknown-presence',
      'unloaded',
    ]) {
      const { worker: w, executor: ex } = makeWorker(path.join(temp, 'trusted-' + scenario), { repo });
      try {
        if (scenario !== 'disabled')
          w.config.trustedScreenshotCanary = { runtimeSeconds: 30, memoryMiB: 512, swapMiB: 0 };
        w.trustedUnits.bootId = () => 'cccccccc-cccc-cccc-cccc-cccccccccccc';
        const row = w.store.add('tfc-plans', 'Dev-задача #971 «Synthetic screenshot» — dev_get id=971');
        w.store.update(row.id, { queueGeneration: 4 });
        w.trustedScreenshot.access = [
          { project: row.project, devId: row.devId, fixtureId: 'worker-dashboard', manifestSha256: 'a'.repeat(64) },
        ];
        let launches = 0;
        w.trustedScreenshot.capture = async (payload) => {
          launches++;
          return { receipt: { ...payload, pngSha256: 'b'.repeat(64) }, bytes: Buffer.from('mock transport result') };
        };
        ex.runnerPresence = () => (scenario === 'unknown-presence' ? null : scenario === 'live-child');
        const originalStart = ex.start.bind(ex),
          originalInspect = ex.inspect.bind(ex);
        let reads = 0;
        ex.inspect = async (...args) => {
          if (++reads === 1 && ['first-read-failure', 'lost-start-reply'].includes(scenario)) throw Error('temporary');
          return originalInspect(...args);
        };
        ex.start = async (...args) => {
          assert.equal(args[3].retainResult, scenario !== 'disabled');
          await originalStart(...args);
          if (scenario === 'restart-before-bind') w.trustedUnits.startScopes.clear();
          if (scenario === 'lost-start-reply') throw Error('known live lost reply');
        };
        if (scenario === 'false-first-bind') {
          const bind = w.trustedUnits.bind.bind(w.trustedUnits);
          let first = true;
          w.trustedUnits.bind = (...args) => {
            if (first) {
              first = false;
              return false;
            }
            return bind(...args);
          };
        }
        let modes = 0;
        ex.mode = async () => modes++;
        await w.launch(w.store.get(row.id));
        const running = w.store.get(row.id),
          attempt = running.attempts.at(-1);
        fs.writeFileSync(
          path.join(attempt.dir, 'result.json'),
          JSON.stringify({ ok: true, trustedScreenshot: { fixtureId: 'runner-forged' } }),
        );
        await w.reconcile(running);
        assert.equal(launches, 0);
        if (scenario === 'restart-before-bind') {
          assert.equal(modes, 0);
          assert.equal(ex.stopped.length, 0);
          await assert.rejects(w.cancelTask(row.id), /Идентичность/);
          assert.equal(ex.stopped.length, 0);
          w.store.update(row.id, { cancelRequested: false });
        }
        ex.state[attempt.unit] = {
          ...ex.state[attempt.unit],
          ActiveState: 'active',
          SubState: 'exited',
          MainPID: '0',
          ExecMainCode: '1',
          ExecMainStatus: '0',
        };
        if (scenario === 'disabled')
          Object.assign(ex.state[attempt.unit], { ActiveState: 'inactive', SubState: 'dead' });
        if (scenario === 'missing-binding') {
          w.store.db.prepare('DELETE FROM trusted_unit_lifecycle').run();
          Object.assign(ex.state[attempt.unit], { ActiveState: 'inactive', SubState: 'dead' });
        }
        if (scenario === 'stale-boot') w.trustedUnits.bootId = () => 'dddddddd-dddd-dddd-dddd-dddddddddddd';
        if (scenario === 'wrong-identity') ex.state[attempt.unit].InvocationID = 'd'.repeat(32);
        if (scenario === 'cancel') w.store.update(row.id, { cancelRequested: true });
        if (scenario === 'failure')
          Object.assign(ex.state[attempt.unit], {
            ActiveState: 'failed',
            SubState: 'failed',
            Result: 'exit-code',
            ExecMainStatus: '7',
          });
        if (scenario === 'unloaded')
          Object.assign(ex.state[attempt.unit], { LoadState: 'not-found', ActiveState: 'inactive', SubState: 'dead' });
        await w.reconcile(w.store.get(row.id));
        assert.equal(
          launches,
          ['success', 'first-read-failure', 'false-first-bind', 'lost-start-reply'].includes(scenario) ? 1 : 0,
          scenario,
        );
        if (['live-child', 'unknown-presence'].includes(scenario))
          assert.equal(
            w.store.get(row.id).status,
            'running',
            'Неподтверждённое отсутствие процесса не освобождает слот',
          );
        const saved = w.store.attemptResult(row.id, attempt.number);
        if (['success', 'first-read-failure', 'false-first-bind', 'lost-start-reply'].includes(scenario)) {
          assert.equal(saved.result.trustedScreenshot.status, 'captured');
          assert.ok(w.trustedUnits.row(w.store.get(row.id), attempt, true).cleaned);
          await w.reconcile(w.store.get(row.id));
          assert.equal(launches, 1, 'Повтор finalization не повторяет capture');
        } else if (saved) {
          if (scenario === 'restart-before-bind')
            assert.equal(saved.result.ok, true, 'Runner outcome не зависит от PNG');
          assert.notEqual(saved.result.trustedScreenshot?.status, 'captured', scenario);
        }
      } finally {
        w.store.close();
      }
    }
    return 'Быстрый retained success, запрет forged runner PNG, stale/missing/cancel/failure/live/unloaded и повтор';
  });

  await step('Ожидание стенда', 'Давление памяти не сокращает ожидание стенда, общие пределы сохраняются', async () => {
    const scenarios = [
      { name: 'stand', signal: true, mode: 'pressure', ageMs: 360000, expected: 'running' },
      {
        name: 'no-signal',
        signal: false,
        mode: 'pressure',
        ageMs: 360000,
        expected: 'failed',
        reason: 'memory-idle',
        memoryIdle: true,
      },
      { name: 'normal-limit', signal: true, mode: 'pressure', ageMs: 3600001, expected: 'failed', reason: 'idle' },
      { name: 'critical', signal: true, mode: 'critical', ageMs: 360000, expected: 'failed', reason: 'memory' },
      {
        name: 'hard-limit',
        signal: true,
        mode: 'pressure',
        ageMs: 360000,
        exhausted: true,
        expected: 'failed',
        reason: 'timeout',
      },
    ];
    for (const scenario of scenarios) {
      const { worker: w, executor: ex } = makeWorker(path.join(temp, `stand-wait-${scenario.name}`), {
        repo,
        timeoutMs: 43200000,
        extra: { idleTimeoutMs: 3600000, memoryIdleTimeoutMs: 300000, memoryIdleAutoResume: true },
      });
      try {
        ex.runnerPresence = () => false;
        const stop = ex.stop.bind(ex);
        ex.stop = async (unit) => {
          await stop(unit);
          ex.state[unit].MainPID = '0';
        };
        const task = w.store.add('tfc-plans', 'Dev-задача #95 «Ожидание стенда» — dev_get id=95');
        await w.launch(w.store.get(task.id));
        const running = w.store.get(task.id);
        const attempt = running.attempts.at(-1);
        fs.writeFileSync(path.join(attempt.dir, 'progress.json'), JSON.stringify({ waitingForStand: scenario.signal }));
        const heartbeat = path.join(attempt.dir, 'heartbeat');
        fs.writeFileSync(heartbeat, 'progress');
        const old = new Date(Date.now() - scenario.ageMs);
        fs.utimesSync(heartbeat, old, old);
        ex.state[attempt.unit].MemoryCurrent = String(1024 * 1024 * 1024);
        w.sample = { mode: scenario.mode, availableMiB: 4096, memoryPsi: 15 };
        w.criticalSince = Date.now() - w.config.criticalGraceMs - 1000;
        if (scenario.exhausted) attempt.activeMs = w.config.timeoutMs + 1;
        await w.reconcile(running);
        const after = w.store.get(task.id);
        assert.equal(after.status, scenario.expected, scenario.name);
        if (scenario.reason) assert.equal(after.result.reason, scenario.reason, scenario.name);
        if (scenario.reason === 'idle' || scenario.memoryIdle) {
          const outcome = w.store.attemptResult(task.id, attempt.number).result;
          assert.equal(outcome.interruption.kind, 'controller-idle', scenario.name);
          assert.equal(outcome.interruption.shortenedByMemoryPressure, Boolean(scenario.memoryIdle), scenario.name);
          assert.equal(outcome.retryable, false, scenario.name);
          assert.equal(outcome.resumeable, false, scenario.name);
          assert.equal(outcome.interruption.nextAction, 'manual-session-review', scenario.name);
          assert.equal(Boolean(after.recovery), false, scenario.name);
        }
        assert.equal(ex.stopped.length, scenario.expected === 'failed' ? 1 : 0, scenario.name);
      } finally {
        w.store.close();
      }
    }
    return 'стенд выдерживает 6 минут при pressure; без сигнала idle5мин, общий idle1ч, hard timeout и critical действуют';
  });

  await step('Повторы модели', 'Нативный префикс сессии не отключает защиту повторов', () => {
    const guard = new SessionFailureGuard(2);
    const event = (type, seq) => ({
      type,
      durable: { seq },
      data: { sessionID: 'child', messageID: `message-${seq}` },
    });
    assert.equal(guard.accept(event('session.step.failed', 1)), null);
    assert.equal(guard.accept(event('session.step.failed', 2))?.count, 2);
    guard.accept(event('session.tool.success', 3));
    assert.equal(guard.accept(event('step.failed', 4)), null, 'старый формат тоже принимается');
    assert.equal(guard.accept(event('session.step.failed', 5))?.count, 2);
    guard.accept(event('session.step.ended', 6));
    assert.equal(guard.accept(event('session.step.failed', 7)), null, 'успешный шаг сбрасывает ошибки');
    return 'native session.step.failed распознаётся; tool.success и step.ended сбрасывают счётчик';
  });

  await step('Тишина исполнителя', 'Транспорт не скрывает зависание, активный инструмент не прерывается', () => {
    let now = 0;
    const guard = new SessionSilenceGuard({ timeoutMs: 600000, now: () => now });
    const events = (sessionID, type, seq, extra = {}) => ({
      type: `session.${type}`,
      created: now,
      durable: { seq },
      data: { sessionID, ...extra },
    });
    guard.register('child');
    guard.register('historical');
    guard.accept(events('root', 'execution.started', 1));
    guard.accept(events('historical', 'created', 1), { replay: true });
    guard.accept(events('child', 'execution.started', 1));
    now = 599999;
    guard.accept(events('child', 'status', 2));
    assert.deepEqual(guard.check(), []);
    now = 600000;
    assert.deepEqual(
      guard.check().map((item) => item.sessionId),
      ['child'],
      'корень и старый ребёнок не наблюдаются',
    );
    assert.deepEqual(guard.check(), [], 'на одно зависание одно уведомление');
    guard.accept(events('child', 'execution.started', 1), { replay: true });
    assert.deepEqual(guard.check(), [], 'дубликат не сбрасывает уведомление');
    guard.accept(events('child', 'text.delta', 3, { delta: 'прогресс' }));
    now += 600000;
    assert.equal(guard.check().length, 1, 'новый прогресс начинает новый период тишины');
    guard.accept(events('child', 'tool.called', 4, { id: 'stand' }));
    now += 3600000;
    assert.deepEqual(guard.check(), [], 'долгий стендовый инструмент остаётся активным');
    guard.accept(events('child', 'tool.success', 5, { id: 'stand' }));
    now += 599999;
    assert.deepEqual(guard.check(), [], 'после завершения инструмента начинается полный новый интервал');
    now++;
    assert.equal(guard.check().length, 1);
    guard.accept(events('child', 'execution.succeeded', 6));
    now += 3600000;
    assert.deepEqual(guard.check(), [], 'завершённый исполнитель больше не наблюдается');
    guard.register('arguments');
    guard.accept(events('arguments', 'created', 1));
    guard.accept(events('arguments', 'tool.input.started', 2, { id: 'input' }));
    now += 600000;
    assert.deepEqual(
      guard.check().map((item) => item.sessionId),
      ['arguments'],
      'генерация аргументов ещё не внешний инструмент',
    );
    guard.accept(events('arguments', 'tool.called', 3, { id: 'input' }));
    guard.accept(events('arguments', 'tool.failed', 4, { id: 'input' }));
    now += 600000;
    assert.equal(guard.check().length, 1, 'ошибка инструмента тоже снимает исключение из таймера');
    assert.throws(() => new SessionSilenceGuard({ timeoutMs: 0 }), /положительным/);
    return 'тишина 10 минут обнаружена; keepalive и replay не продлевают срок; активный инструмент защищён';
  });

  await step('Инстанс', 'Legacy-ключ FreeLLMAPI исключён из файла запуска NVIDIA', async () => {
    const key = 'sk-cp-contract-legacy-key';
    const { worker: w } = makeWorker(path.join(temp, 'instance-provider-key'), {
      repo: makeRepo(path.join(temp, 'instance-provider-clean-repo')),
      extra: {
        freellmapiKey: key,
        trackerPrivateRoute: { origin: 'https://pack.example.test', ipv4: '100.64.5.9', port: 28788 },
      },
    });
    try {
      for (const [provider, devId] of [
        ['nvidia', 95],
        ['freellmapi', 96],
      ]) {
        const task = w.store.add('tfc-plans', `Dev-задача #${devId} «Контракт ключа ${provider}»`);
        const result = await w.instanceFor(provider).start(task);
        assert.equal(result.ok, true, provider);
        const input = JSON.parse(fs.readFileSync(path.join(result.dir, 'input.json'), 'utf8'));
        assert.equal(input.config.freellmapiKey, provider === 'freellmapi' ? key : undefined, provider);
        assert.deepEqual(input.config.trackerPrivateRoute, w.config.trackerPrivateRoute, provider);
        assert.ok(
          fs.readFileSync(path.join(result.dir, 'journal.jsonl'), 'utf8').includes('workspace-hygiene-preflight'),
          provider,
        );
        w.executor.state[result.unit] = {
          LoadState: 'loaded',
          ActiveState: 'inactive',
          SubState: 'dead',
          Result: 'success',
        };
        fs.writeFileSync(
          path.join(result.dir, 'result.json'),
          JSON.stringify({ ok: true, workspaceHygiene: 'forged' }),
        );
        await w.reconcile(w.store.get(task.id));
        const audited = w.store.attemptResult(task.id, result.attempt.number).result;
        assert.equal(audited.ok, true, provider);
        assert.equal(audited.workspaceHygiene.phase, 'post', provider);
        assert.equal(audited.workspaceHygiene.finding, 'upstream-reference-unknown', provider);
      }
      return 'input.json содержит legacy-ключ только в попытке FreeLLMAPI';
    } finally {
      w.store.close();
    }
  });

  await step('Инстанс', 'Проверенный запасной тир запускается вместо недоступного исходного', async () => {
    const { worker: w } = makeWorker(path.join(temp, 'instance-fallback'), { repo, extra: { modelTier: 'A' } });
    try {
      w.sensor = () => ({ availableMiB: 8000, swapFreeMiB: 2000, memoryPsi: 0, checkedAt: Date.now() });
      w.providerReady = async () => true;
      w.checkOpencodeVersion = async () => {};
      w.ensureModel = async () => ({ ok: true });
      w.normalSince = Date.now() - 60000;
      const fallback = {
        id: 'contract/fallback',
        provider: 'nvidia',
        fullModel: 'nvidia/contract/fallback',
        tier: 'B',
        ok: true,
      };
      w.model.selection = fallback;
      w.model.delegation = {
        A: [{ id: 'contract/unavailable', provider: 'nvidia', fullModel: 'nvidia/contract/unavailable', ok: false }],
        B: [fallback],
      };
      const task = w.store.add('tfc-plans', 'Dev-задача #94 «Запасной тир» — dev_get id=94');
      await w.tick();
      const running = w.store.get(task.id);
      assert.equal(running.status, 'running');
      assert.equal(running.attempts[0].model, fallback.fullModel);
      const oc = JSON.parse(fs.readFileSync(path.join(w.config.agentHome, '.config/opencode/opencode.json'), 'utf8'));
      assert.equal(oc.agents['ocw-advisor'].model, fallback.fullModel);
      assert.equal(oc.agents['ocw-tier-a'], undefined);
      return 'тир A недоступен, выбранный проверкой B запускается и становится моделью ведущего';
    } finally {
      w.store.close();
    }
  });

  await step('Инстанс', 'Потерянный ответ запуска не дублирует активный unit, отказ сохраняет итог', async () => {
    const fixture = makeWorker(path.join(temp, 'instance-start'), { repo });
    const { worker: w, executor: ex } = fixture;
    try {
      const task = w.store.add('tfc-plans', 'Dev-задача #92 «Ответ запуска» — dev_get id=92');
      const start = ex.start.bind(ex);
      ex.start = async (...args) => {
        await start(...args);
        throw new Error('ответ systemd-run потерян');
      };
      await w.launch(w.store.get(task.id));
      let running = w.store.get(task.id);
      assert.equal(running.status, 'running');
      assert.equal(running.attempts.length, 1);
      assert.equal(w.store.attemptResults(task.id).length, 0, 'активный unit не финализирован');
      w.sensor = () => ({ availableMiB: 8000, swapFreeMiB: 2000, memoryPsi: 0, checkedAt: Date.now() });
      w.checkOpencodeVersion = async () => {};
      w.normalSince = Date.now() - 60000;
      await w.tick();
      running = w.store.get(task.id);
      assert.equal(running.status, 'running');
      assert.equal(running.attempts.length, 1, 'следующий такт не дублирует запущенную попытку');
      assert.equal(ex.started.length, 1);
      const failedTask = w.store.add('tfc-plans', 'Dev-задача #93 «Отказ запуска» — dev_get id=93');
      ex.start = async () => {
        throw new Error('запуск отклонён');
      };
      await w.launch(w.store.get(failedTask.id));
      const failed = w.store.get(failedTask.id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.result.reason, 'start-failure');
      assert.equal(w.store.attemptResults(failedTask.id).length, 1, 'отказ unit сохраняет неизменяемый итог');
      return 'живой unit сохранён без дубля; подтверждённый отказ имеет итог start-failure';
    } finally {
      w.store.close();
    }
  });

  await step('Повтор', 'Автоповтор безопасен только до внешних действий агента', () => {
    assert.deepEqual(
      retrySafety({ agentStarted: false, networkLike: false }),
      { retryable: true, resumeable: false },
      'до старта агента повторяется любая ошибка — внешних действий не было',
    );
    assert.deepEqual(
      retrySafety({ agentStarted: true, toolUsed: false, errorEvent: true, networkLike: false }),
      { retryable: true, resumeable: false },
      'ошибка до инструментов агента повторяется заново, даже если не сетевая',
    );
    assert.deepEqual(
      retrySafety({ agentStarted: true, toolUsed: true, errorEvent: true, networkLike: true }),
      { retryable: false, resumeable: true },
      'сетевой сбой после работы — продолжение той же сессии',
    );
    assert.deepEqual(
      retrySafety({ agentStarted: true, toolUsed: true, errorEvent: true, networkLike: false }),
      { retryable: false, resumeable: false },
      'сбой после внешних действий без сети — только ручной retry',
    );
    return 'повтор заново — до инструментов; после старта — только продолжение при сетевом сбое';
  });

  await step('Сбой сети', 'Сеть недоступна: попытка не сгорает, задача ждёт возврата сети', async () => {
    const nw = makeWorker(path.join(temp, 'netwait'), { repo });
    const task = nw.worker.store.add('tfc-plans', 'Dev-задача #5 «Ожидание сети» — dev_get id=5');
    await nw.worker.launch(nw.worker.store.get(task.id));
    const attempt = crashAttempt(nw.worker, nw.executor, repo, path.join(temp, 'netwait'), task.id);
    nw.worker.networkUp = async () => false;
    await nw.worker.reconcile(nw.worker.store.get(task.id));
    const waiting = nw.worker.store.get(task.id);
    assert.equal(waiting.status, 'blocked', 'сеть недоступна — задача ждёт, а не падает окончательно');
    assert.match(waiting.error ?? '', /Ожидание сети/);
    assert.equal(waiting.retryCount, 0, 'ожидание сети не расходует лимит попыток');
    assert.equal(waiting.waitNetwork, true);
    assert.ok(waiting.notBefore > Date.now() - 1000, 'следующая проверка — с задержкой');
    assert.equal(waiting.recovery?.sessionId, 'ses_net1', 'продолжение сессии сохранено на время ожидания');
    // Такт не запускает задачу, пока сеть не вернётся
    nw.worker.sensor = () => ({ availableMiB: 8000, swapFreeMiB: 2000, memoryPsi: 0, checkedAt: Date.now() });
    nw.worker.providerReady = async () => true;
    nw.worker.ensureModel = async () => ({ ok: true });
    nw.worker.normalSince = Date.now() - 60000;
    nw.worker.store.update(task.id, { notBefore: 0 });
    await nw.worker.tick();
    const held = nw.worker.store.get(task.id);
    assert.equal(held.status, 'blocked', 'такт не запускает задачу без сети');
    assert.equal(held.attempts.length, 1, 'без сети новых попыток нет');
    // Сеть вернулась — та же задача продолжается той же сессией, лимит не потрачен
    nw.worker.networkUp = async () => true;
    await nw.worker.tick();
    const launched = nw.worker.store.get(task.id);
    assert.equal(launched.status, 'running', 'после возврата сети задача запускается');
    assert.equal(launched.attempts.length, 2);
    assert.equal(launched.attempts[1].recovery?.sessionId, 'ses_net1', 'продолжение сессии после ожидания');
    assert.equal(launched.attempts[1].branch, attempt.branch, 'ветка продолжения — прежняя');
    assert.equal(launched.waitNetwork, false, 'флаг ожидания снят при запуске');
    assert.equal(launched.retryCount, 0, 'ожидание не потратило ни одной попытки');
    nw.worker.store.close();
    return `попытка ${attempt.number} ждала сеть, попытка 2 продолжила сессию без расхода лимита`;
  });

  await step('Повтор', 'Повтор без сети: любая ошибка до внешних действий повторяется новой попыткой', async () => {
    const nr = makeWorker(path.join(temp, 'nonet'), { repo });
    const task = nr.worker.store.add('tfc-plans', 'Dev-задача #6 «Сбой без сети» — dev_get id=6');
    await nr.worker.launch(nr.worker.store.get(task.id));
    const attempt = nr.worker.store.get(task.id).attempts.at(-1);
    nr.executor.state[attempt.unit] = {
      LoadState: 'loaded',
      ActiveState: 'inactive',
      SubState: 'dead',
      Result: 'failed',
    };
    fs.writeFileSync(
      path.join(attempt.dir, 'result.json'),
      JSON.stringify({
        ok: false,
        error: 'Провайдер вернул 400: модель не отвечает',
        retryable: true,
        resumeable: false,
        agentStarted: true,
        toolUsed: false,
        finishedAt: Date.now(),
        result: '',
      }),
      { mode: 0o600 },
    );
    await nr.worker.reconcile(nr.worker.store.get(task.id));
    const after = nr.worker.store.get(task.id);
    assert.equal(after.status, 'pending', 'ошибка без инструментов агента повторяется, даже если не сетевая');
    assert.equal(after.retryCount, 1, 'повтор расходует попытку из лимита');
    assert.equal(after.waitNetwork, false);
    assert.ok(after.notBefore > Date.now() - 1000, 'повтор — с задержкой');
    nr.worker.store.close();
    return `попытка ${attempt.number} повторится как ${attempt.number + 1} в лимите maxAttempts`;
  });

  await step(
    'Сбой сети',
    'Сетевой сбой без сессии ждёт сеть, а при возврате сети — возвращает задачу в «Надо»',
    async () => {
      const tracker = makeFakeTracker();
      tracker.seed(90, 'doing', 'OpenCode');
      const nw = makeWorker(path.join(temp, 'net-noresume'), { repo, tracker });
      const task = nw.worker.store.add('tfc-plans', 'Dev-задача #90 «Сеть без сессии» — dev_get id=90');
      await nw.worker.launch(nw.worker.store.get(task.id));
      const attempt = nw.worker.store.get(task.id).attempts.at(-1);
      nw.executor.state[attempt.unit] = {
        LoadState: 'loaded',
        ActiveState: 'inactive',
        SubState: 'dead',
        Result: 'failed',
      };
      const failure = {
        operation: 'model',
        endpoint: '',
        status: null,
        cause: { code: 'ENETUNREACH', message: 'ENETUNREACH' },
      };
      fs.writeFileSync(
        path.join(attempt.dir, 'result.json'),
        JSON.stringify({
          ok: false,
          error: 'ENETUNREACH: Was there a typo in the url or port?',
          retryable: false,
          resumeable: false,
          agentStarted: true,
          toolUsed: true,
          sessionId: null,
          network: failure,
          finishedAt: Date.now(),
          result: '',
        }),
        { mode: 0o600 },
      );
      nw.worker.networkUp = async () => false;
      await nw.worker.reconcile(nw.worker.store.get(task.id));
      const waiting = nw.worker.store.get(task.id);
      assert.equal(waiting.status, 'blocked', 'сетевой сбой без сессии ждёт сеть, а не падает в failed');
      assert.equal(waiting.waitNetwork, true);
      assert.equal(waiting.retryCount, 0, 'ожидание сети не расходует лимит попыток');
      assert.match(waiting.error ?? '', /Ожидание сети/);
      // Сеть вернулась — задача не может быть продолжена (нет сессии, нет ретрая), возвращаем в «Надо»
      nw.worker.networkUp = async () => true;
      nw.worker.store.update(task.id, { notBefore: 0 });
      nw.worker.sensor = () => ({ availableMiB: 8000, swapFreeMiB: 2000, memoryPsi: 0, checkedAt: Date.now() });
      nw.worker.providerReady = async () => true;
      nw.worker.ensureModel = async () => ({ ok: true });
      nw.worker.normalSince = Date.now() - 60000;
      await nw.worker.tick();
      const back = nw.worker.store.get(task.id);
      assert.equal(back.status, 'pending', 'при возврате сети задача без продолжения возвращается в «Надо»');
      assert.equal(back.waitNetwork, false);
      assert.equal(back.trackerOutcome, 'release', 'итог ждёт доставки в трекер');
      await nw.worker.flushTracker();
      const patch = tracker.calls.find((c) => c[0] === 'patch-todo');
      assert.ok(patch, 'должен быть вызов возврата в «Надо»');
      assert.equal(tracker.tasks.get(90).status, 'todo', 'статус в трекере — «Надо»');
      assert.equal(tracker.tasks.get(90).assignee, null, 'исполнитель снят');
      nw.worker.store.close();
      return 'сетевой сбой без сессии: ждал сеть, при возврате — в «Надо»';
    },
  );

  await step('Трекер', 'Потерянный ответ на claim не повторяется и не снимает заявку', async () => {
    const tracker = makeFakeTracker();
    const fx = makeWorker(path.join(temp, 'claim-uncertain'), { repo, tracker });
    tracker.seed(995, 'doing', 'OpenCode');
    const task = fx.worker.store.add('tfc-plans', 'Dev-задача #995 «Claim ACK» — dev_get id=995');
    await fx.worker.launch(fx.worker.store.get(task.id));
    const a = fx.worker.store.get(task.id).attempts.at(-1);
    fx.executor.state[a.unit] = { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', Result: 'failed' };
    fs.writeFileSync(
      path.join(a.dir, 'result.json'),
      JSON.stringify({
        ok: false,
        error: 'synthetic lost response',
        agentStarted: false,
        retryable: true,
        provenance: { queueId: task.id, attemptNumber: a.number },
        stageEvidence: { stage: 'tracker-claim', claimOutcomeUncertain: true },
        network: { operation: 'tracker POST', status: null, cause: { code: 'ETIMEDOUT' } },
      }),
    );
    fx.worker.networkUp = async () => false;
    await fx.worker.reconcile(fx.worker.store.get(task.id));
    const after = fx.worker.store.get(task.id);
    assert.equal(after.status, 'failed');
    assert.equal(after.waitNetwork, false);
    assert.equal(after.attempts.length, 1);
    await fx.worker.flushTracker();
    assert.ok(!tracker.calls.some((c) => c[0] === 'patch-todo'));
    fx.worker.store.close();
    return 'только ручная проверка; ни один внешний повтор или дроп не отправлен';
  });

  await step('Трекер', 'Дроп после ошибки возвращает свою задачу в «Надо», даже если агент начал работу', async () => {
    const tracker = makeFakeTracker();
    const dp = makeWorker(path.join(temp, 'drop'), { repo, tracker });
    tracker.seed(7, 'doing', 'OpenCode');
    const task = dp.worker.store.add('tfc-plans', 'Dev-задача #7 «Дроп» — dev_get id=7');
    await dp.worker.launch(dp.worker.store.get(task.id));
    await crashAttempt(dp.worker, dp.executor, repo, path.join(temp, 'drop'), task.id);
    dp.worker.store.update(task.id, { retryCount: dp.config.maxAttempts - 1 });
    await dp.worker.reconcile(dp.worker.store.get(task.id));
    assert.equal(dp.worker.store.get(task.id).status, 'failed', 'дроп по ошибке — финальный сбой');
    await dp.worker.flushTracker();
    const patch = tracker.calls.find((c) => c[0] === 'patch-todo');
    assert.ok(patch, 'должен быть вызов возврата в «Надо»');
    assert.equal(tracker.tasks.get(7).status, 'todo', 'статус в трекере — «Надо», а не «В работе»');
    assert.equal(tracker.tasks.get(7).assignee, null, 'исполнитель снят');
    assert.match(String(patch[2]), /«Надо»/);
    dp.worker.store.close();
    return 'doing → todo: дроп вернул задачу в «Надо» с записью о причине';
  });

  await step('Трекер', 'Чужую задачу в работе воркер не трогает', async () => {
    const tracker = makeFakeTracker();
    const fn = makeWorker(path.join(temp, 'foreign'), { repo, tracker });
    tracker.seed(8, 'doing', 'Master');
    const task = fn.worker.store.add('tfc-plans', 'Dev-задача #8 «Чужая» — dev_get id=8');
    await fn.worker.launch(fn.worker.store.get(task.id));
    await crashAttempt(fn.worker, fn.executor, repo, path.join(temp, 'foreign'), task.id);
    fn.worker.store.update(task.id, { retryCount: fn.config.maxAttempts - 1 });
    await fn.worker.reconcile(fn.worker.store.get(task.id));
    await fn.worker.flushTracker();
    assert.ok(!tracker.calls.some((c) => c[0] === 'patch-todo'), 'чужая doing не возвращается в «Надо»');
    assert.ok(
      tracker.calls.some((c) => c[0] === 'note'),
      'осталась только запись в журнале',
    );
    assert.equal(tracker.tasks.get(8).status, 'doing');
    fn.worker.store.close();
    return 'чужая задача не перехватывается: запись без смены статуса';
  });

  /** Завершённая попытка: погасший unit и result.json с исходом — как после настоящего запуска. */
  async function finishAttempt(w, taskId, result) {
    const running = w.store.get(taskId);
    const attempt = running.attempts.at(-1);
    w.executor.state[attempt.unit] = {
      LoadState: 'loaded',
      ActiveState: 'inactive',
      SubState: 'dead',
      Result: 'success',
    };
    fs.writeFileSync(path.join(attempt.dir, 'result.json'), JSON.stringify({ finishedAt: Date.now(), ...result }), {
      mode: 0o600,
    });
    await w.reconcile(w.store.get(taskId));
    return attempt;
  }

  await step('Выпуск', 'Проверяемая доставка, no-push и отказ push не меняют итог модели', async () => {
    for (const [mode, expected] of [
      ['push', 'pushed'],
      ['no-push', 'not-requested'],
      ['rejected', 'push-failed'],
      ['mismatch', 'blocked'],
      ['site-hold', 'site-hold'],
      ['push-hold', 'push-hold'],
      ['historical', null],
    ]) {
      const fixture = path.join(temp, 'delivery-' + mode);
      const repo = makeRepo(fixture);
      const bare = path.join(fixture, 'origin.git');
      git(repo, 'clone', '--bare', repo, bare);
      git(repo, 'remote', 'add', 'origin', bare);
      git(repo, 'fetch', 'origin');
      const base = git(bare, 'rev-parse', 'main');
      if (mode === 'rejected')
        fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      const { worker: w, config } = makeWorker(fixture, { repo });
      config.projects['tfc-plans'].profile = mode === 'site-hold' ? 'site' : 'preparation';
      if (!['site-hold', 'push-hold'].includes(mode)) config.projects['tfc-plans'].autoPushMain = true;
      w.providerReady = async () => true;
      w.backgroundActivity = async () => null;
      let next = 0;
      w.queueNext = async () => {
        next++;
      };
      const job = w.store.add('tfc-plans', 'Dev-задача #6968');
      await w.launch(job);
      const attempt = w.store.get(job.id).attempts[0];
      fs.mkdirSync(path.dirname(attempt.worktree), { recursive: true });
      git(repo, 'worktree', 'add', '-b', attempt.branch, attempt.worktree, 'main');
      const commits = [];
      if (mode !== 'no-push') {
        fs.writeFileSync(path.join(attempt.worktree, 'candidate.md'), 'synthetic change');
        git(attempt.worktree, 'add', 'candidate.md');
        git(attempt.worktree, 'commit', '-m', 'fixture change');
        commits.push(git(attempt.worktree, 'rev-parse', 'HEAD'));
      }
      try {
        if (mode === 'historical')
          w.store.finalizeAttempt(job.id, 1, {
            outcome: 'completed',
            result: { ok: true, commits, result: 'синтетическое выполнение' },
          });
        const pilot = await w.releaseStage({
          task: job,
          attempt: { ...attempt, pilot: true },
          result: { ok: true, commits },
        });
        assert.equal(pilot.delivery, 'pilot-hold');
        await finishAttempt(w, job.id, {
          ok: true,
          commits: mode === 'mismatch' ? [] : commits,
          result: 'синтетическое выполнение',
          ...(mode === 'push-hold' && { warning: 'Остаток действительно требует проверки.' }),
        });
        const execution = w.store.attemptResult(job.id, 1);
        const release = w.store.attemptRelease(job.id, 1);
        assert.equal(execution.outcome, 'completed');
        assert.equal(execution.result.result, 'синтетическое выполнение');
        if (mode === 'historical') {
          assert.equal(release, null);
          assert.equal(next, 0);
          assert.equal(git(bare, 'rev-parse', 'main'), base);
          continue;
        }
        assert.equal(
          release.checks,
          ['no-push', 'mismatch', 'site-hold', 'push-hold'].includes(mode) ? 'not-run' : 'passed',
        );
        assert.equal(release.delivery, expected);
        const deliveredOrNotNeeded = mode === 'push' || mode === 'no-push';
        assert.equal(release.ready, deliveredOrNotNeeded);
        const remote = git(bare, 'rev-parse', 'main');
        if (mode === 'push') {
          assert.equal(release.ref, 'refs/heads/main');
          assert.equal(release.commit, remote);
          assert.notEqual(remote, base);
          git(bare, 'merge-base', '--is-ancestor', commits[0], remote);
        } else {
          assert.equal(remote, base);
          assert.equal(release.commit, undefined);
          if (mode === 'push-hold') {
            assert.equal(git(repo, 'rev-parse', 'main'), base);
            assert.equal(w.store.pendingAttemptRelease().length, 0);
          }
        }
        assert.equal(next, deliveredOrNotNeeded ? 1 : 0);
        if (mode === 'rejected') {
          assert.match(w.store.get(job.id).notice, /доставка не подтверждена/);
          assert.notEqual(git(repo, 'rev-parse', 'main'), base);
          fs.rmSync(path.join(bare, 'hooks', 'pre-receive'));
          const held = await w.releaseStage({ task: job, attempt, result: execution.result });
          assert.equal(held.delivery, 'blocked');
          assert.match(held.reason, /повторная отправка запрещена/);
          assert.equal(git(bare, 'rev-parse', 'main'), base);
        }
        const history = (await w.snapshot()).history.find((item) => item.queueId === job.id);
        assert.equal(history.release.delivery, expected);
        assert.equal(
          history.warning ?? null,
          mode === 'push-hold' ? 'Остаток действительно требует проверки.' : null,
          'неподтверждённая доставка не является оговоркой модели и не заглушает настоящую',
        );
        assert.equal(history.completionKind ?? null, mode === 'push-hold' ? 'warning' : null);
        assert.equal(Boolean(history.release.warning), !release.ready);

        await w.shutdown();
        const reopened = new Worker(config, new FakeExecutor());
        try {
          reopened.store.finalizeAttempt(job.id, 1, { outcome: 'failed' });
          reopened.store.recordAttemptRelease(job.id, 1, { delivery: 'blocked' });
          assert.deepEqual(reopened.store.attemptResult(job.id, 1), execution);
          assert.deepEqual(reopened.store.attemptRelease(job.id, 1), release);
        } finally {
          await reopened.shutdown();
        }
      } finally {
        if (!w.stopping) await w.shutdown();
      }
    }
  });

  await step('Выпуск', 'Прерывание после push восстанавливает только подтверждённый Git ref', async () => {
    const fixture = path.join(temp, 'delivery-intent');
    const repo = makeRepo(fixture);
    const bare = path.join(fixture, 'origin.git');
    git(repo, 'clone', '--bare', repo, bare);
    git(repo, 'remote', 'add', 'origin', bare);
    const original = git(bare, 'rev-parse', 'main');
    const { worker: w, config } = makeWorker(fixture, { repo });
    const jobs = [71, 72, 73].map((id) => w.store.add('tfc-plans', `Dev-задача #69${id}`));
    const ref = 'refs/heads/main';
    const originFingerprint = await w.releaseOriginFingerprint(repo);
    fs.writeFileSync(path.join(repo, 'pushed.md'), 'synthetic');
    git(repo, 'add', 'pushed.md');
    git(repo, 'commit', '-m', 'fixture candidate');
    const commit = git(repo, 'rev-parse', 'HEAD');
    const intent = { project: 'tfc-plans', ref, commit, originFingerprint, siteDeployRequested: false };
    for (const job of jobs) w.store.finalizeAttempt(job.id, 1, { outcome: 'completed', result: { ok: true } });
    assert.equal(w.store.recordAttemptReleaseIntent(jobs[0].id, 1, intent), true);
    assert.equal(w.store.recordAttemptReleaseIntent(jobs[0].id, 1, { ...intent, commit: original }), false);
    assert.equal(w.store.recordAttemptReleaseIntent(jobs[1].id, 1, { ...intent, siteDeployRequested: true }), true);
    assert.equal(w.store.recordAttemptReleaseIntent(jobs[2].id, 1, { ...intent, commit: original }), true);
    assert.equal(git(bare, 'rev-parse', 'main'), original);
    git(repo, 'push', 'origin', 'main');
    assert.equal(w.store.attemptRelease(jobs[0].id, 1), null);
    await w.shutdown();
    const marker = path.join(fixture, 'unexpected-second-push');
    fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, {
      mode: 0o700,
    });
    const reopened = new Worker(config, new FakeExecutor());
    try {
      for (let i = 0; i < 4; i++) await reopened.recoverDeliveryIntents();
      const push = reopened.store.attemptRelease(jobs[0].id, 1);
      const site = reopened.store.attemptRelease(jobs[1].id, 1);
      const unknown = reopened.store.attemptRelease(jobs[2].id, 1);
      assert.equal(push.delivery, 'pushed');
      assert.equal(push.commit, commit);
      assert.equal(push.ref, ref);
      assert.equal(site.delivery, 'deploy-unknown');
      assert.equal(site.commit, commit);
      assert.equal(site.ready, false);
      assert.equal(unknown.delivery, 'verification-failed');
      assert.equal(unknown.commit, undefined);
      assert.equal(fs.existsSync(marker), false);
      assert.equal(reopened.store.pendingAttemptRelease().length, 0);
      assert.equal(git(bare, 'rev-parse', 'main'), commit);
    } finally {
      await reopened.shutdown();
    }
  });

  await step('Трекер', 'Успешная попытка при не закрытой агентом задаче оставляет владельцу заметку', async () => {
    const tracker = makeFakeTracker();
    const cl = makeWorker(path.join(temp, 'closure'), { repo, tracker });
    tracker.seed(10, 'todo', 'OpenCode');
    tracker.tasks.get(10).checklist = [{ done: false }, { done: false }, { done: true }];
    const task = cl.worker.store.add('tfc-plans', 'Dev-задача #10 «Не закрыта» — dev_get id=10');
    await cl.worker.launch(cl.worker.store.get(task.id));
    const attempt = await finishAttempt(cl.worker, task.id, { ok: true, commits: [], result: 'готово' });
    const done = cl.worker.store.get(task.id);
    assert.equal(done.status, 'completed');
    assert.match(done.notice ?? '', /не закрыта агентом/, 'владельцу уходит заметка о незакрытой задаче');
    assert.match(done.notice ?? '', /чек-листа: 1 из 3/, 'в заметке виден счётчик пунктов чек-листа');
    tracker.calls.length = 0;
    await cl.worker.flushTracker();
    assert.ok(
      tracker.calls.some((c) => c[0] === 'note' && /не закрыта агентом/.test(String(c[2]))),
      'заметка доставлена в трекер',
    );
    assert.equal(cl.worker.store.get(task.id).notice ?? null, null, 'заметка снята после доставки');
    cl.worker.store.close();
    return `попытка ${attempt.number} завершена, владелец уведомлён`;
  });

  await step('Трекер', 'Задача, закрытая агентом (done/review), заметки не создаёт', async () => {
    const tracker = makeFakeTracker();
    const cl = makeWorker(path.join(temp, 'closure2'), { repo, tracker });
    tracker.seed(11, 'done', 'OpenCode');
    const task = cl.worker.store.add('tfc-plans', 'Dev-задача #11 «Закрыта агентом» — dev_get id=11');
    await cl.worker.launch(cl.worker.store.get(task.id));
    await finishAttempt(cl.worker, task.id, { ok: true, commits: [], result: 'готово' });
    assert.equal(cl.worker.store.get(task.id).notice ?? null, null, 'агент закрыл задачу — заметка не нужна');
    tracker.seed(13, 'review', 'OpenCode');
    const task2 = cl.worker.store.add('tfc-plans', 'Dev-задача #13 «На проверке» — dev_get id=13');
    await cl.worker.launch(cl.worker.store.get(task2.id));
    await finishAttempt(cl.worker, task2.id, { ok: true, commits: [], result: 'готово' });
    assert.equal(cl.worker.store.get(task2.id).notice ?? null, null, 'review — книжность агента, заметка не нужна');
    cl.worker.store.close();
    return 'агент закрыл задачу (done и review) — воркер молчит';
  });

  await step('Трекер', 'Недоступность трекера не меняет исход успешной попытки', async () => {
    const tracker = makeFakeTracker();
    tracker.seed(12, 'todo', 'OpenCode');
    const cl = makeWorker(path.join(temp, 'closure3'), { repo, tracker });
    const task = cl.worker.store.add('tfc-plans', 'Dev-задача #12 «Трекер молчит» — dev_get id=12');
    await cl.worker.launch(cl.worker.store.get(task.id));
    tracker.failGet = true;
    await finishAttempt(cl.worker, task.id, { ok: true, commits: [], result: 'готово' });
    const done = cl.worker.store.get(task.id);
    assert.equal(done.status, 'completed', 'сбой проверки трекера не меняет исход попытки');
    assert.equal(done.notice ?? null, null);
    cl.worker.store.close();
    return 'трекер недоступен — попытка всё равно завершена, без заметки';
  });

  await step('Трекер', 'Завершённая задача берётся снова только по постановке в очередь свежее записи', async () => {
    const tracker = makeFakeTracker();
    const rq = makeWorker(path.join(temp, 'retake'), { repo, tracker });
    const t0 = Date.now();
    tracker.seed(20, 'queued', 'OpenCode', t0 - 60_000);
    const old = rq.worker.store.add('tfc-plans', 'Dev-задача #20 «Завершена» — dev_get id=20');
    rq.worker.store.update(old.id, { status: 'completed' });
    await rq.worker.syncTracker();
    assert.equal(
      rq.worker.store.list().filter((x) => x.devId === 20 && x.status === 'pending').length,
      0,
      'постановка старше записи — это же событие воркер уже отработал',
    );
    // Свежая постановка с сайта: новая очередь (queued_at) и новое поколение постановки
    tracker.tasks.get(20).queuedAt = t0 + 60_000;
    tracker.tasks.get(20).queueGeneration = (tracker.tasks.get(20).queueGeneration ?? 0) + 1;
    await rq.worker.syncTracker();
    const entries = rq.worker.store.list().filter((x) => x.devId === 20 && x.status === 'pending');
    assert.equal(entries.length, 1, 'повтор с сайта после завершения взят новой записью очереди');
    // Повторная сверка той же постановки не создаёт дубля (нет автоповтора одной постановки)
    await rq.worker.syncTracker();
    assert.equal(
      rq.worker.store.list().filter((x) => x.devId === 20 && x.status === 'pending').length,
      1,
      'одна постановка не берётся второй раз',
    );
    rq.worker.store.close();
    return 'завершённая задача: прежняя постановка не берётся, свежая — берётся, дубля не бывает';
  });

  await step('Трекер', 'Пересортировка очереди не порождает повтор уже взятой постановки', async () => {
    const tracker = makeFakeTracker();
    const rq = makeWorker(path.join(temp, 'reorder'), { repo, tracker });
    tracker.seed(22, 'queued', 'OpenCode', Date.now() - 30_000);
    const taken = rq.worker.store.add(
      'tfc-plans',
      'Dev-задача #22 «Пересортировка» — dev_get id=22',
      tracker.tasks.get(22).queuedAt,
      tracker.tasks.get(22).queueGeneration,
    );
    rq.worker.store.update(taken.id, { status: 'completed' });
    await rq.worker.syncTracker();
    assert.equal(
      rq.worker.store.list().filter((x) => x.devId === 22 && x.status === 'pending').length,
      0,
      'взятая постановка после завершения не в очереди',
    );
    // Пересортировка меняет queued_at (позицию в очереди), но не поколение постановки
    tracker.tasks.get(22).queuedAt = Date.now() + 60_000;
    await rq.worker.syncTracker();
    assert.equal(
      rq.worker.store.list().filter((x) => x.devId === 22 && x.status === 'pending').length,
      0,
      'пересортировка одной и той же постановки не порождает повтор',
    );
    rq.worker.store.close();
    return 'queued_at меняется при reorder, поколение нет — повтор не происходит';
  });

  await step('Трекер', 'Дроп не отменяет постановку в очередь, сделанную после сбоя', async () => {
    const tracker = makeFakeTracker();
    const fg = makeWorker(path.join(temp, 'flushguard'), { repo, tracker });
    tracker.seed(21, 'queued', 'OpenCode', Date.now() - 120_000);
    const task = fg.worker.store.add('tfc-plans', 'Dev-задача #21 «Дроп и повтор» — dev_get id=21');
    await fg.worker.launch(fg.worker.store.get(task.id));
    await crashAttempt(fg.worker, fg.executor, repo, path.join(temp, 'flushguard'), task.id);
    fg.worker.store.update(task.id, { retryCount: fg.config.maxAttempts - 1 });
    await fg.worker.reconcile(fg.worker.store.get(task.id));
    assert.equal(fg.worker.store.get(task.id).trackerOutcome, 'release', 'итог дропа ждёт доставки');
    // Хост ставит задачу в очередь заново, пока итог дропа ещё не доставлен
    tracker.tasks.get(21).queuedAt = Date.now() + 60_000;
    tracker.tasks.get(21).queueGeneration = (tracker.tasks.get(21).queueGeneration ?? 0) + 1;
    await fg.worker.flushTracker();
    assert.equal(tracker.tasks.get(21).status, 'queued', 'свежая постановка не возвращена в «Надо»');
    assert.equal(fg.worker.store.get(task.id).trackerOutcome, 'done', 'итог доставлен записью в журнал');
    assert.ok(
      tracker.calls.some((c) => c[0] === 'note' && /Очередь воркера/.test(String(c[2]))),
      'причина сбоя попала в журнал трекера',
    );
    await fg.worker.syncTracker();
    assert.equal(
      fg.worker.store.list().filter((x) => x.devId === 21 && x.status === 'pending').length,
      1,
      'повтор взят следующей сверкой очереди',
    );
    fg.worker.store.close();
    return 'свежий повтор с сайта переживает доставку дропа и берётся сверкой';
  });

  await step('Трекер', 'release: queued и своя doing → «Надо», чужая и закрытая — только запись', async () => {
    const client = createTrackerClient({
      url: 'http://tracker.example',
      token: 'contract-token',
      agentName: 'OpenCode',
    });
    const calls = [];
    let task;
    // Методы клиента замкнуты на внутренний request — подменяется fetch, а не свойство
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (target, options = {}) => {
      const endpoint = String(target).replace('http://tracker.example/dev/', '');
      calls.push([options.method ?? 'GET', endpoint, options.body ? JSON.parse(options.body) : undefined]);
      return new Response(JSON.stringify({ task }), { status: 200 });
    };
    try {
      task = { status: 'queued', assignee: 'Worker' };
      await client.release(9, 'причина');
      assert.deepEqual(
        calls.at(-1),
        ['PATCH', 'tasks/9', { status: 'todo', assignee: null, note: 'причина', by: 'OpenCode' }],
        'queued возвращается в «Надо» без исполнителя',
      );
      task = { status: 'queued', assignee: 'Worker', queuedAt: 5000 };
      await client.release(9, 'причина', { unlessQueuedAfter: 1000 });
      assert.deepEqual(
        calls.at(-1),
        ['POST', 'tasks/9/notes', { text: 'причина', by: 'OpenCode' }],
        'постановка в очередь свежее решённого возврата — только запись',
      );
      task = { status: 'queued', assignee: 'Worker', queuedAt: 500 };
      await client.release(9, 'причина', { unlessQueuedAfter: 1000 });
      assert.deepEqual(
        calls.at(-1),
        ['PATCH', 'tasks/9', { status: 'todo', assignee: null, note: 'причина', by: 'OpenCode' }],
        'постановка старше решённого возврата — возвращается в «Надо»',
      );
      task = { status: 'doing', assignee: 'OpenCode' };
      await client.release(9, 'причина');
      assert.deepEqual(
        calls.at(-1),
        ['PATCH', 'tasks/9', { status: 'todo', assignee: null, note: 'причина', by: 'OpenCode' }],
        'своя doing возвращается в «Надо» после сбоя попытки',
      );
      task = { status: 'doing', assignee: 'Master' };
      await client.release(9, 'причина');
      assert.deepEqual(
        calls.at(-1),
        ['POST', 'tasks/9/notes', { text: 'причина', by: 'OpenCode' }],
        'чужая doing не трогается',
      );
      task = { status: 'done', assignee: 'OpenCode' };
      await client.release(9, 'причина');
      assert.deepEqual(
        calls.at(-1),
        ['POST', 'tasks/9/notes', { text: 'причина', by: 'OpenCode' }],
        'закрытая задача не переоткрывается',
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    return 'своя doing возвращается в «Надо»; чужая и закрытая — запись без смены статуса';
  });

  await step('Сеть', 'Адрес безопасен, причина и статус сохраняются', async () => {
    const endpoint = safeEndpoint('https://user:secret@example.com/api?token=abc#x');
    assert.equal(endpoint, 'https://example.com/api');
    const failure = networkFailure({
      operation: 'model',
      url: 'https://example.com/v1/chat?key=secret',
      error: Object.assign(new Error('fetch failed'), {
        cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' },
      }),
      status: 503,
      durationMs: 1234,
    });
    assert.equal(failure.endpoint, 'https://example.com/v1/chat');
    assert.equal(failure.status, 503);
    assert.equal(failure.cause.code, 'ECONNREFUSED');
    assert.equal(failure.durationMs, 1234);
    // Провайдер шлёт код в тексте без поля code, ssh — словами: оба распознаются как сеть
    const unreachable = networkFailure({
      operation: 'model',
      error: { message: 'ENETUNREACH: Was there a typo in the url or port?' },
    });
    assert.equal(unreachable.cause.code, 'ENETUNREACH', 'код провайдера извлекается из текста');
    assert.equal(isNetworkFailure(unreachable), true);
    assert.equal(
      isNetworkFailure({
        cause: { message: 'ssh: Could not resolve hostname github.com: Temporary failure in name resolution' },
      }),
      true,
      'DNS-сбой ssh распознаётся по тексту',
    );
    assert.equal(isNetworkFailure({ status: 451, cause: { message: 'Unavailable For Legal Reasons' } }), false);
    for (const code of [
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
      'UND_ERR_SOCKET',
    ]) {
      assert.equal(isNetworkFailure({ cause: { code, message: '' } }), true, `${code}: код без текста fetch failed`);
      const failure = networkFailure({ operation: 'tracker POST', error: new Error(code) });
      assert.equal(failure.cause.code, code);
      assert.equal(isNetworkFailure(failure), true, `${code}: код в тексте`);
    }
    assert.equal(isNetworkFailure({ cause: { code: 'UND_ERR_INVALID_ARG', message: 'invalid argument' } }), false);
    const deadline = networkFailure({ operation: 'tracker POST', error: new DOMException('deadline', 'TimeoutError') });
    assert.equal(deadline.cause.code, 'TimeoutError');
    assert.equal(isNetworkFailure(deadline), true);
    // Проверка связи: без адреса связь считается доступной, отказ loopback — сети нет (внешняя сеть не трогается)
    assert.equal(await probeNetwork(''), true, 'проверять нечем — ожидание сети не включается');
    assert.equal(await probeNetwork('http://127.0.0.1:9/x', { timeoutMs: 1000 }), false, 'отказ соединения — сети нет');
    return `${failure.operation} · ${failure.endpoint} · HTTP ${failure.status} · ${failure.cause.code}`;
  });

  await step('Подмодули пакетов', 'Новый clone и worktree заполнены до npm ci, проверяются все ключи', async () => {
    const fx = makeRunnerFixture(path.join(temp, 'package-bootstrap'), { packages: true });
    const env = fx.env();
    const missing = await checkWriteAccess(fx.repo, { env });
    assert.equal(missing.kind, 'denied');
    assert.match(missing.message, /не подготовлен/);
    assert.equal(fx.calls().filter((call) => call.at(-1).startsWith('git-receive-pack')).length, 0);
    await prepareTools(fx.repo, fx.repo, { env });
    await prepareMain(fx.repo, env);
    assert.equal(fs.readFileSync(path.join(fx.repo, '.prepared'), 'utf8'), 'ready');
    assert.equal(git(fx.repo, 'status', '--porcelain'), '');
    const before = remoteRefs(fx.remotes);
    const access = await checkWriteAccess(fx.repo, { env });
    assert.equal(access.ok, true, access.message);
    assert.deepEqual(
      access.targets.map((target) => target.name),
      ['origin', 'tools', 'server', 'cli', 'scripts', 'scripts/nested', 'packages/core'],
    );
    assert.deepEqual(remoteRefs(fx.remotes), before, 'dry-run не добавляет веток');
    const denied = await checkWriteAccess(fx.repo, {
      env: fx.env({ deny: 'scripts', stderr: 'ERROR: Permission to owner/scripts.git denied to deploy key.' }),
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.kind, 'denied');
    assert.equal(denied.name, 'scripts');
    const wt = path.join(path.dirname(fx.repo), 'package-worktree');
    git(fx.repo, 'worktree', 'add', '-b', 'feat/package-worktree', wt, 'main');
    await prepareTools(fx.repo, wt, { env });
    for (const [, rel] of PACKAGE_MODULES) {
      assert.equal(git(path.join(wt, rel), 'rev-parse', 'HEAD'), git(path.join(fx.repo, rel), 'rev-parse', 'HEAD'));
      const alternates = git(path.join(wt, rel), 'rev-parse', '--git-path', 'objects/info/alternates');
      assert.equal(
        fs.existsSync(path.resolve(wt, rel, alternates)),
        false,
        'dissociate убирает зависимость от object store основной копии',
      );
    }
    assert.equal(fs.readFileSync(path.join(wt, 'scripts/nested/nested.txt'), 'utf8'), 'nested');
    const cli = path.join(wt, 'cli');
    git(cli, 'config', 'user.email', 'contracts@example.com');
    git(cli, 'config', 'user.name', 'Contracts');
    fs.writeFileSync(path.join(cli, 'local.txt'), 'saved commit');
    git(cli, 'add', '.');
    git(cli, 'commit', '-q', '-m', 'Локальная работа');
    const head = git(cli, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(cli, 'cli.txt'), 'dirty changes');
    fs.writeFileSync(path.join(cli, '.gitignore'), 'local-ignored\n');
    fs.writeFileSync(path.join(cli, 'local-ignored'), 'saved ignored');
    await prepareTools(fx.repo, wt, { env, preserveInitialized: true });
    assert.equal(git(cli, 'rev-parse', 'HEAD'), head, 'recovery сохраняет локальный HEAD');
    assert.equal(fs.readFileSync(path.join(cli, 'cli.txt'), 'utf8'), 'dirty changes');
    assert.equal(fs.readFileSync(path.join(cli, 'local-ignored'), 'utf8'), 'saved ignored');
    // В новый worktree подложены чужие файлы: git отказывает, worker ничего не удаляет.
    const blocked = path.join(path.dirname(fx.repo), 'blocked-worktree');
    git(fx.repo, 'worktree', 'add', '-b', 'feat/blocked-worktree', blocked, 'main');
    fs.mkdirSync(path.join(blocked, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(blocked, 'tools', 'keep.txt'), 'keep');
    await assert.rejects(() => prepareTools(fx.repo, blocked, { env }));
    assert.equal(fs.readFileSync(path.join(blocked, 'tools', 'keep.txt'), 'utf8'), 'keep');
    return '4 пакета + tools + вложенный модуль; npm prepare после clone; write deny scripts; независимый worktree; recovery без потерь';
  });

  await step('Подмодули пакетов', 'Новый pin не затирает ignored-файл предыдущего checkout', async () => {
    const fx = makeRunnerFixture(path.join(temp, 'package-ignored-collision'), { packages: true });
    const env = fx.env();
    await prepareTools(fx.repo, fx.repo, { env });
    const cli = path.join(fx.repo, 'cli');
    const originalHead = git(cli, 'rev-parse', 'HEAD');
    const excluded = git(cli, 'rev-parse', '--git-path', 'info/exclude');
    fs.appendFileSync(path.resolve(cli, excluded), '/collision.txt\n');
    fs.writeFileSync(path.join(cli, 'collision.txt'), 'Локальные данные');
    assert.equal(git(cli, 'status', '--porcelain'), '', 'файл действительно ignored');
    const source = path.join(path.dirname(fx.source), 'cli-source');
    fs.writeFileSync(path.join(source, 'collision.txt'), 'Новый tracked файл');
    git(source, 'add', 'collision.txt');
    git(source, 'commit', '-q', '-m', 'Новый tracked путь');
    const next = git(source, 'rev-parse', 'HEAD');
    git(source, 'push', '-q', path.join(fx.remotes, 'cli.git'), 'HEAD:refs/heads/main');
    assert.throws(() => git(cli, 'cat-file', '-e', `${next}^{commit}`), 'новый объект ещё не подтянут');
    git(fx.repo, 'update-index', '--cacheinfo', `160000,${next},cli`);
    await assert.rejects(() => prepareTools(fx.repo, fx.repo, { env }), /ignored\/untracked.*collision\.txt/);
    assert.equal(git(cli, 'rev-parse', 'HEAD'), originalHead, 'checkout не переключён');
    assert.equal(
      fs.readFileSync(path.join(cli, 'collision.txt'), 'utf8'),
      'Локальные данные',
      'ignored не перезаписан',
    );
    assert.doesNotThrow(
      () => git(cli, 'cat-file', '-e', `${next}^{commit}`),
      'целевой объект получен через транспорт проверки',
    );
    return 'целевой SHA fetched; пересекающийся ignored сохранён; HEAD остался на старом pin';
  });

  await step(
    'Подмодули пакетов',
    'runner готовит новый clone до npm prepare и проверяет ключи всех пакетов',
    async () => {
      const fx = makeRunnerFixture(path.join(temp, 'package-runner'), { packages: true });
      const attempt = fx.run('packages');
      assert.equal(attempt.result.setupBlocked, undefined, attempt.result.error);
      const stages = attempt.journal.map((entry) => `${entry.stage}/${entry.event} ${entry.status}`);
      assert(stages.includes('git/dependencies ok'), stages.join(' | '));
      const access = attempt.journal.find((entry) => entry.event === 'write-access' && entry.status === 'ok');
      assert(access, attempt.result.error);
      for (const [, rel] of PACKAGE_MODULES) assert(access.detail.includes(rel + ':'));
      assert(stages.includes('tracker/start info'), 'bootstrap прошёл до трекера');
      return 'runner заполнил scripts/server/cli/core до npm ci; все dry-run успешны';
    },
  );

  await step(
    'Запись в origin',
    'Рабочие ключи пропускают: опции ssh — как у runner, хук pre-push не запускается',
    async () => {
      const fx = makeWriteFixture(path.join(temp, 'write-ok'));
      const result = await checkWriteAccess(fx.repo, { env: fx.env() });
      assert.equal(result.ok, true);
      assert.deepEqual(
        result.targets.map((target) => [target.name, target.url]),
        [
          ['origin', 'git@github.com:owner/plans.git'],
          ['tools', 'git@github-addons:owner/addons.git'],
        ],
        'проверяются основная копия и tools — у каждого свой remote и ключ',
      );
      const pushes = fx.calls().filter((call) => call.at(-1).startsWith('git-receive-pack'));
      assert.deepEqual(
        pushes.map((call) => call.at(-1)),
        ["git-receive-pack 'owner/plans.git'", "git-receive-pack 'owner/addons.git'"],
        'запись спрашивается через receive-pack — канал сдачи, а не чтения',
      );
      for (const call of pushes)
        assert.equal(
          call.slice(0, -2).join(' '),
          `-F ${fx.sshConfig} -o BatchMode=yes -o StrictHostKeyChecking=yes`,
          'опрос записи идёт опциями ssh из GIT_SSH_COMMAND — теми же, что сдача',
        );
      assert.equal(
        fs.existsSync(fx.hookMarker),
        false,
        'хук pre-push запускается и на dry-run — проверка его пропускает',
      );
      assert.deepEqual(remoteRefs(fx.remotes), [], 'dry-run ничего не отправляет');
      // Объявленный, но неподготовленный подмодуль нельзя пропустить перед запуском агента.
      fs.rmSync(path.join(fx.repo, 'tools'), { recursive: true, force: true });
      const missing = await checkWriteAccess(fx.repo, { env: fx.env() });
      assert.equal(missing.ok, false);
      assert.equal(missing.kind, 'denied');
      assert.match(missing.message, /Подмодуль tools не подготовлен/);
      fs.unlinkSync(path.join(fx.repo, '.gitmodules'));
      const alone = await checkWriteAccess(fx.repo, { env: fx.env() });
      assert.deepEqual(
        alone.targets.map((target) => target.name),
        ['origin'],
      );
      return `запись есть: ${result.targets.map((target) => `${target.name} за ${target.ms} мс`).join(', ')}; без tools — origin`;
    },
  );

  await step(
    'Запись в origin',
    'Отставшая копия — не отказ: dry-run идёт в новую ветку, а не в существующую main',
    async () => {
      const fx = makeWriteFixture(path.join(temp, 'write-stale'));
      // «Кто-то ещё слил» в оба репозитория: их main уходит вперёд, клоны проверки это не видели — так бывает
      // при продолжении сессии, когда runner не делает fetch. dry-run в существующую ветку git отверг бы сам,
      // не спросив сервер: «[rejected] … (fetch first)».
      advanceRemote(fx.root, fx.remotes, 'plans');
      advanceRemote(fx.root, fx.remotes, 'addons');
      const result = await checkWriteAccess(fx.repo, { env: fx.env() });
      assert.equal(result.ok, true, `права в порядке, а проверка ответила: ${result.message ?? ''}`);
      assert.deepEqual(
        result.targets.map((target) => target.name),
        ['origin', 'tools'],
      );
      assert.deepEqual(
        remoteRefs(fx.remotes),
        ['refs/heads/main', 'refs/heads/main'],
        'dry-run ничего не отправил: в дальних репозиториях только чужие main',
      );
      return 'копия и tools отстают от main — запись всё равно подтверждена, в дальних ничего не добавлено';
    },
  );

  await step('Запись в origin', 'Чужой ключ — отказ с причиной и именем репозитория, а не сбой сети', async () => {
    // Ответы GitHub дословные: у незарегистрированного ключа строки кончаются CRLF — в причине их быть не должно
    const fatal =
      '\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.';
    const refusals = [
      // Валидный deploy-ключ, но другого репозитория
      [
        'origin',
        'ERROR: Permission to owner/plans.git denied to deploy key.',
        'origin',
        /Нет записи в репозиторий origin \(git@github\.com:owner\/plans\.git\): ERROR: Permission to owner\/plans\.git denied to deploy key\. Проверьте agent\/\.ssh\/config/,
      ],
      [
        'tools',
        'git@github-addons: Permission denied (publickey).\r',
        'tools',
        /Нет записи в репозиторий tools \(git@github-addons:owner\/addons\.git\): git@github-addons: Permission denied \(publickey\)\. Проверьте agent\/\.ssh\/config/,
      ],
      [
        'tools',
        'No ED25519 host key is known for github-addons and you have requested strict checking.\nHost key verification failed.',
        'tools',
        /Нет записи в репозиторий tools .*: No ED25519 host key is known for github-addons .* Host key verification failed\. /,
      ],
      // Алиас без блока Host не разрешается именем без точки: это конфиг, а не сеть
      [
        'tools',
        'ssh: Could not resolve hostname github-addons: Name or service not known',
        'tools',
        /Нет записи в репозиторий tools .*Could not resolve hostname github-addons.*agent\/\.ssh\/config/,
      ],
    ];
    const seen = [];
    for (const [deny, stderr, name, expected] of refusals) {
      const fx = makeWriteFixture(path.join(temp, `write-denied-${seen.length}`));
      const result = await checkWriteAccess(fx.repo, { env: fx.env({ deny, stderr: stderr + fatal }) });
      assert.equal(result.ok, false, stderr);
      assert.equal(result.kind, 'denied', `${stderr}: отказ прав не считается сбоем сети`);
      assert.equal(result.name, name, 'в причине видно, какой репозиторий не даёт записи');
      assert.match(result.message, expected);
      seen.push(result.name);
    }
    return seen.map((name) => `${name} не даёт записи`).join(', ');
  });

  await step('Запись в origin', 'Сбой сети — не отсутствие записи: повторы и ожидание сети, без паузы', async () => {
    const outs = [
      'ssh: connect to host github.com port 22: Connection timed out',
      'ssh: Could not resolve hostname github.com: Temporary failure in name resolution',
      'fatal: the remote end hung up unexpectedly',
    ];
    for (const [i, text] of outs.entries()) {
      const fx = makeWriteFixture(path.join(temp, `write-network-${i}`));
      const result = await checkWriteAccess(fx.repo, {
        env: fx.env({ deny: 'all', stderr: text, exit: 255 }),
      });
      assert.equal(result.ok, false, text);
      assert.equal(result.kind, 'network', text);
      assert.equal(result.name, 'origin');
      assert.match(result.message, /не проверена — нет связи/);
      assert.doesNotMatch(result.message, /agent\/\.ssh\/config/, 'про конфиг совет не даётся: права тут ни при чём');
    }
    // Дольше таймаута соединение не установилось — тоже сеть
    const fx = makeWriteFixture(path.join(temp, 'write-network-timeout'));
    const slow = await checkWriteAccess(fx.repo, { env: fx.env({ hang: true }), timeoutMs: 1500 });
    assert.equal(slow.kind, 'network');
    assert.match(slow.message, /таймаут 1500 мс/);
    assert.equal(isNetworkFailure(slow.failure), true, 'таймаут опознаётся как сеть и по структурированной причине');
    return `${outs.length} сбоя связи и таймаут — сеть, а не права`;
  });

  await step(
    'Запись в origin',
    'runner: чужой ключ роняет попытку до агента, рабочие ключи пропускают дальше',
    async () => {
      const fx = makeRunnerFixture(path.join(temp, 'write-runner'));
      const fatal = '\nfatal: Could not read from remote repository.';
      const denied = fx.run('denied', {
        deny: 'tools',
        stderr: 'ERROR: Permission to owner/addons.git denied to deploy key.' + fatal,
      });
      assert.equal(denied.status, 1, denied.stderr);
      assert.equal(denied.result.setupBlocked, true, 'отказ записи — блокирующий сбой: очередь встаёт на паузу');
      assert.equal(denied.result.agentStarted, false);
      assert.equal(denied.result.retryable, true);
      assert.equal(denied.result.network, undefined, 'отказ прав не считается сбоем сети');
      assert.match(
        denied.result.error,
        /^Нет записи в репозиторий tools \(git@github-addons:owner\/addons\.git\): ERROR: Permission to owner\/addons\.git denied to deploy key\. Проверьте agent\/\.ssh\/config/,
      );
      const stages = denied.journal.map((entry) => `${entry.stage}/${entry.event} ${entry.status}`);
      assert.deepEqual(
        stages.slice(-3),
        ['git/write-access info', 'git/write-access error', 'worker/error error'],
        'попытка останавливается на проверке записи — до трекера, worktree и агента',
      );
      assert.equal(denied.journal.at(-2).pre, true, 'сбой до старта агента не считается зацикливанием');
      assert.equal(denied.agentStarted, false, 'файла старта агента нет');
      assert.equal(denied.worktrees, 1, 'worktree попытки не создан');
      // Сбой сети при той же проверке — обычный повтор, без блокировки
      const network = fx.run('network', {
        deny: 'all',
        stderr: 'ssh: connect to host github.com port 22: Connection timed out' + fatal,
        exit: 255,
      });
      assert.equal(network.status, 1, network.stderr);
      assert.equal(network.result.setupBlocked, undefined, 'сеть — не блокирующий сбой');
      assert.equal(network.result.agentStarted, false);
      assert.equal(isNetworkFailure(network.result.network), true);
      assert.match(network.result.error, /не проверена — нет связи/);
      // Рабочие ключи: проверка пройдена, runner идёт дальше (трекера в фикстуре нет — остановится на нём)
      const served = fx.run('served');
      assert.equal(served.result.setupBlocked, undefined);
      const passed = served.journal.map((entry) => `${entry.stage}/${entry.event} ${entry.status}`);
      assert.ok(passed.includes('git/write-access ok'), passed.join(' | '));
      assert.ok(passed.includes('tracker/start info'), 'рабочие ключи пропускают к старту в трекере и агенту');
      assert.equal(
        served.journal.find((entry) => entry.event === 'write-access' && entry.status === 'ok').detail,
        'origin: git@github.com:owner/plans.git, tools: git@github-addons:owner/addons.git',
      );
      // Опрос записи шёл опциями ssh, которые задаёт сам runner: -F <agentHome>/.ssh/config, BatchMode, StrictHostKeyChecking
      const pushes = fx.calls().filter((call) => call.at(-1).startsWith('git-receive-pack'));
      assert.equal(
        pushes.length,
        5,
        'два репозитория в первой и третьей попытке, один во второй — после сбоя не продолжается',
      );
      for (const call of pushes)
        assert.equal(
          call.slice(0, -2).join(' '),
          `-F ${path.join(fx.agentHome, '.ssh', 'config')} -o BatchMode=yes -o StrictHostKeyChecking=yes`,
        );
      assert.deepEqual(remoteRefs(fx.remotes), ['refs/heads/main', 'refs/heads/main'], 'dry-run ничего не отправил');
      return 'чужой ключ tools: попытка остановлена до агента с setupBlocked; сеть — без блокировки; рабочие ключи прошли проверку';
    },
  );

  await step(
    'Запись в origin',
    'Отказ до запуска агента ставит очередь на паузу и сохраняет задачу до ocw resume',
    async () => {
      const tracker = makeFakeTracker();
      const pw = makeWorker(path.join(temp, 'write-paused'), { repo, tracker });
      const task = pw.worker.store.add('tfc-plans', 'Dev-задача #701 «Запись» — dev_get id=701');
      tracker.seed(701, 'queued', 'OpenCode');
      tracker.tasks.get(701).project = 'tfc-plans';
      await pw.worker.launch(pw.worker.store.get(task.id));
      const attempt = pw.worker.store.get(task.id).attempts.at(-1);
      pw.executor.state[attempt.unit] = {
        LoadState: 'loaded',
        ActiveState: 'inactive',
        SubState: 'dead',
        Result: 'failed',
      };
      // То, что пишет runner.mjs при отказе записи: до агента (agentStarted), с setupBlocked
      fs.writeFileSync(
        path.join(attempt.dir, 'result.json'),
        JSON.stringify({
          ok: false,
          error:
            'Нет записи в репозиторий tools (git@github-addons:Jason1258t/tfc-addons.git): ERROR: Permission to Jason1258t/tfc-addons.git denied to deploy key. Проверьте agent/.ssh/config — у каждого репозитория свой блок Host с ключом.',
          setupBlocked: true,
          retryable: true,
          resumeable: false,
          agentStarted: false,
          toolUsed: false,
          finishedAt: Date.now(),
          result: '',
        }),
        { mode: 0o600 },
      );
      await pw.worker.reconcile(pw.worker.store.get(task.id));
      await pw.worker.flushTracker();
      const paused = pw.worker.store.get(task.id);
      assert.equal(pw.worker.store.paused(), true, 'очередь на паузе: следующую задачу ждёт тот же отказ');
      assert.equal(paused.status, 'pending', 'задача не падает — после исправления запустится снова');
      assert.equal(paused.attempts.length, 1);
      assert.equal(paused.retryCount, 0, 'лимит попыток не расходуется');
      assert.match(paused.error ?? '', /Очередь на паузе.*Нет записи в репозиторий tools.*agent\/\.ssh\/config/);
      assert.ok(
        tracker.calls.some((call) => call[0] === 'note' && /Очередь на паузе.*ocw resume/.test(call[2])),
        'в трекер уходят причина и команда продолжения',
      );
      assert.equal(tracker.tasks.get(701).status, 'queued', 'возврата в «Надо» нет: задача остаётся в очереди воркера');
      // Пока пауза — такт ничего не запускает; после resume задача запускается новой попыткой
      pw.worker.sensor = () => ({ availableMiB: 8000, swapFreeMiB: 2000, memoryPsi: 0, checkedAt: Date.now() });
      pw.worker.providerReady = async () => true;
      pw.worker.ensureModel = async () => ({ ok: true });
      pw.worker.networkUp = async () => true;
      pw.worker.normalSince = Date.now() - 60000;
      await pw.worker.tick();
      assert.equal(pw.worker.store.get(task.id).attempts.length, 1, 'на паузе новых попыток нет');
      pw.worker.store.pause(false);
      pw.worker.normalSince = Date.now() - 60000;
      await pw.worker.tick();
      const resumed = pw.worker.store.get(task.id);
      assert.equal(resumed.status, 'running', 'после ocw resume задача запускается');
      assert.equal(resumed.attempts.length, 2);
      assert.equal(resumed.retryCount, 0);
      pw.worker.store.close();
      return 'попытка 1 остановлена до агента, очередь на паузе; после resume — попытка 2 без расхода лимита';
    },
  );

  await step('Очистка', 'Дерево дочерних процессов снимается вместе с unit', async () => {
    const unit = `ocw-contract-${process.pid}-${Date.now()}.service`;
    const script = path.join(temp, 'tree.sh');
    fs.writeFileSync(script, '#!/bin/sh\nsleep 300 &\nsleep 300\n', { mode: 0o755 });
    let child;
    try {
      child = execFileSync(
        'systemd-run',
        ['--user', `--unit=${unit}`, '--service-type=exec', '--quiet', '/bin/sh', script],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (e) {
      const text = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      // Внутри sandbox юнита агента шины systemd нет, а на macOS нет и systemd-run — проверку выполняет владелец
      // на обычном терминале Linux
      if (e.code === 'ENOENT' || /Failed to connect to bus|Connection refused|DBUS|Invalid argument/i.test(text)) {
        results.push({
          group: 'Очистка',
          name: 'Дерево дочерних процессов снимается вместе с unit',
          ok: true,
          skipped: true,
          ms: 0,
          detail: 'пропущено: нет доступа к systemd user manager из текущего окружения',
        });
        return '';
      }
      throw new Error(text.trim() || e.message);
    }
    assert.ok(child !== undefined);
    const executorReal = new Executor(config);
    const state = await executorReal.inspect(unit);
    const pid = Number(state.ExecMainPID ?? 0);
    assert.ok(pid > 0, 'unit должен быть запущен');
    // Дочерние процессы живут в cgroup unit: после остановки их быть не должно
    await executorReal.stop(unit);
    const cgroup = state.ControlGroup;
    let left = 0;
    if (cgroup && fs.existsSync('/sys/fs/cgroup' + cgroup + '/cgroup.procs')) {
      left = fs
        .readFileSync('/sys/fs/cgroup' + cgroup + '/cgroup.procs', 'utf8')
        .split('\n')
        .filter(Boolean).length;
    }
    assert.equal(left, 0, 'в cgroup не должно остаться дочерних процессов');
    return `unit ${unit} остановлен, процессов в cgroup: ${left}`;
  });

  await step('Очистка', 'Изолированный запуск снимает переживший команду потомка (dev #751)', async () => {
    // Проверка только там, где доступен пользовательский systemd: без него runScoped возвращается
    // к обычному запуску (scoped: false), изоляцию проверить нечем.
    try {
      execFileSync('systemctl', ['--user', 'is-active', '--quiet', 'default.target'], { stdio: 'ignore' });
    } catch {
      results.push({
        group: 'Очистка',
        name: 'Изолированный запуск снимает переживший команду потомка (dev #751)',
        ok: true,
        skipped: true,
        ms: 0,
        detail: 'пропущено: нет доступа к systemd user manager из текущего окружения',
      });
      return '';
    }
    const pidFile = path.join(temp, 'scope-daemon.pid');
    const script = path.join(temp, 'scope-leak.sh');
    fs.writeFileSync(
      script,
      `#!/bin/sh\nsetsid sh -c 'echo $$ > ${pidFile}; exec sleep 120' >/dev/null 2>&1 &\nsleep 1\n`,
      { mode: 0o755 },
    );
    const result = await runScoped('/bin/sh', [script], { timeout: 20000 });
    assert.equal(result.scoped, true, 'запуск должен идти во временном scope');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 0, 'потомок должен успеть записать свой pid');
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(fs.existsSync(`/proc/${pid}`), false, 'переживший команду потомок должен быть снят вместе со scope');
    return `потомок ${pid} снят вместе со scope`;
  });

  await step('Очистка', 'Каталог вне worktree не удаляется', async () => {
    const fake = path.join(temp, 'not-a-worktree');
    fs.mkdirSync(fake, { recursive: true });
    const attempt = { worktree: fake, unit: 'ocw-contract-x.service', dir: path.join(temp, 'attempt-x') };
    await assert.rejects(() => archiveAndRemove(config.projects['tfc-plans'], attempt), /worktree/);
    return 'чужая папка не тронута';
  });

  await step('Стенд', 'Заявление о недоступности распознаётся только по тексту', async () => {
    const claims = [
      'Блокировка: стенд недоступен, проверить не смог.',
      'Мост отправителя недоступен, приёмку не выполнял.',
      'Нет доступа к стенду home-server.',
      'Стенд не отвечает уже час.',
    ];
    for (const text of claims) assert.equal(claimsStandUnavailable(text), true, `не распознано: ${text}`);
    const neutral = [
      'Стенд ответил: сценарий ПРОЙДЕН.',
      'stand_runtime: мост отправителя, worker 0.13.0 готов.',
      'Провал сценария: провалов 1, см. rcon.json.',
      'Если стенд недоступен, сохрани строку отказа и повтори другим маршрутом.',
      '- если мост не отвечает, приложи его текст.',
      '',
    ];
    for (const text of neutral) assert.equal(claimsStandUnavailable(text), false, `ложное срабатывание: ${text}`);
    return '4 заявления и 4 нейтральных текста';
  });

  await step('Стенд', 'Стендовый вызов виден по инструменту и команде', async () => {
    assert.equal(standToolTouched('shell', 'node scripts/mcp-call.mjs tfc-pack stand_runtime {}'), true);
    assert.equal(standToolTouched('shell', 'npm run addon-stand -- run tools/ee-extras-mod --chain x'), true);
    assert.equal(standToolTouched('shell', 'git status --short && npm run lint'), false);
    assert.equal(standToolTouched('read', null, ''), false);
    return 'вызовы стенда отличаются от обычной работы';
  });

  await step('Стенд', 'Без TFC_STAND_TARGET самопроверка пропускается', async () => {
    const preflight = await standPreflight({ workflowRepo: temp, env: {} });
    assert.equal(preflight.skipped, true);
    assert.equal(standFactsText(preflight), '', 'пропущенная проверка не попадает в промпт');
    return 'стенд не настроен — фактов нет';
  });

  await step('Стенд', 'Факты самопроверки попадают в промпт как есть', async () => {
    const text = standFactsText(
      { ok: true, text: 'stand_runtime: мост отправителя, worker 0.13.0 готов\n\nstand_jobs: стенд свободен' },
      new Date('2026-12-14T09:00:00Z'),
    );
    assert.match(text, /2026-12-14 09:00/);
    assert.match(text, /stand_runtime: мост отправителя/);
    assert.match(text, /мост отвечает/);
    assert.match(text, /не является фактом/);
    const failed = standFactsText({ ok: false, failures: ['stand_runtime'], text: 'stand_runtime: таймаут' });
    assert.match(failed, /отказ: stand_runtime/);
    return 'зелёная и красная самопроверка описаны по-разному';
  });

  await step('Очередь', 'Задача с незавершённым предшественником ждёт и не тратит попытки', async () => {
    const q = makeWorker(path.join(temp, 'queue-blocked'), { repo });
    const dependent = q.worker.store.add('tfc-plans', 'Dev-задача #31 «Зависимая» — dev_get id=31', 100);
    const ready = q.worker.store.add('tfc-plans', 'Dev-задача #32 «Готовая» — dev_get id=32', 200);
    const reason = 'Задача #30 «Предшественник» не завершена (todo) — задача #31 заблокирована';
    q.worker.store.setBlockedReasons([[31, reason]]);
    assert.equal(q.worker.store.get(dependent.id).blockedReason, reason, 'причина берётся из списка очереди трекера');
    const picked = await q.worker.nextReady();
    assert.equal(picked?.id, ready.id, 'заблокированная задача пропускается, очередь идёт дальше');
    const deferred = q.worker.store.get(dependent.id);
    assert.equal(deferred.status, 'blocked');
    assert.equal(deferred.error, reason);
    assert.ok(deferred.notBefore > Date.now(), 'отложена на blockedDeferMs');
    assert.equal(deferred.attempts.length, 0, 'попытка не начата — бюджет не потрачен');
    assert.equal(deferred.retryCount ?? 0, 0, 'счётчик попыток не растёт');
    q.worker.store.setBlockedReasons([[31, null]]);
    const released = q.worker.store.get(dependent.id);
    assert.equal(released.status, 'pending', 'предшественник завершён — задача снова готова');
    assert.equal(released.blockedReason ?? null, null);
    assert.equal(released.error, null);
    assert.equal(released.notBefore, 0);
    q.worker.store.close();
    return 'пропуск без попытки; снятие блокировки возвращает задачу в очередь';
  });

  await step('Очередь', 'Подготовка цепочки выбирает корень и сохраняет хвост', async () => {
    let rows = [
      { id: 44, project: 'tfc-plans', title: 'd', queuedAt: 100, queueGeneration: 1, blockedReason: 'Зависимость #43' },
      { id: 45, project: 'tfc-plans', title: 'tail', queuedAt: 200, queueGeneration: 1 },
      { id: 46, project: 'tfc-plans', title: 'denied', queuedAt: 300, queueGeneration: 1, workerMayTake: false },
    ];
    let prepares = 0;
    const tracker = {
      siteUrl: 'http://tracker.test/dev',
      publish: async () => {},
      queued: async () => rows,
      note: async () => {},
      prepareDependencies: async (id) => {
        assert.equal(id, 44);
        prepares++;
        rows = [
          { id: 41, project: 'tfc-plans', title: 'a', queuedAt: 1, queueGeneration: 1 },
          {
            id: 42,
            project: 'tfc-plans',
            title: 'b',
            queuedAt: 2,
            queueGeneration: 1,
            blockedReason: 'Зависимость #41',
          },
          {
            id: 43,
            project: 'tfc-plans',
            title: 'c',
            queuedAt: 3,
            queueGeneration: 1,
            blockedReason: 'Зависимость #42',
          },
          { ...rows[0], queuedAt: 4 },
          rows[1],
        ];
        return { changed: true, ids: [41, 42, 43, 44] };
      },
    };
    const q = makeWorker(path.join(temp, 'queue-prepare'), { repo, tracker });
    await q.worker.syncTracker();
    assert.equal(
      q.worker.store.list().some((t) => t.devId === 46),
      false,
    );
    const picked = await q.worker.nextReady();
    assert.equal(picked.devId, 41);
    assert.equal(prepares, 1);
    assert.deepEqual(
      q.worker.store
        .list()
        .sort((a, b) => a.queueAt - b.queueAt)
        .map((t) => t.devId),
      [41, 42, 43, 44, 45],
    );
    assert.equal(
      q.worker.store.list().every((t) => t.attempts.length === 0),
      true,
    );
    tracker.prepareDependencies = async () => {
      throw new Error('Воркеру запрещено брать #41');
    };
    q.worker.store.setBlockedReasons([[41, 'зависимость']]);
    const tail = await q.worker.nextReady();
    assert.equal(tail.devId, 45);
    assert.match(q.worker.store.get(picked.id).error, /запрещено/);
    assert.equal(
      q.worker.store.list().every((t) => t.attempts.length === 0),
      true,
    );
    q.worker.store.close();
    return 'd→tail преобразовано в a→b→c→d→tail; корень выбран без попытки, denied не забирается';
  });

  worker.store.close();
} catch (e) {
  results.push({ group: 'Окружение', name: 'Проверка', ok: false, ms: 0, detail: e?.message ?? String(e) });
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
const passed = results.filter((r) => r.ok).length;
const skipped = results.filter((r) => r.skipped).length;
if (asJson) console.log(JSON.stringify({ results, passed, failed, skipped }, null, 2));
else {
  for (const r of results)
    console.log(
      `${r.skipped ? 'ПРОПУСК' : r.ok ? 'OK  ' : 'ОШИБКА'} ${r.group} — ${r.name}${r.detail ? ` (${r.detail})` : ''}`,
    );
  console.log(
    failed
      ? `Проверки контрактов worker: ${passed} из ${results.length}, ошибок — ${failed}${
          skipped ? `, пропущено — ${skipped}` : ''
        }`
      : `Проверки контрактов worker: OK${skipped ? ` (пропущено — ${skipped})` : ''}`,
  );
}
process.exit(failed ? 1 : 0);
