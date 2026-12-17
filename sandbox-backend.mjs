/**
 * SandboxBackend — жизненный цикл изолированных dev-песочниц для попыток (dev #815).
 *
 * Контракт (раздел 5 протокола #814):
 *   create({ taskId, attemptId, repoPath, branch }) → meta
 *   prepare({ taskId, attemptId }) → { env, dirs }
 *   run({ taskId, attemptId, inputJson }) → { unit, started }
 *   collect({ taskId, attemptId }) → { meta, state, journal, artifacts, artDir }
 *   destroy({ taskId, attemptId }) → { removed, taskId, attemptId }
 *   selfcheck() → { ok, details[] }
 *
 * Каждая попытка — свой systemd user unit ocw-sandbox-<taskId>-<attemptId>.service
 * с жёсткой изоляцией (ProtectSystem=strict, InaccessiblePaths, ReadWritePaths только свои каталоги,
 * лимиты CPU/Memory/Tasks, NoNewPrivileges и т.д.). Бизнес-логика не зависит от runtime —
 * запуск выделен в отдельный этап run, контракт стабилен.
 *
 * Импортирует только существующие модули воркера (Executor, artifacts, protected-paths, process, config)
 * и встроенные Node. Не дублирует логику executor.mjs/workspaces.mjs/artifacts.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './process.mjs';
import { Executor, archiveAndRemove } from './executor.mjs';
import { artifactList } from './artifacts.mjs';
import { checkCommand } from './protected-paths.mjs';
import { loadConfig } from './config.mjs';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const runnerPath = path.join(moduleDir, 'sandbox-runner.mjs');

/** Версия интерфейса SandboxBackend. */
export const SANDBACKEND_INTERFACE_VERSION = 1;

/** Имя systemd user slice для песочниц. */
const SLICE = 'ocw.slice';

/** Префикс имени unit песочницы. */
const UNIT_PREFIX = 'ocw-sandbox';

/** Таймаут запуска systemd-run (мс). */
const START_TIMEOUT_MS = 15000;

/** Линии хвоста журнала при collect. */
const JOURNAL_LINES = 2000;

function isoTime() {
  return new Date().toISOString();
}

/** Читать JSON-файл безопасно (вернёт null при отсутствии/повреждении). */
function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonFile(file, value, mode = 0o600) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode });
  return value;
}

/** Рекурсивно удалить каталог (игнорируя отсутствие). */
function removeDir(dir) {
  if (!fs.existsSync(dir)) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Имя unit песочницы. */
function unitName(taskId, attemptId) {
  return `${UNIT_PREFIX}-${taskId}-${attemptId}.service`;
}

/** Подразумеваемые пути по умолчанию (если конфиг недоступен). */
const DEFAULT_STATE_DIR = '/var/lib/ocworker/control';
const DEFAULT_AGENT_HOME = '/var/lib/ocworker/agent';

export class SandboxBackend {
  constructor({ configPath, stateDir, agentHome } = {}) {
    let config;
    try {
      config = loadConfig(configPath);
    } catch {
      config = null;
    }
    this.config = config;
    this.stateDir = (config && config.stateDir) || stateDir || DEFAULT_STATE_DIR;
    this.agentHome = agentHome || DEFAULT_AGENT_HOME;
    this.sandboxRoot = path.join(this.stateDir, 'sandboxes');
    this.executor = new Executor(config || {});
    this._runCounter = 0;
  }

  /* ── create ────────────────────────────────────────────────────────── */

  async create({ taskId, attemptId, repoPath, branch }) {
    if (!taskId || !attemptId) throw new Error('taskId и attemptId обязательны');
    const taskDir = path.join(this.sandboxRoot, String(taskId));
    const attemptDir = path.join(taskDir, String(attemptId));
    const sandboxDir = path.join(attemptDir, 'sandbox');
    const workspaceDir = path.join(attemptDir, 'workspace');
    const artDir = path.join(attemptDir, 'artifacts');

    for (const dir of [taskDir, attemptDir, sandboxDir, workspaceDir, artDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    const meta = {
      taskId: String(taskId),
      attemptId: String(attemptId),
      branch: branch ?? null,
      repoPath: repoPath ?? null,
      status: 'created',
      createdAt: isoTime(),
      interfaceVersion: SANDBACKEND_INTERFACE_VERSION,
      dirs: {
        taskDir,
        attemptDir,
        sandboxDir,
        workspaceDir,
        artDir,
        input: path.join(attemptDir, 'input.json'),
      },
    };
    writeJsonFile(path.join(attemptDir, 'meta.json'), meta, 0o600);
    return meta;
  }

  /* ── prepare ───────────────────────────────────────────────────────── */

  async prepare({ taskId, attemptId }) {
    const meta = await this._readMeta(taskId, attemptId);
    if (meta.status !== 'created') {
      throw new Error(`Попытка ${taskId}/${attemptId} не создана (status=${meta.status})`);
    }
    const { taskDir, attemptDir, sandboxDir, workspaceDir, artDir } = meta.dirs;

    // Отдельное окружение попытки: свой HOME и XDG-каталоги внутри sandboxDir.
    const homeDir = sandboxDir;
    const cacheDir = path.join(sandboxDir, 'cache');
    const configDir = path.join(sandboxDir, 'config');
    const dataDir = path.join(sandboxDir, 'data');
    for (const dir of [cacheDir, configDir, dataDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    const env = {
      ...process.env,
      HOME: homeDir,
      XDG_CACHE_HOME: cacheDir,
      XDG_CONFIG_HOME: configDir,
      XDG_DATA_HOME: dataDir,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`,
    };

    return {
      env,
      dirs: { taskDir, attemptDir, sandboxDir, workspaceDir, artDir },
    };
  }

  /* ── run ───────────────────────────────────────────────────────────── */

  async run({ taskId, attemptId, inputJson }) {
    const meta = await this._readMeta(taskId, attemptId);
    if (!meta) throw new Error(`Попытка ${taskId}/${attemptId} не найдена (create не вызван)`);
    if (meta.status === 'destroyed') throw new Error(`Попытка ${taskId}/${attemptId} уже удалена`);

    const { attemptDir, workspaceDir, sandboxDir, artDir, input: inputPath } = meta.dirs;

    // inputJson пишется в attemptDir/input.json (mode 0o600).
    fs.writeFileSync(inputPath, JSON.stringify(inputJson ?? {}, null, 2) + '\n', { mode: 0o600 });

    const command = inputJson && inputJson.command;
    const args = inputJson && Array.isArray(inputJson.args) ? inputJson.args : [];
    if (!command || typeof command !== 'string') {
      throw new Error('inputJson.command обязателен');
    }

    // Пункт 3: проверка политики protected-paths перед запуском.
    const verdict = checkCommand({ command, args, cwd: workspaceDir });
    if (!verdict.ok) {
      throw new Error(`Запуск заблокирован политикой изоляции: ${verdict.error}`);
    }

    // Предзапускная защита от записи в системные пути sandbox (InaccessiblePaths):
    // отвергаем до запуска unit, чтобы не полагаться только на runtime EACCES.
    this._rejectInaccessibleWrite(command, args, workspaceDir);

    // Restart/resume: старый unit того же taskId/attempt останавливается перед новым запуском.
    const unit = unitName(taskId, attemptId);
    await this._stopUnit(unit);

    const env = await this._envFor(taskId, attemptId);

    const properties = {
      Slice: SLICE,
      CPUQuota: '20%',
      MemoryMax: '1G',
      TasksMax: '256',
      IOWeight: '10',
      TimeoutStopSec: '10s',
      OOMPolicy: 'kill',
      KillMode: 'control-group',
      Nice: '10',
      IOSchedulingClass: 'best-effort',
      IOSchedulingPriority: '7',
      ProtectSystem: 'strict',
      ProtectHome: 'read-only',
      PrivateTmp: 'yes',
      NoNewPrivileges: 'yes',
      RestrictSUIDSGID: 'yes',
      ProtectKernelTunables: 'yes',
      PrivateUsers: 'yes',
      ProtectControlGroups: 'yes',
      ReadWritePaths: [workspaceDir, attemptDir, sandboxDir, artDir, inputPath].join(' '),
      InaccessiblePaths: this._inaccessiblePaths().join(' '),
      WorkingDirectory: workspaceDir,
    };

    // Окружение попытки передаётся в unit через --setenv (HOME, XDG_*).
    const setenv = [
      `HOME=${env.HOME}`,
      `XDG_CACHE_HOME=${env.XDG_CACHE_HOME}`,
      `XDG_CONFIG_HOME=${env.XDG_CONFIG_HOME}`,
      `XDG_DATA_HOME=${env.XDG_DATA_HOME}`,
    ];

    const argsList = [
      '--user',
      `--unit=${unit}`,
      '--service-type=exec',
      '--quiet',
      `--working-directory=${workspaceDir}`,
      ...setenv.map((v) => `--setenv=${v}`),
      ...Object.entries(properties).map(([k, v]) => `--property=${k}=${v}`),
      process.execPath,
      runnerPath,
      inputPath,
    ];

    await run('systemd-run', argsList, { timeout: START_TIMEOUT_MS });
    return { unit, started: true };
  }

  /* ── collect ───────────────────────────────────────────────────────── */

  async collect({ taskId, attemptId }) {
    const meta = await this._readMeta(taskId, attemptId);
    if (!meta) throw new Error(`Попытка ${taskId}/${attemptId} не найдена`);
    const { artDir } = meta.dirs;
    const unit = unitName(taskId, attemptId);

    const executor = new Executor(this.config || {});
    let state;
    try {
      state = await executor.inspect(unit);
    } catch {
      state = { note: 'unit не найден или уже удалён' };
    }
    let journal;
    try {
      journal = await executor.journal(unit, { lines: JOURNAL_LINES });
    } catch {
      journal = '';
    }
    const artifacts = artifactList(artDir);

    return {
      meta,
      state,
      journal,
      artifacts,
      artDir,
    };
  }

  /* ── destroy ───────────────────────────────────────────────────────── */

  async destroy({ taskId, attemptId }) {
    const meta = await this._readMeta(taskId, attemptId);
    if (!meta) return { removed: false, taskId, attemptId };
    const { attemptDir, workspaceDir } = meta.dirs;
    const unit = unitName(taskId, attemptId);

    // Остановить unit.
    try {
      await this.executor.stop(unit);
    } catch {
      // ignore — unit мог уже остановиться
    }

    // Если отменённая попытка с worktree — архивируем перед удалением.
    if (meta.status === 'cancelled' && workspaceDir && fs.existsSync(workspaceDir)) {
      try {
        const project = { repo: meta.repoPath };
        const attempt = {
          worktree: workspaceDir,
          dir: attemptDir,
          unit,
          branch: meta.branch,
        };
        await archiveAndRemove(project, attempt);
      } catch {
        // архив не критичен — продолжить удаление каталогов
      }
    } else if (workspaceDir && fs.existsSync(workspaceDir)) {
      // Удалить worktree, если зарегистрирован.
      try {
        await this._removeWorktreeIfRegistered(meta.repoPath, workspaceDir);
      } catch {
        // ignore
      }
    }

    // Удалить все каталоги попытки рекурсивно.
    removeDir(attemptDir);

    // Удалить пустой taskDir (родитель attemptDir), если остался — не оставлять следов попытки.
    const taskDir = path.dirname(attemptDir);
    try {
      if (taskDir !== this.sandboxRoot && fs.existsSync(taskDir)) {
        const entries = fs.readdirSync(taskDir);
        if (entries.length === 0) fs.rmdirSync(taskDir);
      }
    } catch {
      /* ignore */
    }

    return { removed: true, taskId, attemptId };
  }

  /* ── selfcheck ─────────────────────────────────────────────────────── */

  async selfcheck() {
    const details = [];
    const taskId = 'selfcheck';
    const attemptId = 1;
    let ok = true;

    try {
      // 1) create
      const meta = await this.create({
        taskId,
        attemptId,
        repoPath: this.stateDir,
        branch: 'selfcheck',
      });
      details.push({ step: 'create', ok: true, dirs: meta.dirs });

      // 2) prepare — отдельный HOME/XDG.
      const prepared = await this.prepare({ taskId, attemptId });
      const homeOk = prepared.env.HOME === prepared.dirs.sandboxDir;
      const xdgOk =
        prepared.env.XDG_CACHE_HOME === path.join(prepared.dirs.sandboxDir, 'cache') &&
        prepared.env.XDG_CONFIG_HOME === path.join(prepared.dirs.sandboxDir, 'config') &&
        prepared.env.XDG_DATA_HOME === path.join(prepared.dirs.sandboxDir, 'data');
      details.push({
        step: 'prepare',
        ok: homeOk && xdgOk,
        envKeys: { HOME: prepared.env.HOME, XDG_CACHE_HOME: prepared.env.XDG_CACHE_HOME },
      });

      // 3) run — записать тестовый файл в свой workspace.
      const inputJson = {
        command: 'sh',
        args: ['-c', 'echo sandbox-ok > selfcheck.txt && cat selfcheck.txt'],
      };
      const runResult = await this.run({ taskId, attemptId, inputJson });
      details.push({ step: 'run', ok: !!runResult.started, unit: runResult.unit });

      // Подождать завершения unit (короткая команда — до 20 с).
      const finished = await this._waitUnitInactive(unitName(taskId, attemptId), 20000);
      details.push({ step: 'run-finished', ok: finished });

      // 4) collect.
      const collected = await this.collect({ taskId, attemptId });
      const selfcheckFile = path.join(prepared.dirs.workspaceDir, 'selfcheck.txt');
      const fileOk = fs.existsSync(selfcheckFile) && fs.readFileSync(selfcheckFile, 'utf8').trim() === 'sandbox-ok';
      details.push({
        step: 'collect',
        ok: !!collected.meta && Array.isArray(collected.artifacts) && fileOk,
        state: collected.state,
        artifacts: collected.artifacts.length,
        fileOk,
      });

      // 5) destroy — каталоги Attempt удалены.
      const destroyed = await this.destroy({ taskId, attemptId });
      const removed = !fs.existsSync(prepared.dirs.attemptDir);
      details.push({ step: 'destroy', ok: destroyed.removed && removed, attemptDirRemoved: removed });

      // 6) Запись в контрольный ресурс /etc/hostname внутри изолированного unit — отказ EACCES.
      const eacces = await this._testInaccessibleHostname();
      details.push({ step: 'inaccessible-hostname', ok: eacces.ok, detail: eacces.detail });
      if (!eacces.ok) ok = false;
    } catch (e) {
      ok = false;
      details.push({ step: 'error', ok: false, error: String(e?.message ?? e) });
      // Попытка навести порядок.
      try {
        await this.destroy({ taskId, attemptId });
      } catch {
        /* ignore */
      }
    }

    return { ok, details };
  }

  /* ── внутренниеhelpers ─────────────────────────────────────────────── */

  async _readMeta(taskId, attemptId) {
    const attemptDir = path.join(this.sandboxRoot, String(taskId), String(attemptId));
    return readJsonFile(path.join(attemptDir, 'meta.json'));
  }

  async _envFor(taskId, attemptId) {
    const prepared = await this.prepare({ taskId, attemptId });
    return prepared.env;
  }

  async _stopUnit(unit) {
    try {
      await this.executor.stop(unit);
    } catch {
      /* ignore — unit может не существовать */
    }
    // Даём systemd короткое время завершить остановку.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  async _waitUnitInactive(unit, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const executor = new Executor(this.config || {});
    while (Date.now() < deadline) {
      try {
        const state = await executor.inspect(unit);
        if (state.ActiveState !== 'active' && state.ActiveState !== 'activating') return true;
      } catch {
        return true; // unit не найден — считаем завершённым
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return false;
  }

  _inaccessiblePaths() {
    const agentHome = this.agentHome;
    const stateDir = this.stateDir;
    const paths = [
      '/etc',
      '/var/lib',
      '/opt',
      '/usr',
      path.join(agentHome, '.ssh'),
      path.join(agentHome, '.config', 'opencode'),
      path.join(stateDir, 'queue.db'),
      path.join(stateDir, 'queue.db-wal'),
      path.join(stateDir, 'queue.db-shm'),
      path.join(stateDir, 'queue.db.lock'),
      path.join(stateDir, 'client.json'),
      path.join(stateDir, 'config.json'),
    ];
    // Дedupe + только существующие/корректные absolute paths.
    return [...new Set(paths.filter((p) => p && path.isAbsolute(p)))];
  }

  /** Отказать в запуске, если команда пишет в системные пути sandbox (/etc, /var/lib, /opt, /usr). */
  _rejectInaccessibleWrite(command, args, cwd) {
    const sysPaths = ['/etc', '/var/lib', '/opt', '/usr'];
    const resolved = (p) => path.normalize(path.isAbsolute(p) ? p : path.resolve(cwd || process.cwd(), p));
    const inSandboxRoot = (r) => r === this.sandboxRoot || r.startsWith(this.sandboxRoot + path.sep);
    const inProtected = (candidate) => {
      const r = resolved(candidate);
      if (inSandboxRoot(r)) return null; // eigene каталоги песочницы writable через ReadWritePaths
      return sysPaths.find((pp) => r === pp || r.startsWith(pp + path.sep));
    };
    const base = path.basename(command);
    const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
    const WRITE_CMDS = new Set([
      'rm',
      'rmdir',
      'unlink',
      'shred',
      'mv',
      'dd',
      'truncate',
      'tee',
      'install',
      'rsync',
      'cp',
      'ln',
      'chmod',
      'chown',
      'chgrp',
      'patch',
    ]);

    // Shell -c: перенаправления / tee / деструктив в защищённые пути.
    if (SHELLS.has(base)) {
      const cIndex = args.findIndex((a) => a === '-c' || a === '-lc' || a === '-ec');
      if (cIndex !== -1 && typeof args[cIndex + 1] === 'string') {
        const script = args[cIndex + 1];
        for (const m of script.matchAll(/>>?\s*["']?(\S+)/g)) {
          const hit = inProtected(m[1]);
          if (hit) throw new Error(`Запись в защищённый путь ${hit} запрещена политикой изоляции`);
        }
        for (const m of script.matchAll(/\btee\b[^;|&]*(\S+)/g)) {
          const hit = inProtected(m[1]);
          if (hit) throw new Error(`Запись в защищённый путь ${hit} запрещена политикой изоляции`);
        }
        const destruct =
          /(^|[\s;|&()])(rm|rmdir|unlink|shred|mv|dd|truncate|mkfs\w*|chmod|chown|chgrp|install|rsync|cp|ln|patch|sed\s+-i)\b/;
        if (destruct.test(script)) {
          for (const tok of script.matchAll(/["']?(\/[A-Za-z0-9._\-/]+)["']?/g)) {
            const hit = inProtected(tok[1]);
            if (hit) throw new Error(`Деструктив в защищённом пути ${hit} запрещён политикой изоляции`);
          }
        }
      }
    }

    // Прямые деструктивные команды с аргументом в защищённом пути.
    if (WRITE_CMDS.has(base)) {
      for (const a of args) {
        const hit = inProtected(a);
        if (hit) throw new Error(`${base}: защищённый путь ${hit} — деструктивные действия запрещены`);
      }
    }
  }

  async _removeWorktreeIfRegistered(repo, worktree) {
    if (!repo || !fs.existsSync(repo)) return;
    const { stdout } = await run('git', ['-C', repo, 'worktree', 'list', '--porcelain'], {
      timeout: 30000,
      allowFailure: true,
    });
    const registered = stdout
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .some((l) => {
        try {
          return fs.realpathSync(l.slice(9)) === fs.realpathSync(worktree);
        } catch {
          return false;
        }
      });
    if (registered) {
      await run('git', ['-C', repo, 'worktree', 'remove', '--force', worktree], {
        timeout: 60000,
      });
    }
  }

  async _testInaccessibleHostname() {
    // Прямой systemd-run с теми же свойствами изоляции: запись в /etc/hostname должна упасть с EACCES.
    const unit = `ocw-sandbox-selfcheck-eacces-${process.pid}-${Date.now()}`;
    try {
      await run(
        'systemd-run',
        [
          '--user',
          `--unit=${unit}`,
          '--quiet',
          '--property=ProtectSystem=strict',
          '--property=InaccessiblePaths=/etc:/var/lib:/opt:/usr',
          '--property=NoNewPrivileges=yes',
          '--property=PrivateTmp=yes',
          '--property=ProtectHome=read-only',
          '--property=PrivateUsers=yes',
          '--property=ProtectKernelTunables=yes',
          '--property=ProtectControlGroups=yes',
          '--property=RestrictSUIDSGID=yes',
          '/bin/sh',
          '-c',
          'echo x > /etc/hostname',
        ],
        { timeout: 15000, allowFailure: true },
      );
      const executor = new Executor(this.config || {});
      // Подождать завершения unit (команда быстрая — до 15 с).
      const deadline = Date.now() + 15000;
      let state = {};
      while (Date.now() < deadline) {
        try {
          state = await executor.inspect(unit);
        } catch {
          state = { ActiveState: 'not-found', Result: 'not-found' };
        }
        if (state.ActiveState !== 'active' && state.ActiveState !== 'activating') break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      const failed = state.ActiveState === 'failed' && state.Result === 'exit-code';
      const codeOk = Number(state.ExecMainCode) === 1 && Number(state.ExecMainStatus) === 2;
      await run('systemctl', ['--user', 'stop', unit], { timeout: 10000, allowFailure: true });
      await run('systemctl', ['--user', 'reset-failed'], { timeout: 10000, allowFailure: true });
      return {
        ok: failed && codeOk,
        detail: `ActiveState=${state.ActiveState} Result=${state.Result} code=${state.ExecMainCode} status=${state.ExecMainStatus}`,
      };
    } catch (e) {
      await run('systemctl', ['--user', 'stop', unit], { timeout: 10000, allowFailure: true });
      await run('systemctl', ['--user', 'reset-failed'], { timeout: 10000, allowFailure: true });
      return { ok: false, detail: String(e?.message ?? e) };
    }
  }
}
