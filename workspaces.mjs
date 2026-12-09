import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { git, run } from './process.mjs';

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
