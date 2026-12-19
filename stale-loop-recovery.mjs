import { collectFailures, detectLoop } from './loop.mjs';

export function staleLoopProgress({ task, recovery, loadResult, loadJournal, threshold = 2 }) {
  const loop = task.loop;
  if (
    !loop?.detected ||
    !Array.isArray(loop.attempts) ||
    !loop.attempts.length ||
    !loop.attempts.every(Number.isSafeInteger) ||
    !recovery?.sessionId ||
    !recovery.worktree
  )
    return null;
  const lastLoopAttempt = Math.max(...loop.attempts);
  const later = task.attempts.filter((a) => a.number > lastLoopAttempt);
  const journals = later.map((a) => ({ number: a.number, journal: loadJournal(a) }));
  if (
    detectLoop(journals, { threshold }).detected ||
    collectFailures(journals).some((entry) => entry.signature === loop.signature)
  )
    return null;
  for (const attempt of later) {
    if (attempt.worktree !== recovery.worktree || attempt.branch !== recovery.branch) continue;
    const saved = loadResult(attempt)?.result;
    if (
      saved?.ok !== true ||
      saved.provenance?.queueId !== task.id ||
      saved.provenance.attemptNumber !== attempt.number ||
      saved.provenance.rootSessionId !== recovery.sessionId ||
      !Array.isArray(saved.commits) ||
      saved.commits.length === 0 ||
      saved.commits.length > 32 ||
      !saved.commits.every((sha) => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))
    )
      continue;
    return { attemptNumber: attempt.number, commits: [...new Set(saved.commits)] };
  }
  return null;
}
