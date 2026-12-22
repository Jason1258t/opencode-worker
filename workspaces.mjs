import { hasUnknownBaseChanges } from './registered-worktrees.mjs';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { git, run } from './process.mjs';
import { isNetworkFailure, networkFailure } from './net.mjs';

/** Пути из .gitmodules: никакие команды подготовки не выходят за пределы выданного репозитория. */
async function submodules(repo, env) {
  const file = path.join(repo, '.gitmodules');
  if (!fs.existsSync(file)) return [];
  const result = await run(
    'git',
    ['-C', repo, 'config', '--file', file, '--null', '--get-regexp', '^submodule\\..*\\.path$'],
    {
      env,
      timeout: 120000,
      allowFailure: true,
    },
  );
  if (result.code === 1 && !result.timedOut) return [];
  if (result.code !== 0) throw new Error(`Не удалось прочитать .gitmodules: ${result.stderr.trim()}`);
  const paths = result.stdout
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.slice(entry.indexOf('\n') + 1));
  const seen = new Set();
  for (const rel of paths) {
    if (
      !rel ||
      path.isAbsolute(rel) ||
      /^[A-Za-z]:/.test(rel) ||
      rel.includes('\\') ||
      /[\0\r\n]/.test(rel) ||
      rel.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') ||
      seen.has(rel)
    )
      throw new Error(`Небезопасный путь подмодуля: ${rel}`);
    seen.add(rel);
  }
  return paths;
}

/** Git внутри пустого подмодуля видит родительский clone — такая проверка не доказывает готовность пакета. */
async function initializedSubmodule(dir, env) {
  if (!fs.existsSync(path.join(dir, '.git'))) return false;
  const result = await run('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    env,
    timeout: 120000,
    allowFailure: true,
  });
  return result.code === 0 && fs.realpathSync(result.stdout.trim()) === fs.realpathSync(dir);
}

/** Смена gitlink не должна затирать ignored-файлы: Git при checkout иногда перезаписывает их без --force. */
async function protectLocalFiles(parent, rel, dir, env) {
  const command = (root, args, extra = {}) => run('git', ['-C', root, ...args], { env, timeout: 600000, ...extra });
  const indexed = await command(parent, ['ls-files', '--stage', '-z', '--', rel]);
  const pin = /^160000 ([a-f0-9]+) 0\t/.exec(indexed.stdout)?.[1];
  if (!pin) throw new Error(`У подмодуля ${rel} нет однозначного gitlink в индексе`);
  const head = await command(dir, ['rev-parse', 'HEAD']);
  if (head.stdout.trim() === pin) return;
  const known = await command(dir, ['cat-file', '-e', `${pin}^{commit}`], { allowFailure: true });
  if (known.code !== 0) await command(dir, ['fetch', 'origin', pin]);
  // run() ограничивает вывод журнала: перечень файлов читаем целиком или отказываем при превышении лимита.
  const list = (args) =>
    execFileSync('git', ['-C', dir, ...args], {
      env,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 32 * 1024 ** 2,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split('\0')
      .filter(Boolean);
  const target = new Set(list(['ls-tree', '-r', '-z', '--name-only', pin]));
  const local = new Set();
  for (const flags of [[], ['--ignored']]) {
    for (const name of list(['ls-files', '--others', '--exclude-standard', '-z', ...flags])) local.add(name);
  }
  // Файл может стать каталогом и наоборот: проверяем точное совпадение и оба направления вложенности.
  const parents = (name) => {
    const parts = name.split('/');
    return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
  };
  const targetParents = new Set([...target].flatMap(parents));
  const collisions = [...local].filter(
    (name) => target.has(name) || targetParents.has(name) || parents(name).some((parent) => target.has(parent)),
  );
  if (collisions.length)
    throw new Error(
      `Подмодуль ${rel}: смена коммита перезапишет ignored/untracked файлы: ${collisions.slice(0, 10).join(', ')}. Сохраните их вне checkout и повторите подготовку.`,
    );
}

/**
 * Все подмодули, включая вложенные, до npm ci и агента. Имя prepareTools сохранено для совместимости caller'ов.
 * В новом worktree каждый клон берёт объекты основной копии через reference/dissociate и остаётся независимым.
 * Продолжение попытки сохраняет HEAD и правки уже заполненных модулей; заполняются только отсутствующие.
 */
export async function prepareTools(repo, worktree = repo, { env = process.env, preserveInitialized = false } = {}) {
  const prepare = async (source, target) => {
    const paths = await submodules(target, env);
    if (!paths.length) return;
    await run('git', ['-C', target, 'submodule', 'sync'], { env, timeout: 600000 });
    for (const rel of paths) {
      const dir = path.join(target, rel);
      const initialized = await initializedSubmodule(dir, env);
      if (!preserveInitialized || !initialized) {
        if (initialized) await protectLocalFiles(target, rel, dir, env);
        const args = ['-C', target, 'submodule', 'update', '--init'];
        const reference = path.join(source, rel);
        if (fs.realpathSync(source) !== fs.realpathSync(target) && (await initializedSubmodule(reference, env)))
          args.push('--reference', reference, '--dissociate');
        args.push('--', rel);
        // Без --force и удаления каталогов: конфликт с чужими ignored/untracked файлами требует разбора хозяином.
        await run('git', args, { env, timeout: 600000 });
      }
      if (!(await initializedSubmodule(dir, env))) throw new Error(`Подмодуль ${rel} не подготовлен`);
      await prepare(fs.existsSync(path.join(source, rel)) ? path.join(source, rel) : dir, dir);
    }
  };
  await prepare(path.resolve(repo), path.resolve(worktree));
}

/** Зависимости основной копии соответствуют lock-файлу после fetch/merge. */
export async function prepareMain(repo, env, { recordedWorktrees = [] } = {}) {
  if (!fs.existsSync(path.join(repo, 'package-lock.json'))) return;
  await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: repo, env, timeout: 600000 });
  if (await hasUnknownBaseChanges(repo, recordedWorktrees))
    throw new Error('npm ci оставил изменения в основной копии — запуск остановлен');
}

/** Таймаут одного dry-run push: соединение и список ссылок длятся секунды, дольше — это сбой сети. */
export const WRITE_CHECK_TIMEOUT_MS = 20000;

/**
 * Проверка записи в origin до запуска агента: чтение публичного репозитория проходит с любым ключом GitHub,
 * а отказ «Permission … denied to deploy key» без проверки виден только на сдаче — после часов работы агента.
 * `push --dry-run` открывает на сервере receive-pack теми же опциями ssh (GIT_SSH_COMMAND в env), что и сдача,
 * и ничего не отправляет; `--no-verify` — хук pre-push репозитория запускается и на dry-run. Проверяются
 * основная копия и все объявленные подмодули рекурсивно (каждый со своим ключом).
 * Неподготовленный подмодуль — блокирующая ошибка до старта агента, а не повод пропустить проверку.
 *
 * Возвращает { ok: true, targets: [{ name, url, ms }] } либо { ok: false, kind, name, url, message, failure }:
 * kind `denied` — записи нет или сломан ssh-конфиг; `network` — связи нет (повтор, как у любого сбоя сети до агента).
 */
export async function checkWriteAccess(repo, { env = process.env, timeoutMs = WRITE_CHECK_TIMEOUT_MS } = {}) {
  // Назначение — новая уникальная ветка: на существующую отставшая копия получает на dry-run «[rejected] (fetch first)»
  // ещё до вопроса о правах. Dry-run ничего не создаёт.
  const refspec = `HEAD:refs/heads/ocw-write-check-${randomBytes(6).toString('hex')}`;
  const targets = [{ name: 'origin', dir: repo }];
  let checking = 'origin';
  try {
    const collect = async (root, prefix = '') => {
      for (const rel of await submodules(root, env)) {
        checking = prefix + rel;
        const dir = path.join(root, rel);
        if (!(await initializedSubmodule(dir, env)))
          throw new Error(`Подмодуль ${checking} не подготовлен: выполните git submodule update --init --recursive`);
        targets.push({ name: checking, dir });
        await collect(dir, `${checking}/`);
      }
    };
    await collect(repo);
  } catch (error) {
    return {
      ok: false,
      kind: 'denied',
      name: checking,
      url: '',
      message: `Подготовка репозиториев не завершена: ${error.message}`,
    };
  }
  const checked = [];
  for (const { name, dir } of targets) {
    const { stdout } = await run('git', ['-C', dir, 'remote', 'get-url', 'origin'], { env, allowFailure: true });
    const url = remoteAddress(stdout);
    const started = Date.now();
    const push = await run('git', ['-C', dir, 'push', '--dry-run', '--no-verify', 'origin', refspec], {
      env,
      timeout: timeoutMs,
      allowFailure: true,
    });
    if (push.code === 0) {
      checked.push({ name, url, ms: Date.now() - started });
      continue;
    }
    const stderr = push.stderr.trim();
    const kind = writeFailureKind(push);
    const where = `репозиторий ${name}${url ? ` (${url})` : ''}`;
    return {
      ok: false,
      kind,
      name,
      url,
      message:
        kind === 'denied'
          ? `Нет записи в ${where}: ${refusalText(stderr)}. Проверьте agent/.ssh/config — у каждого репозитория свой блок Host с ключом.`
          : `Запись в ${where} не проверена — нет связи: ${push.timedOut ? `таймаут ${timeoutMs} мс` : refusalText(stderr)}.`,
      failure: networkFailure({
        operation: 'git push --dry-run',
        url,
        // Таймаут — сеть с кодом причины: так его узнаёт и ожидание сети в очереди.
        error: push.timedOut ? { code: 'ETIMEDOUT', message: `таймаут ${timeoutMs} мс` } : { message: stderr },
        durationMs: Date.now() - started,
      }),
    };
  }
  return { ok: true, targets: checked };
}

/** Адрес remote без учётных данных: в https-remote бывают логин и токен. */
function remoteAddress(url) {
  return String(url ?? '')
    .trim()
    .replace(/\/\/[^/@\s]+@/, '//');
}

/** Суть отказа git — строки до стандартного «fatal: Could not read from remote repository…», без конечной точки. */
function refusalText(stderr) {
  const text = String(stderr ?? '')
    .split(/\n\s*fatal:/)[0]
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  return text.slice(0, 300) || 'git не ответил';
}

/** Отказ прав или сломанный ssh-конфиг. Распознаётся раньше сети: обрыв соединения бывает и после отказа. */
const DENIED_TEXT = /Permission denied|denied to |Host key verification failed|authentication failed/i;
/** Обрыв на стороне сети или сервера — словами, которые isNetworkFailure не узнаёт. */
const NETWORK_TEXT = /hung up unexpectedly|unexpected disconnect|early EOF|closed by remote host|banner exchange/i;

/** Вид отказа dry-run push: `denied` — права или конфиг, `network` — связи нет. */
function writeFailureKind({ timedOut, stderr }) {
  if (timedOut) return 'network';
  if (DENIED_TEXT.test(stderr)) return 'denied';
  // Имя без точки не бывает публичным DNS-именем: это алиас без блока Host в ssh-конфиге, а не сбой сети.
  const unresolved = /Could not resolve hostname ([^\s:]+):/i.exec(stderr)?.[1];
  if (unresolved && !unresolved.includes('.')) return 'denied';
  return isNetworkFailure({ cause: { message: stderr } }) || NETWORK_TEXT.test(stderr) ? 'network' : 'denied';
}

/**
 * Незакоммиченные (неигнорируемые) файлы основной копии — в сторону, не в удаление. Агент после сдачи может
 * оставить файл прямо в основной копии (так в ней остался план, записанный после ship), а любой такой файл
 * останавливает всю очередь до ручного вмешательства. Файлы переносятся в dir с теми же относительными путями.
 * Изменённые отслеживаемые файлы не трогаются — это чужая работа, их проверка чистоты по-прежнему останавливает
 * очередь. Возвращает { moved, failed }: относительные пути перенесённых и [путь, код ошибки] не перенесённых —
 * оставшееся в основной копии покажет следующая проверка чистоты.
 */
export async function setAsideUntracked(repo, dir) {
  // Имена читаются целиком: символы имени не должны рваться на границе куска вывода.
  const listed = execFileSync('git', ['-C', repo, 'ls-files', '--others', '--exclude-standard', '-z'], {
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
  });
  const moved = [];
  const failed = [];
  for (const file of listed.toString('utf8').split('\0').filter(Boolean)) {
    const from = path.join(repo, file);
    try {
      // git выдаёт пути внутри репозитория; путь наружу в каталог попытки не переносим.
      if (path.isAbsolute(file) || file.split('/').includes('..'))
        throw Object.assign(new Error(file), { code: 'EINVAL' });
      const to = path.join(dir, file);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try {
        fs.renameSync(from, to);
      } catch (e) {
        // Другая файловая система: переносим содержимое (ссылку — как ссылку), затем убираем оригинал.
        if (e.code !== 'EXDEV') throw e;
        if (fs.lstatSync(from).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
        else fs.copyFileSync(from, to);
        fs.unlinkSync(from);
      }
      moved.push(file);
      // Опустевшие каталоги не остаются в основной копии следом за перенесённым файлом.
      for (let folder = path.dirname(from); folder.startsWith(repo + path.sep); folder = path.dirname(folder)) {
        try {
          fs.rmdirSync(folder);
        } catch {
          break;
        }
      }
    } catch (e) {
      failed.push([file, e.code ?? e.message]);
    }
  }
  return { moved, failed };
}

/** The separated TFC checkout must install its exact release itself, never inherit a parent checkout. */
export function installedScriptsPin(worktree) {
  const manifestPath = path.join(worktree, 'package.json');
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const spec = manifest.dependencies?.['@tfc/scripts'] ?? manifest.devDependencies?.['@tfc/scripts'];
  const match =
    /^https:\/\/github\.com\/Jason1258t\/tfc-scripts\/releases\/download\/v([0-9]+\.[0-9]+\.[0-9]+)\/tfc-scripts-\1\.tgz$/.exec(
      spec ?? '',
    );
  if (!match) {
    if (typeof spec === 'string' && spec.startsWith('https://github.com/Jason1258t/tfc-scripts/'))
      throw new Error('В текущем worktree нужен точный URL выпуска @tfc/scripts');
    return null;
  }
  const lock = JSON.parse(fs.readFileSync(path.join(worktree, 'package-lock.json'), 'utf8'));
  const pin = lock.packages?.['node_modules/@tfc/scripts'];
  const rootSpec =
    lock.packages?.['']?.dependencies?.['@tfc/scripts'] ?? lock.packages?.['']?.devDependencies?.['@tfc/scripts'];
  if (
    rootSpec !== spec ||
    pin?.resolved !== spec ||
    pin.version !== match[1] ||
    pin.link ||
    !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(pin.integrity ?? '')
  )
    throw new Error('В текущем worktree нужен точный lockfile выпуска @tfc/scripts');
  return pin;
}

function localDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || fs.realpathSync(dir) !== dir) throw new Error(`Внешняя ссылка запрещена: ${dir}`);
}

export function installedScriptsReadEngine(worktree) {
  const root = fs.realpathSync(worktree);
  const pin = installedScriptsPin(root);
  if (!pin) return null;
  const modules = path.join(root, 'node_modules');
  const pkg = path.join(modules, '@tfc', 'scripts');
  for (const dir of [modules, path.join(modules, '@tfc'), pkg]) localDirectory(dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
  if (manifest.name !== '@tfc/scripts' || manifest.version !== pin.version)
    throw new Error('Установленная версия @tfc/scripts не совпадает с lockfile текущего worktree');
  const engine = path.join(pkg, 'mcp/code-engine.mjs');
  if (!fs.statSync(engine).isFile() || fs.realpathSync(engine) !== engine)
    throw new Error('Нет локального MCP Code Mode engine');
  const quickjs = fs.realpathSync(createRequire(engine).resolve('quickjs-emscripten'));
  if (!quickjs.startsWith(modules + path.sep)) throw new Error('QuickJS разрешён вне текущего worktree');
  return engine;
}

/** Общая с MCP подготовка TFC worktree, в том числе при продолжении старой попытки.
 * Из отдельного выпуска зависимости устанавливаются непосредственно в worktree; старые gitlink остаются совместимы. */
export async function prepareWorkspaces(repo, worktree, { workspacesHelperPath, env = process.env } = {}) {
  const root = fs.realpathSync(worktree);
  const pin = installedScriptsPin(root);
  if (pin) {
    const modules = path.join(root, 'node_modules');
    for (const dir of [modules, path.join(modules, '@tfc'), path.join(modules, '@tfc', 'scripts')])
      if (fs.lstatSync(dir, { throwIfNoEntry: false })) localDirectory(dir);
    // Never invoke a legacy helper against the installed package, or npm against a shared directory.
    await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: root, env, timeout: 600000 });
    installedScriptsReadEngine(root);
    return `Закреплённый @tfc/scripts ${pin.version} установлен в worktree (npm ci)`;
  }
  const ownHelper = path.join(root, 'scripts', 'worktree-workspaces.mjs');
  const helper =
    workspacesHelperPath ??
    (fs.existsSync(ownHelper) ? ownHelper : path.join(repo, 'scripts', 'worktree-workspaces.mjs'));
  if (!fs.existsSync(helper)) return ''; // Другие проекты используют собственные правила зависимостей.
  const { linkWorkspaces } = await import(pathToFileURL(helper).href);
  return linkWorkspaces(worktree);
}

/**
 * Замок на общую основную копию: её готовят оба слота (NVIDIA и FreeLLMAPI), поэтому fetch, merge и
 * npm ci нельзя выполнять одновременно — второй слот ждёт первый. Замок — каталог в общем git-каталоге
 * копии: mkdir атомарен, а путь видят оба слота (в PrivateTmp у каждого unit свой /tmp, там не видно).
 * Под тем же замоком проходит подготовка выпуска (worker.mjs, releaseStage): её проверки тоже идут
 * по общей копии, а npm ci раннера выбивает node_modules под lint/prettier/tsc.
 */
export async function withMainCloneLock(
  repo,
  fn,
  { timeoutMs = 1200000, staleMs = 1800000, heartbeatMs = 60000, onWait, exactMain = false } = {},
) {
  const common = exactMain ? path.join(repo, '.git') : await commonGitDir(repo);
  if (exactMain && (fs.realpathSync(common) !== common || !fs.lstatSync(common).isDirectory()))
    throw new Error('Не подтверждён основной клон');
  const lock = path.join(common, 'ocw-main.lock');
  const deadline = Date.now() + timeoutMs;
  let waited = false;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Замок владельца, который не вышел: снимаем только по возрасту, свежий замок ждём.
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs;
      } catch {
        age = 0;
      }
      if (!exactMain && age > staleMs) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error('Основная копия занята другой подготовкой — повторите запуск позже');
      if (!waited) {
        waited = true;
        onWait?.();
      }
      await delay(1000);
    }
  }
  // Короткое обслуживание не отбирает чужой замок и не снимает заменённый каталог.
  if (exactMain) {
    const owner = path.join(lock, 'owner');
    const before = fs.lstatSync(lock, { bigint: true });
    const same = (file, expected) => {
      const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      return current && expected && current.dev === expected.dev && current.ino === expected.ino;
    };
    const ownDir = () => same(lock, before) && fs.realpathSync(lock) === lock;
    let fd,
      identity,
      stamp,
      written = false;
    const assertHeld = () => {
      if (!ownDir() || !same(owner, identity) || fs.readFileSync(owner, 'utf8') !== stamp)
        throw new Error('Замок основной копии изменён');
    };
    try {
      stamp = 'pid ' + process.pid + ' ' + randomBytes(16).toString('hex') + '\n';
      fd = fs.openSync(owner, 'wx', 0o600);
      identity = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, stamp);
      written = true;
      assertHeld();
      return await fn(assertHeld);
    } finally {
      try {
        if (written) assertHeld();
        // При ENOSPC запись может быть частичной. Не трогаем чужой файл даже с тем же именем.
        if (ownDir()) {
          if (same(owner, identity)) fs.unlinkSync(owner);
          if (ownDir() && !fs.readdirSync(lock).length) fs.rmdirSync(lock);
        }
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
  }
  try {
    fs.writeFileSync(path.join(lock, 'owner'), `pid ${process.pid}\n`, { mode: 0o600 });
    // Долгая работа под замком (npm ci, lint+prettier+tsc) не должна выглядеть брошенной:
    // время замка обновляется, иначе ожидающий снимет его как устаревший и пойдёт готовить копию сам.
    const heartbeat =
      heartbeatMs > 0
        ? setInterval(() => {
            try {
              const now = new Date();
              fs.utimesSync(lock, now, now);
            } catch {
              /* Замок могли снять как устаревший — работа продолжится, но без защиты. */
            }
          }, heartbeatMs)
        : null;
    heartbeat?.unref?.();
    try {
      return await fn();
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/** Общий git-каталог копии: у worktree это каталог основной копии — замок один на клон. */
async function commonGitDir(repo) {
  const { stdout } = await git(repo, 'rev-parse', '--git-common-dir');
  const dir = stdout.trim();
  return path.isAbsolute(dir) ? dir : path.join(repo, dir);
}
