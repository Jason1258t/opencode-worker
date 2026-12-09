#!/usr/bin/env node
/**
 * Проверки контрактов worker (dev #486): попытка, журнал, диагностика, восстановление.
 * Проверки изолированные: своя очередь, свои каталоги, настоящий git в temp, настоящий systemd user unit
 * для очистки дерева дочерних процессов. Ни сеть, ни живая очередь worker не затрагиваются.
 *
 *   node server/opencode-worker/contracts.mjs [--json]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from './config.mjs';
import { prepareMain, prepareWorkspaces } from './workspaces.mjs';
import { fileURLToPath } from 'node:url';
import { Worker, workerVersion } from './worker.mjs';
import { Executor, archiveAndRemove } from './executor.mjs';
import { detectLoop } from './loop.mjs';
import { safeEndpoint, networkFailure, isNetworkFailure, probeNetwork, retrySafety } from './net.mjs';
import { createTrackerClient } from './tracker.mjs';
import { restoreCancelledAttempt } from './artifacts.mjs';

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
    return this.state[unit] ?? { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', Result: 'success' };
  }
  async start(task, attempt) {
    this.started.push(attempt.unit);
    this.state[attempt.unit] = { LoadState: 'loaded', ActiveState: 'active', SubState: 'running', Result: 'success' };
  }
  async stop(unit) {
    this.stopped.push(unit);
    this.state[unit] = { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', Result: 'success' };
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
      toolUsed: true,
      network: failure,
      finishedAt: Date.now(),
      result: '',
    }),
    { mode: 0o600 },
  );
  return attempt;
}

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-contracts-')));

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
  await step('Модули', 'API воркера загружается и отдаёт createApi', async () => {
    const api = await import('./api.mjs');
    assert.equal(typeof api.createApi, 'function');
    return 'api.mjs разобран';
  });

  await step('Обновление', 'Проверка обновления воркера сравнивает версии, сеть не нужна', async () => {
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
    // Цель новее текущей версии: обновление доступно, в сообщении — целевая версия
    const next = makeWorker(path.join(temp, 'update-on'), {
      repo,
      extra: { workerUpdate: { enabled: true, targetVersion: '99.0.0', checkMs: 3600000 } },
    });
    await next.worker.checkWorkerUpdate();
    const on = next.worker.status().update;
    assert.equal(on.enabled, true);
    assert.equal(on.current, current, 'текущая версия — из package.json');
    assert.equal(on.latest, '99.0.0');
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
      extra: { workerUpdate: { enabled: true, targetVersion: null, checkMs: 3600000 } },
    });
    await noTarget.worker.checkWorkerUpdate();
    const none = noTarget.worker.status().update;
    assert.equal(none.available, false, 'без целевой версии обновление не предлагается');
    assert.equal(none.message, null);
    noTarget.worker.store.close();
    return `версия ${current}, цель 99.0.0 — обновление доступно; без цели и без флага — не предлагается`;
  });

  await step('Зависимости', 'Worktree загружает пакеты своей ветки и восстанавливает ссылки', async () => {
    const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/worktree-workspaces.mjs');
    const fixture = path.join(temp, 'workspace-fixture');
    fs.mkdirSync(path.join(fixture, 'scripts'), { recursive: true });
    fs.copyFileSync(source, path.join(fixture, 'scripts/worktree-workspaces.mjs'));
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

  await step('Сбой сети', 'Повтор одного сбоя без прогресса останавливает автопродолжение', async () => {
    const task = worker.store.add('tfc-plans', 'Dev-задача #4 «Сбой сети» — dev_get id=4');
    await worker.launch(worker.store.get(task.id));
    await crashAttempt(worker, executor, repo, temp, task.id);
    await worker.reconcile(worker.store.get(task.id));
    assert.equal(worker.store.get(task.id).status, 'pending');
    await worker.launch(worker.store.get(task.id));
    await crashAttempt(worker, executor, repo, temp, task.id);
    await worker.reconcile(worker.store.get(task.id));
    const after = worker.store.get(task.id);
    assert.equal(after.status, 'failed', 'зацикливание останавливает автопродолжение');
    assert.equal(after.loop?.detected, true, 'повтор подписи без прогресса распознан');
    return after.loop?.reason ?? 'зацикливание распознано';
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
    // Проверка связи: без адреса связь считается доступной, отказ loopback — сети нет (внешняя сеть не трогается)
    assert.equal(await probeNetwork(''), true, 'проверять нечем — ожидание сети не включается');
    assert.equal(await probeNetwork('http://127.0.0.1:9/x', { timeoutMs: 1000 }), false, 'отказ соединения — сети нет');
    return `${failure.operation} · ${failure.endpoint} · HTTP ${failure.status} · ${failure.cause.code}`;
  });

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

  await step('Очистка', 'Каталог вне worktree не удаляется', async () => {
    const fake = path.join(temp, 'not-a-worktree');
    fs.mkdirSync(fake, { recursive: true });
    const attempt = { worktree: fake, unit: 'ocw-contract-x.service', dir: path.join(temp, 'attempt-x') };
    await assert.rejects(() => archiveAndRemove(config.projects['tfc-plans'], attempt), /worktree/);
    return 'чужая папка не тронута';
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
