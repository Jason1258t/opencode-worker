import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { git, run } from './process.mjs';
import { isNetworkFailure, networkFailure } from './net.mjs';

/** Не скачиваем историю tools заново для каждой задачи; клон остаётся независимым от основной копии. */
export async function prepareTools(repo, worktree = repo) {
  const args = ['-C', worktree, 'submodule', 'update', '--init'];
  const reference = path.join(repo, 'tools');
  // Второй worktree того же клона (другой слот) берёт объекты tools из основной копии: сети не нужно,
  // а после --dissociate клон не зависит от её object store.
  if (worktree !== repo && fs.existsSync(path.join(reference, '.git')))
    args.push('--reference', reference, '--dissociate');
  args.push('--', 'tools');
  await run('git', args, { timeout: 600000 });
}

/** Зависимости основной копии соответствуют lock-файлу после fetch/merge. */
export async function prepareMain(repo, env) {
  if (!fs.existsSync(path.join(repo, 'package-lock.json'))) return;
  await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: repo, env, timeout: 600000 });
  if ((await git(repo, 'status', '--porcelain')).stdout.trim())
    throw new Error('npm ci оставил изменения в основной копии — запуск остановлен');
}

/** Таймаут одного dry-run push: соединение и список ссылок длятся секунды, дольше — это сбой сети. */
export const WRITE_CHECK_TIMEOUT_MS = 20000;

/**
 * Проверка записи в origin до запуска агента: чтение публичного репозитория проходит с любым ключом GitHub,
 * а отказ «Permission … denied to deploy key» без проверки виден только на сдаче — после часов работы агента.
 * `push --dry-run` открывает на сервере receive-pack теми же опциями ssh (GIT_SSH_COMMAND в env), что и сдача,
 * и ничего не отправляет; `--no-verify` — хук pre-push репозитория запускается и на dry-run. Проверяются
 * основная копия и её `tools` (отдельный репозиторий со своим ключом; не подготовлен — не проверяется).
 *
 * Возвращает { ok: true, targets: [{ name, url, ms }] } либо { ok: false, kind, name, url, message, failure }:
 * kind `denied` — записи нет или сломан ssh-конфиг; `network` — связи нет (повтор, как у любого сбоя сети до агента).
 */
export async function checkWriteAccess(repo, { env = process.env, timeoutMs = WRITE_CHECK_TIMEOUT_MS } = {}) {
  const tools = path.join(repo, 'tools');
  // Назначение — новая уникальная ветка: на существующую отставшая копия получает на dry-run «[rejected] (fetch first)»
  // ещё до вопроса о правах. Dry-run ничего не создаёт.
  const refspec = `HEAD:refs/heads/ocw-write-check-${randomBytes(6).toString('hex')}`;
  const targets = [
    { name: 'origin', dir: repo },
    ...(fs.existsSync(path.join(tools, '.git')) ? [{ name: 'tools', dir: tools }] : []),
  ];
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

/** Общая с MCP подготовка TFC worktree, в том числе при продолжении старой попытки.
 * workspacesHelperPath — опциональный путь к вспомогательному скрипту из конфига.
 * Если файла нет — возвращает '' (как для чужих проектов). */
export async function prepareWorkspaces(repo, worktree, { workspacesHelperPath } = {}) {
  const helper = workspacesHelperPath ?? path.join(repo, 'scripts', 'worktree-workspaces.mjs');
  if (!fs.existsSync(helper)) return ''; // Другие проекты используют собственные правила зависимостей.
  const { linkWorkspaces } = await import(pathToFileURL(helper).href);
  // Ссылки @tfc/* создаются в своём node_modules worktree: у двух worktree одного клона они разные,
  // поэтому слоты не подменяют друг другу пакеты своей ветки.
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
  { timeoutMs = 1200000, staleMs = 1800000, heartbeatMs = 60000, onWait } = {},
) {
  const lock = path.join(await commonGitDir(repo), 'ocw-main.lock');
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
      if (age > staleMs) {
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
