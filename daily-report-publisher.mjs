import { DatabaseSync } from 'node:sqlite';
import { buildDailyReport, REPORT_VIEW } from './daily-report.mjs';

const DAY = 86_400_000;
const LEASE = 45_000;
const TIMEOUT = 15_000;
const MAX_ATTEMPTS = 6;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_PENDING_ROWS = 8;
const RETENTION = 30 * DAY;
const DEADLINE = 7 * DAY;

const schema = `
CREATE TABLE IF NOT EXISTS daily_outbox_hold (id INTEGER PRIMARY KEY CHECK(id=1), reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS daily_outbox (
  report_key TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL, due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0, receipt TEXT, reason TEXT
);
CREATE INDEX IF NOT EXISTS daily_outbox_due ON daily_outbox(state, due_at, lease_until);
`;

export function previousCivilDate(now, timeZone) {
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now));
  return new Date(Date.parse(local + 'T00:00:00Z') - DAY).toISOString().slice(0, 10);
}

function classify(response) {
  const status = response?.status;
  if (status === 201 || status === 200) {
    const receipt = response?.body?.report?.id;
    const existed = response?.body?.existed;
    if (typeof receipt === 'string' && /^[A-Za-z0-9]{20}$/.test(receipt) && existed === (status === 200))
      return { state: 'delivered', reason: existed ? 'already-present' : 'created', receipt };
    return { state: 'pending', reason: 'invalid-receipt' };
  }
  if (status === 409) return { state: 'terminal', reason: 'conflict' };
  if (status === 401 || status === 403) return { state: 'terminal', reason: 'auth-denied' };
  if (status === 408 || status === 429 || (Number.isInteger(status) && status >= 500 && status <= 599))
    return { state: 'pending', reason: 'temporary-http' };
  return { state: 'terminal', reason: 'unaccepted-http' };
}

function backoff(attempt, suppliedMs) {
  const local = Math.min(60 * 60_000, 30_000 * 2 ** (attempt - 1));
  const remote = Number.isFinite(suppliedMs) && suppliedMs >= 0 ? Math.min(DAY, Math.trunc(suppliedMs)) : 0;
  return Math.max(local, remote);
}

/**
 * Inert unless explicitly instantiated by an isolated controller with an authorized injected transport.
 * There is intentionally no host config, credential loader, fetch implementation or service timer here.
 */
export class DailyReportPublisher {
  constructor({ enabled = false, dbPath, timeZone = 'UTC', readMetadata, send, now = Date.now } = {}) {
    this.enabled = enabled === true;
    if (!this.enabled) return;
    if (typeof dbPath !== 'string' || typeof readMetadata !== 'function' || typeof send !== 'function')
      throw new TypeError('Для публикации нужен отдельный изолированный адаптер и источник метаданных');
    this.timeZone = timeZone;
    this.readMetadata = readMetadata;
    this.send = send;
    this.now = now;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;');
    this.db.exec(schema);
  }

  close() {
    this.db?.close();
  }

  seal(now) {
    const date = previousCivilDate(now, this.timeZone);
    const key = `${REPORT_VIEW}:v1|${this.timeZone}|${date}`;
    if (this.db.prepare('SELECT 1 FROM daily_outbox WHERE report_key=?').get(key)) return;
    const n = this.db.prepare("SELECT count(*) AS n FROM daily_outbox WHERE state='pending'").get().n;
    if (n >= MAX_PENDING_ROWS) return;
    const metadata = this.readMetadata({ date, timeZone: this.timeZone });
    const payload = buildDailyReport({ ...metadata, date, timeZone: this.timeZone, generatedAt: now });
    const body = JSON.stringify({ schemaVersion: 1, key, payload });
    if (payload.reportKey !== key || Buffer.byteLength(body) > MAX_BODY_BYTES)
      throw new Error('Сводка не соответствует ключу или лимиту размера');
    // Autocommitted creation is the only write of body; conflicts keep the winner's bytes.
    this.db
      .prepare(
        `INSERT OR IGNORE INTO daily_outbox(report_key, body, created_at, due_at)
       SELECT ?,?,?,? WHERE (SELECT count(*) FROM daily_outbox WHERE state='pending') < ?`,
      )
      .run(key, body, now, now, MAX_PENDING_ROWS);
  }

  async tick() {
    if (!this.enabled) return { state: 'disabled' };
    const now = this.now();
    this.db
      .prepare(
        "UPDATE daily_outbox SET state='terminal',reason='expired' WHERE state='pending' AND created_at<=? AND lease_until<=?",
      )
      .run(now - DEADLINE, now);
    this.db.prepare("DELETE FROM daily_outbox WHERE state!='pending' AND created_at<=?").run(now - RETENTION);
    if (this.db.prepare('SELECT 1 FROM daily_outbox_hold WHERE id=1').get()) return { state: 'auth-hold' };
    let sealed = true;
    try {
      this.seal(now);
    } catch {
      sealed = false;
    }

    // One SQLite write acquires a bounded lease, including the attempt number used
    // to fence late results. A crash before any reply leaves the sealed row intact.
    const job = this.db
      .prepare(
        `
      UPDATE daily_outbox SET attempts=attempts+1, lease_until=?
      WHERE report_key=(
        SELECT report_key FROM daily_outbox
        WHERE state='pending' AND due_at<=? AND lease_until<=? AND attempts<?
          AND NOT EXISTS (SELECT 1 FROM daily_outbox_hold WHERE id=1)
          AND NOT EXISTS (SELECT 1 FROM daily_outbox AS other WHERE other.state='pending' AND other.lease_until>?)
        ORDER BY created_at, report_key LIMIT 1
      )
      RETURNING *
    `,
      )
      .get(now + LEASE, now, now, MAX_ATTEMPTS, now);
    if (!job) {
      this.db
        .prepare(
          "UPDATE daily_outbox SET state='terminal',reason='retry-limit' WHERE state='pending' AND attempts>=? AND lease_until<=?",
        )
        .run(MAX_ATTEMPTS, now);
      return { state: sealed ? 'idle' : 'build-blocked' };
    }

    let response;
    let result;
    try {
      const signal = AbortSignal.timeout(TIMEOUT);
      const expired = new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      response = await Promise.race([
        expired,
        this.send({
          method: 'POST',
          path: '/dev/daily-reports',
          redirect: 'error',
          body: job.body,
          signal,
        }),
      ]);
      result = classify(response);
    } catch {
      result = { state: 'pending', reason: 'network' };
    }
    const current = this.now();
    if (result.state === 'pending' && (job.attempts >= MAX_ATTEMPTS || current - job.created_at >= DEADLINE))
      result = { state: 'terminal', reason: 'retry-limit' };
    const due = current + backoff(job.attempts, response?.retryAfterMs);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { changes } = this.db
        .prepare(
          `
        UPDATE daily_outbox SET state=?, due_at=?, lease_until=0, receipt=?, reason=?
        WHERE report_key=? AND attempts=? AND state='pending'
      `,
        )
        .run(result.state, due, result.receipt ?? null, result.reason, job.report_key, job.attempts);
      if (changes && result.reason === 'auth-denied')
        this.db.prepare('INSERT OR IGNORE INTO daily_outbox_hold (id,reason) VALUES (1,?)').run(result.reason);
      this.db.exec('COMMIT');
      return changes ? result : { state: 'superseded' };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
