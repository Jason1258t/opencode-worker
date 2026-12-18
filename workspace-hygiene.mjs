import { hasUnknownBaseChanges, recordedProjectWorktrees } from './registered-worktrees.mjs';
import { run } from './process.mjs';
import { withMainCloneLock } from './workspaces.mjs';

const actions = Object.freeze({
  'unresolved-base': 'review-exact-owner-provenance',
  'inspection-unavailable': 'wait-for-clone-or-check-access',
});
const cooldownMs = 60_000;
const observeGit = (repo, ...args) => run('git', ['-C', repo, ...args], { timeout: 2000 });

/** Local, deterministic and no network, writes to the user clone, or provider calls. */
export function createWorkspaceHygiene({
  clock = Date.now,
  inspect = hasUnknownBaseChanges,
  lock = withMainCloneLock,
} = {}) {
  const prior = new Map();
  return async ({ phase, task, project, rows }) => {
    if (!project?.repo) return null;
    const at = clock();
    let finding;
    try {
      const known = recordedProjectWorktrees(rows, task.project, project.repo);
      const dirty = await lock(project.repo, () => inspect(project.repo, known, observeGit), {
        timeoutMs: 1200,
        staleMs: Infinity, // An observation must not break another slot's lock.
      });
      finding = dirty ? 'unresolved-base' : 'clear';
    } catch {
      finding = 'inspection-unavailable';
    }
    const key = JSON.stringify([task.project, finding]);
    const previous = prior.get(key);
    const advise = finding !== 'clear' && (previous === undefined || at - previous >= cooldownMs);
    if (advise) prior.set(key, at);
    return {
      phase,
      finding,
      at,
      // Bounded/sanitized recommendation, never an executable command or permission grant.
      ...(advise && { advisor: { nextAction: actions[finding], requiresGrant: true } }),
    };
  };
}
