/**
 * Артефакты попытки: список проверяемых файлов, экспорт, восстановление отменённого worktree
 * и сводка изменений. Всё работает через публичные инструменты worker: пользователю не нужен
 * ручной доступ к закрытым каталогам, архив отмены восстанавливается тем же кодом, что и отменялся.
 */
import fs from 'node:fs';
import path from 'node:path';
import { git, run } from './process.mjs';

/** Файлы попытки с размером и временем — проверяемые артефакты для отчёта. */
export function artifactList(dir) {
  const names = [
    'output.log',
    'journal.jsonl',
    'tools.jsonl',
    'system.log',
    'progress.json',
    'usage.json',
    'result.json',
    'input.json',
    'prompt.txt',
    'base.txt',
    'ordinary-review.json',
    'ordinary-docs-review.md',
    'cancelled-worktree.tar.gz',
    'commits.bundle',
  ];
  const out = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      out.push({ name, bytes: stat.size, at: Math.round(stat.mtimeMs) });
    } catch {
      /* Файла нет — его и не показываем. */
    }
  }
  return out;
}

/** Экспорт артефактов попытки в tar.gz: без доступа к закрытому каталогу пользователь получает файл. */
export async function exportAttempt(dir, out, { includeArchive = false } = {}) {
  if (!fs.existsSync(dir)) throw new Error('Каталог попытки не найден');
  const target = path.resolve(out);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const args = [
    '-czf',
    target,
    '--exclude=./ordinary-home-*',
    '--exclude=./ordinary-review-*',
    '--exclude=./ordinary-prompt.txt',
    '--exclude=./owned-main-*', // Recovery backups are local operator material, not task artifacts.
  ];
  if (!includeArchive) args.push('--exclude=./cancelled-worktree.tar.gz', '--exclude=./commits.bundle');
  args.push('-C', dir, '.');
  await run('tar', args, { timeout: 300000 });
  const stat = fs.statSync(target);
  return { file: target, bytes: stat.size, includedArchive: includeArchive };
}

/**
 * Восстановление worktree отменённой попытки из её архива: ветка и каталог возвращаются в исходное
 * состояние, чтобы продолжение сессии было возможно без ручного доступа к закрытым каталогам.
 */
export async function restoreCancelledAttempt(project, attempt) {
  const cleanup = attempt?.cleanup ?? {};
  const archive = cleanup.archive;
  if (!archive || !fs.existsSync(archive))
    throw new Error('Архив отменённой попытки не найден: продолжение без него невозможно');
  const repo = project.repo;
  const target = attempt.worktree;
  if (!target) throw new Error('У попытки нет пути worktree');
  if (fs.existsSync(target)) {
    const listed = (await git(repo, 'worktree', 'list', '--porcelain')).stdout.split('\n');
    const registered = listed.some(
      (line) =>
        line.startsWith('worktree ') &&
        fs.existsSync(line.slice(9)) &&
        fs.realpathSync(line.slice(9)) === fs.realpathSync(target),
    );
    if (!registered) throw new Error('Каталог уже существует и не является worktree этой попытки');
  } else {
    const branch = attempt.branch;
    const head = cleanup.head ?? cleanup.ref;
    try {
      await git(repo, 'worktree', 'add', '--force', target, branch);
    } catch {
      // Ветки могло не остаться — берём сохранённый ref архива
      if (!head) throw new Error('Не удалось вернуть ветку попытки и нет архивного ref');
      await git(repo, 'worktree', 'add', '--force', '-b', branch, target, head);
    }
  }
  // Архив снят до снятия worktree: в нём все файлы, включая незакоммиченные и игнорируемые
  await run('tar', ['-xzf', archive, '-C', target], { timeout: 300000 });
  const status = (await git(target, 'status', '--porcelain')).stdout.trim();
  const head = (await git(target, 'rev-parse', 'HEAD')).stdout.trim();
  return { restored: true, worktree: target, branch: attempt.branch, head, dirty: status.split('\n').filter(Boolean) };
}

/** Сводка изменений в каталоге: ветка, коммит, изменённые файлы и статистика diff. */
export async function diffSummary(repo) {
  if (!repo || !fs.existsSync(repo)) return null;
  const branch = (await git(repo, 'branch', '--show-current')).stdout.trim();
  const head = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
  const status = (await git(repo, 'status', '--porcelain')).stdout.trim();
  const stat = (await git(repo, 'diff', '--stat')).stdout.trim();
  return {
    repo,
    branch,
    head,
    changed: status ? status.split('\n').filter(Boolean) : [],
    diffStat: stat ? stat.split('\n').slice(0, 40) : [],
  };
}

/** Worktree всех проектов агента: работа могла вестись не только в основном репозитории. */
export async function relatedWorktrees(projects) {
  const out = [];
  for (const [name, project] of Object.entries(projects ?? {})) {
    const repo = project?.repo;
    if (!repo || !fs.existsSync(repo)) continue;
    let listed = '';
    try {
      listed = (await git(repo, 'worktree', 'list', '--porcelain')).stdout;
    } catch {
      continue;
    }
    let current = null;
    for (const line of listed.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (current) out.push(current);
        current = { project: name, repo, path: line.slice(9), branch: null, head: null };
      } else if (line.startsWith('branch ') && current) current.branch = line.slice(7).replace('refs/heads/', '');
      else if (line.startsWith('HEAD ') && current) current.head = line.slice(5);
    }
    if (current) out.push(current);
  }
  return out;
}
