import { git } from './process.mjs';

/** Сохраняет только назначенную ветку; проверки и отправка остаются стадией выпуска. */
export async function checkpointWorktree(worktree, branch, taskId) {
  const actual = (await git(worktree, 'branch', '--show-current')).stdout.trim();
  if (!branch || actual !== branch || actual === 'main')
    throw new Error('Автосохранение: рабочая ветка не совпадает с назначенной; запись запрещена.');
  const dirty = (await git(worktree, 'status', '--porcelain', '--untracked-files=all')).stdout.trim();
  if (!dirty) return null;
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-m', `Воркер: сохранить результат задачи ${taskId}`);
  if ((await git(worktree, 'status', '--porcelain', '--untracked-files=all')).stdout.trim())
    throw new Error('Автосохранение: после коммита остались изменения; выпуск запрещён.');
  return (await git(worktree, 'rev-parse', 'HEAD')).stdout.trim();
}
