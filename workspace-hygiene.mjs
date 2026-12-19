import { adviseWorkspaceRemediation } from './workspace-remediation-policy.mjs';
import { hasUnknownBaseChanges, recordedProjectWorktrees } from './registered-worktrees.mjs';
import { run } from './process.mjs';
import { withMainCloneLock } from './workspaces.mjs';

const actions = Object.freeze({
  'unresolved-base': 'review-exact-owner-provenance',
  'inspection-unavailable': 'wait-for-clone-or-check-access',
  'local-main-ahead': 'preserve-local-commits-and-review-main',
  'local-main-diverged': 'preserve-local-commits-and-review-divergence',
  'base-not-main': 'verify-local-main-checkout-with-owner',
  'upstream-reference-unknown': 'verify-origin-main-with-owner',
});
const cooldownMs = 60_000;
const observeGit = (repo, ...args) => run('git', ['-C', repo, ...args], { timeout: 2000 });

/** Observe cached tracking history only; never fetch, change refs, or print ref identities. */
export async function inspectMainHistory(repo, gitCommand = observeGit) {
  try {
    const branch = await gitCommand(repo, 'symbolic-ref', '-q', '--short', 'HEAD');
    if (branch.stdout.trim() !== 'main') return { finding: 'base-not-main' };
    const { stdout } = await gitCommand(repo, 'rev-list', '--left-right', '--count', 'HEAD...refs/remotes/origin/main');
    const match = /^(\d+)\s+(\d+)$/.exec(stdout.trim());
    if (!match) return { finding: 'upstream-reference-unknown' };
    const [ahead, behind] = match.slice(1).map(Number);
    if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) return { finding: 'upstream-reference-unknown' };
    return {
      finding: ahead ? (behind ? 'local-main-diverged' : 'local-main-ahead') : 'clear',
      history: { ahead, behind, source: 'cached-origin-main' },
    };
  } catch {
    return { finding: 'upstream-reference-unknown' };
  }
}

async function inspectChromiumSocket() {
  if (process.platform !== 'linux') return 'unknown';
  try {
    const { stdout } = await run('systemctl', ['show', '--property=LoadState,ActiveState', 'ocw-screenshot.socket'], {
      timeout: 1500,
    });
    const lines = stdout.split('\n');
    if (lines.includes('LoadState=not-found')) return 'socket-missing';
    if (lines.includes('LoadState=loaded') && lines.includes('ActiveState=active')) return 'socket-active';
    if (lines.includes('LoadState=loaded') && lines.includes('ActiveState=inactive')) return 'socket-inactive';
  } catch {
    /* No socket start or inference fallback. */
  }
  return 'unknown';
}

/** Local, deterministic and no network, writes to the user clone, or provider calls. */
export function createWorkspaceHygiene({
  clock = Date.now,
  inspect = hasUnknownBaseChanges,
  inspectHistory = inspectMainHistory,
  lock = withMainCloneLock,
  inspectPrerequisite = inspectChromiumSocket,
} = {}) {
  const prior = new Map();
  let chromiumCache;
  return async ({ phase, task, project, rows }) => {
    if (!project?.repo) return null;
    const at = clock();
    let finding;
    let history;
    try {
      const known = recordedProjectWorktrees(rows, task.project, project.repo);
      ({ finding, history } = await lock(
        project.repo,
        async () =>
          (await inspect(project.repo, known, observeGit))
            ? { finding: 'unresolved-base' }
            : await inspectHistory(project.repo),
        { timeoutMs: 1200, staleMs: Infinity }, // Don't break another slot's lock.
      ));
    } catch {
      finding = 'inspection-unavailable';
    }
    const key = JSON.stringify([task.project, finding]);
    const previous = prior.get(key);
    const advise = finding !== 'clear' && (previous === undefined || at - previous >= cooldownMs);
    if (advise) prior.set(key, at);
    // MVP: one explicitly owner-requested browser task, no task text, arbitrary units or model inputs.
    let remediation;
    if (phase === 'pre' && task.project === 'tfc-scripts' && task.devId === 902) {
      if (!chromiumCache || at - chromiumCache.at >= cooldownMs) {
        const observed = await inspectPrerequisite();
        chromiumCache = {
          at,
          advice: adviseWorkspaceRemediation({ prerequisite: 'chromium-screenshot', finding: observed }),
        };
      }
      remediation = chromiumCache.advice;
    }
    return {
      phase,
      finding,
      at,
      ...(history && { history }),
      ...(remediation && { remediation }),
      // Bounded/sanitized recommendation, never an executable command or permission grant.
      ...(advise && { advisor: { nextAction: actions[finding], requiresGrant: true } }),
    };
  };
}
