import fs from 'node:fs';
import path from 'node:path';
import { git } from './process.mjs';

export function recordedProjectWorktrees(rows, project, repo) {
  const known = [];
  for (const task of rows) {
    if (task.project !== project || !/^[a-f0-9-]{36}$/.test(task.id)) continue;
    const short = task.id.replaceAll('-', '');
    if (short.length !== 32) continue;
    for (const attempt of task.attempts) {
      if (!Number.isSafeInteger(attempt.number) || attempt.number < 1 || attempt.recovery) continue;
      const child = `.claude/worktrees/ocw-${short}-${attempt.number}`;
      const branch = `refs/heads/feat/ocw-${task.devId}-${short.slice(0, 8)}-${attempt.number}`;
      if (attempt.worktree === path.join(repo, child) && 'refs/heads/' + attempt.branch === branch)
        known.push({ child, branch });
    }
  }
  return known;
}

/** Never clean or hide anything. Discount status only when EVERY entry is independently verified. */
export async function hasUnknownBaseChanges(repo, approved = [], gitCommand = git) {
  const { stdout } = await gitCommand(
    repo,
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  );
  const records = stdout.split('\0').filter(Boolean);
  if (!records.length) return false;
  const known = new Map(approved.map(({ child, branch }) => [child, branch]));
  if (
    records.some((record) => {
      if (!/^\?\? \.claude\/worktrees\/ocw-[0-9a-f]{32}-[1-9][0-9]*\/$/.test(record)) return true;
      return !known.has(record.slice(3, -1));
    })
  )
    return true;
  try {
    if (fs.realpathSync(repo) !== repo) return true;
    const { stdout: worktrees } = await gitCommand(repo, 'worktree', 'list', '--porcelain', '-z');
    const registrations = worktrees.split('\0\0').map((block) => block.split('\0'));
    return records.some((record) => {
      const child = record.slice(3, -1);
      const full = path.join(repo, child);
      return (
        fs.realpathSync(full) !== full ||
        !fs.lstatSync(full).isDirectory() ||
        !fs.lstatSync(path.join(full, '.git')).isFile() ||
        !registrations.some(
          (entry) =>
            entry[0] === 'worktree ' + full &&
            entry.includes('branch ' + known.get(child)) &&
            !entry.some((x) => x.startsWith('prunable')),
        )
      );
    });
  } catch {
    return true;
  }
}
