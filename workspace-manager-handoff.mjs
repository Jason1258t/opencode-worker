import { createHash } from 'node:crypto';

const accepted = new Set(['unresolved-base', 'local-main-ahead', 'local-main-diverged']);
const CAP = 64;
const ttlMs = 24 * 60 * 60_000;
const readyMaxAgeMs = 5 * 60_000;

export function createWorkspaceManagerHandoff(db, { enabled = false, clock = Date.now } = {}) {
  if (enabled === true)
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_manager_review (
    ref TEXT PRIMARY KEY, finding TEXT NOT NULL, queued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );`);
  return ({ task, audit, readiness } = {}) => {
    if (!accepted.has(audit?.finding)) return null;
    const manual = (reason) => ({ status: 'manual-review', reason });
    if (enabled !== true) return manual('opt-in-disabled');
    const now = clock();
    if (
      readiness?.provider !== 'nvidia' ||
      readiness.ok !== true ||
      !Number.isSafeInteger(readiness.checkedAt) ||
      readiness.checkedAt > now ||
      now - readiness.checkedAt >= readyMaxAgeMs
    )
      return manual('verified-nvidia-not-ready');
    if (
      typeof task?.id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(task.id) ||
      !Number.isSafeInteger(task.queueGeneration) ||
      task.queueGeneration < 1
    )
      return manual('task-identity-unverified');
    const ref = createHash('sha256')
      .update(JSON.stringify(['workspace-manager-v1', task.id, task.queueGeneration, audit.finding]))
      .digest('hex')
      .slice(0, 32);
    db.prepare(`DELETE FROM workspace_manager_review WHERE expires_at <= ?`).run(now);
    const row = db.prepare(`SELECT ref FROM workspace_manager_review WHERE ref=?`).get(ref);
    if (row) return { status: 'queued-review', ref };
    const made = db
      .prepare(
        `INSERT INTO workspace_manager_review(ref,finding,queued_at,expires_at)
      SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM workspace_manager_review)<?
      ON CONFLICT(ref) DO NOTHING`,
      )
      .run(ref, audit.finding, now, now + ttlMs, CAP);
    if (made.changes !== 1) return manual('review-queue-unavailable');
    return { status: 'queued-review', ref };
  };
}
