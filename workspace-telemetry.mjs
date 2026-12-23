import { readWorkspaceReceipt } from './workspace-receipts.mjs';
// Только проекция сохранённых контроллером отчётов; никакого повторного аудита.
const findings = new Set([
  'clear',
  'unresolved-base',
  'inspection-unavailable',
  'local-main-ahead',
  'local-main-diverged',
  'base-not-main',
  'upstream-reference-unknown',
]);
const actions = new Set([
  'review-exact-owner-provenance',
  'wait-for-clone-or-check-access',
  'preserve-local-commits-and-review-main',
  'preserve-local-commits-and-review-divergence',
  'verify-local-main-checkout-with-owner',
  'verify-origin-main-with-owner',
]);
const time = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
const id = (value) => (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value) ? value : null);
export function captureWorkspacePre(store, task, attempt, audit) {
  const current = store.get(task.id);
  const saved = current?.attempts?.find((row) => row?.number === attempt.number);
  if (
    !audit ||
    current?.status !== 'running' ||
    current.queueGeneration !== task.queueGeneration ||
    saved?.unit !== attempt.unit ||
    saved?.dir !== attempt.dir
  )
    return null;
  return store.update(task.id, {
    attempts: current.attempts.map((row) =>
      row.number === attempt.number
        ? { ...row, workspaceHygienePre: { ...audit, queueGeneration: task.queueGeneration } }
        : row,
    ),
  });
}
export function workspaceTelemetry({ tasks, result, job, jobId }) {
  const pre = [],
    post = [],
    consultation = [];
  const recency = (task) =>
    Math.max(
      time(task.createdAt) ?? 0,
      ...(task.attempts ?? [])
        .filter(Boolean)
        .map((a) => Math.max(time(a.startedAt) ?? 0, time(a.workspaceHygienePre?.at) ?? 0)),
    );
  for (const task of [...tasks].sort((a, b) => recency(b) - recency(a)).slice(0, 100)) {
    if (!id(task.project) || !id(task.id)) continue;
    for (const attempt of (task.attempts ?? []).slice(-5)) {
      if (!Number.isSafeInteger(attempt?.number) || attempt?.number < 1) continue;
      const savedResult = result(task.id, attempt.number)?.result;
      for (const [phase, report] of [
        ['pre', attempt.workspaceHygienePre],
        ['post', savedResult?.workspaceHygiene],
      ]) {
        if (report?.phase !== phase || !findings.has(report.finding) || !time(report.at)) continue;
        const row = {
          project: task.project,
          queueId: task.id,
          queueGeneration:
            phase === 'pre'
              ? Number.isSafeInteger(report.queueGeneration) && report.queueGeneration > 0
                ? report.queueGeneration
                : null
              : savedResult?.provenance?.queueId === task.id &&
                  savedResult.provenance.attemptNumber === attempt.number &&
                  Number.isSafeInteger(savedResult.provenance.queueGeneration) &&
                  savedResult.provenance.queueGeneration > 0
                ? savedResult.provenance.queueGeneration
                : null,
          attemptNumber: attempt.number,
          observedAt: report.at,
          finding: report.finding,
          source: 'controller-' + phase,
        };
        (phase === 'pre' ? pre : post).push(row);
        if (report.advisor?.requiresGrant === true && actions.has(report.advisor.nextAction))
          consultation.push({ ...row, nextAction: report.advisor.nextAction, requiresGrant: true });
      }
    }
  }
  const bounded = (rows) => rows.sort((a, b) => b.observedAt - a.observedAt).slice(0, 20);
  const audit = job?.lastResult?.audit;
  const counts = Object.fromEntries(
    ['active', 'protected', 'resumable', 'dirty', 'unmerged', 'cleanMerged', 'unavailable'].map((key) => [key, 0]),
  );
  let malformed = audit?.dryRun !== true || !Array.isArray(audit?.projects) || audit.projects.length > 10000,
    unavailableProjects = 0;
  for (const project of Array.isArray(audit?.projects) ? audit.projects.slice(0, 10000) : []) {
    if (!project || typeof project !== 'object' || !id(project.project)) {
      malformed = true;
      continue;
    }
    if (project?.error === 'unavailable') {
      unavailableProjects++;
      continue;
    }
    if (
      typeof project?.aliasOf === 'string' &&
      id(project.aliasOf) &&
      audit.projects.some((row) => row !== project && row?.project === project.aliasOf && row?.aliasOf === undefined)
    )
      continue;
    if (Object.hasOwn(project, 'aliasOf') || Object.hasOwn(project, 'error')) {
      malformed = true;
      continue;
    }
    const raw = project?.counts;
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(raw))
    ) {
      malformed = true;
      continue;
    }
    let fields = 0;
    for (const key in raw) {
      if (!Object.hasOwn(raw, key)) continue;
      if (++fields > 7 || !Object.hasOwn(counts, key)) {
        malformed = true;
        break;
      }
      const value = raw[key];
      if (!Number.isSafeInteger(value) || value < 0 || value > 1000000) malformed = true;
      else counts[key] = Math.min(1000000, counts[key] + value);
    }
  }
  const weekly =
    id(jobId) && job?.id === jobId
      ? {
          jobId,
          status: ['scheduled', 'running', 'done', 'failed', 'cancelled'].includes(job.status) ? job.status : 'unknown',
          intervalMs: time(job.everyMs),
          lastRunAt: time(job.lastResult?.finishedAt),
          lastRunStatus: !time(job.lastResult?.finishedAt)
            ? 'unknown'
            : typeof job.lastResult?.code !== 'number'
              ? 'unknown'
              : job.lastResult.code !== 0
                ? 'failed'
                : !audit
                  ? 'unknown'
                  : audit.complete === true && !malformed && !unavailableProjects && !counts.unavailable
                    ? 'succeeded'
                    : 'partial',
          nextRunAt: time(job.runAt),
          lastAudit:
            time(job?.lastResult?.finishedAt) && typeof audit?.complete === 'boolean' && Array.isArray(audit?.projects)
              ? {
                  observedAt: job.lastResult.finishedAt,
                  complete: audit.complete && !malformed && !unavailableProjects && !counts.unavailable,
                  counts,
                  unavailableProjects,
                  unknownCounts: malformed,
                  projectCount: Math.min(audit.projects.length, 10000),
                }
              : null,
        }
      : null;
  return {
    schemaVersion: 1,
    pre: bounded(pre),
    post: bounded(post),
    consultation: bounded(consultation),
    weekly,
    repair: readWorkspaceReceipt('repair', tasks),
    archive: readWorkspaceReceipt('archive', tasks),
  };
}
