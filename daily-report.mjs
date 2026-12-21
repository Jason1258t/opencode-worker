/** @module daily-report
 * Детерминированный сборщик ежедневного отчёта рабочего дня воркера (v1).
 * Чистый builder: данные приходят параметрами, нет fs/env/БД, нет внешних зависимостей.
 */

/** Версия схемы отчёта. */
export const DAILY_REPORT_SCHEMA_VERSION = '1';

/** Канонический вид отчёта. */
export const REPORT_VIEW = 'daily-worker-report';

/** Лимит записей по умолчанию. */
export const DEFAULT_ENTRY_LIMIT = 100;

/** Безопасный код причины по умолчанию для нераспознанного исхода. */
const DEFAULT_REASON_UNKNOWN = 'unknown';

/** Безопасный код причины по умолчанию для некорректного raw-текста причины. */
const DEFAULT_REASON_FAILED = 'failed';

/** Коды завершения, считающиеся «с оговоркой». */
const CAVEAT_KINDS = new Set(['caveat', 'warning', 'handoff', 'blocked']);

// These are controller outcomes, not arbitrary strings obtained from a model/provider.
const SAFE_REASONS = new Set([
  'completed',
  'failed',
  'cancelled',
  'timeout',
  'idle',
  'memory',
  'memory-idle',
  'start-failure',
  'unknown',
]);
const DAY_MS = 86400000;

/** IANA TZ по умолчанию. */
const DEFAULT_TIME_ZONE = 'UTC';

/** Безопасный код причины: оставляем короткий код как есть, иначе — стандартный код без raw-текста. */
function safeReason(reason, fallback) {
  if (SAFE_REASONS.has(reason)) return reason;
  return fallback;
}

/** Является ли devId каноническим (целое положительное число). */
function isCanonicalDevId(devId) {
  return Number.isSafeInteger(devId) && devId > 0;
}

/** completionCaveat — собственная логика (без импорта worker.mjs, который читает конфиг/окружение). */
function completionCaveat(result) {
  if (result && typeof result === 'object' && result.warning) {
    return { warning: String(result.warning).slice(0, 500), completionKind: result.completionKind ?? 'warning' };
  }
  if (result && typeof result === 'object' && ['handoff', 'blocked', 'warning'].includes(result.completionKind)) {
    return { completionKind: result.completionKind, warning: 'Завершено с оговоркой; подробности в отчёте.' };
  }
  return {};
}

export function localDayBounds(date, formatter) {
  const civilDate = (ms) => formatter.format(new Date(ms));
  const utc = Date.parse(date + 'T00:00:00.000Z');
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== date)
    throw new TypeError('Неверная календарная дата отчёта');
  const next = new Date(utc + DAY_MS).toISOString().slice(0, 10);
  // Find each calendar boundary independently: using start + 24h loses the
  // next date on 25-hour days and invents an hour on 23-hour days.
  const boundary = (target, approximate) => {
    let lo = approximate - 2 * DAY_MS;
    let hi = approximate + 2 * DAY_MS;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (civilDate(mid) < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const start = boundary(date, utc);
  const end = boundary(next, utc + DAY_MS);
  if (civilDate(start) !== date || end <= start) throw new RangeError('Дата отсутствует в часовом поясе отчёта');
  return { start, end };
}

/** Классификация исхода попытки (независимо от приёмки). */
function classifyOutcome(attempt, result) {
  const outcome = attempt.outcome;
  const completionKind = attempt.completionKind;

  if (outcome === 'completed') {
    const caveat = completionCaveat(result);
    const hasCaveatKind = completionKind && CAVEAT_KINDS.has(completionKind);
    const hasResultWarning = result && typeof result === 'object' && Boolean(result.warning);
    const hasCaveat = caveat && (caveat.warning || caveat.completionKind);
    if (hasCaveatKind || hasResultWarning || hasCaveat) return 'caveat';
    return 'completed';
  }
  if (outcome === 'failed') return 'failed';
  if (outcome === 'cancelled') return 'cancelled';
  return 'unknown';
}

/** Классификация приёмки (независимо от выполнения). */
function classifyAcceptance(outcome, result, release) {
  const accepted = result && typeof result === 'object' ? result.accepted : undefined;
  const releaseReady = release && typeof release === 'object' ? release.ready : undefined;

  if (accepted === true || releaseReady === true) return 'confirmed';

  const hasDeliveryRecord = Boolean(
    release && typeof release === 'object' && (release.delivery !== undefined || release.ready !== undefined),
  );
  const acceptedBoolean = typeof accepted === 'boolean';

  if (outcome === 'completed' || outcome === 'caveat') {
    if (hasDeliveryRecord && !releaseReady) return 'manual-pending';
    if (acceptedBoolean && !accepted) return 'manual-pending';
  }

  return 'not-recorded';
}

/**
 * Ежедневный отчёт рабочего дня воркера (v1).
 *
 * @typedef {object} Attempt
 * @property {number} number
 * @property {string|null} startedAt
 * @property {string|null} finishedAt
 * @property {'completed'|'failed'|'cancelled'|null|undefined} outcome
 * @property {string|null} reason
 * @property {object|null} result
 * @property {object|null} release
 * @property {'caveat'|'warning'|'handoff'|'blocked'|null|undefined} completionKind
 * @property {string|null} warning
 * @property {string|null} error
 *
 * @typedef {object} Task
 * @property {string} id
 * @property {number} devId
 * @property {string} project
 * @property {string} status
 * @property {number} createdAt
 * @property {Array<Attempt>} attempts
 *
 * @typedef {object} AttemptResult
 * @property {'completed'|'failed'|'cancelled'} outcome
 * @property {string|null} reason
 * @property {object|null} result
 * @property {number|null} finalizedAt
 *
 * @typedef {object} AttemptRelease
 * @property {Array<object>|null} checks
 * @property {string|null} delivery
 * @property {boolean|null} ready
 *
 * @typedef {'completed'|'caveat'|'failed'|'cancelled'|'unknown'} DailyOutcome
 * @typedef {'confirmed'|'manual-pending'|'not-recorded'} DailyAcceptance
 * @typedef {'ok'|'unknown'} DailySourceStatus
 * @typedef {'workerStore'|'attemptResults'|'tracker'} DailySource
 *
 * @typedef {object} DailyWorkerReportV1
 * @property {'1'} schemaVersion
 * @property {string} reportKey
 * @property {string} date
 * @property {string} timeZone
 * @property {number} periodStart
 * @property {number} periodEnd
 * @property {number} generatedAt
 * @property {{generatedAt:number,sources:Record<DailySource,DailySourceStatus>,coverage:{tasksRead:number,attemptsRead:number,sourceUnavailable:DailySource[]},workerVersion:string|null,revision:string|null}} provenance
 * @property {{uniqueTasks:number,attempts:number,outcomes:Record<DailyOutcome,number>,acceptance:{confirmed:number,manualPending:number,notRecorded:number}}} totals
 * @property {{devId:number,attemptId:string,commit:null,outcome:DailyOutcome,reason:string,acceptance:DailyAcceptance,finishedAt:number}[]} entries
 * @property {boolean} truncated
 */

/**
 * Собрать ежедневный отчёт рабочего дня воркера.
 * Детерминирован при одинаковых входных данных и generatedAt.
 *
 * @param {object} params
 * @param {string} [params.date] — YYYY-MM-DD в timeZone (по умолчанию «сегодня» в timeZone).
 * @param {string} [params.timeZone='UTC'] — IANA строка часового пояса.
 * @param {number} [params.generatedAt=Date.now()] — unix ms генерации.
 * @param {Array<Task>} params.tasks — задачи из store.list().
 * @param {(taskId: string, number: number) => AttemptResult|null} [params.attemptResult]
 * @param {(taskId: string, number: number) => AttemptRelease|null} [params.attemptRelease]
 * @param {number} [params.entryLimit=DEFAULT_ENTRY_LIMIT]
 * @param {string|null} [params.workerVersion]
 * @param {string|null} [params.revision]
 * @param {object|null} [params.sources]
 * @returns {DailyWorkerReportV1}
 */
export function buildDailyReport({
  date,
  timeZone = DEFAULT_TIME_ZONE,
  generatedAt = Date.now(),
  tasks = [],
  attemptResult,
  attemptRelease,
  entryLimit = DEFAULT_ENTRY_LIMIT,
  workerVersion = null,
  revision = null,
  sources = null,
} = {}) {
  if (!Number.isSafeInteger(generatedAt) || generatedAt < 0 || !Number.isFinite(new Date(generatedAt).getTime()))
    throw new TypeError('generatedAt должен быть целым временем Unix в миллисекундах');
  const tz = String(timeZone);
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(tz)) throw new TypeError('Требуется имя часового пояса IANA');
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const reportDateValue = date ?? formatter.format(new Date(generatedAt));
  if (typeof reportDateValue !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(reportDateValue))
    throw new TypeError('Неверная календарная дата отчёта');
  const { start, end } = localDayBounds(reportDateValue, formatter);

  const tasksAvailable = Array.isArray(tasks);
  const attemptResultAvailable = typeof attemptResult === 'function';
  const attemptReleaseAvailable = typeof attemptRelease === 'function';
  const provenanceSources = {
    workerStore: tasksAvailable ? 'ok' : 'unknown',
    attemptResults: attemptResultAvailable ? 'ok' : 'unknown',
    tracker: sources?.tracker === 'ok' ? 'ok' : 'unknown',
  };

  let tasksRead = 0;
  let attemptsRead = 0;

  /** task-local outcomes collected in period. */
  const periodAttempts = []; // { devId, taskId, number, finishedAt, outcome, reason, acceptance, release, result }

  const devIds = new Set();

  if (tasksAvailable) {
    for (const task of tasks) {
      tasksRead += 1;
      if (!task || typeof task !== 'object') continue;
      const taskDevId = task.devId;
      const taskAttempts = Array.isArray(task.attempts) ? task.attempts : [];
      const devIdCanonical = isCanonicalDevId(taskDevId);

      for (const attempt of taskAttempts) {
        attemptsRead += 1;
        if (!attempt || typeof attempt !== 'object') continue;
        const number = attempt.number;
        const finishedAt = attempt.finishedAt;
        if (!Number.isSafeInteger(finishedAt) || finishedAt < start || finishedAt >= end) continue;

        let result = attempt.result ?? null;
        let release = attempt.release ?? null;
        let resultOutcome = attempt.outcome;
        let resultReason = attempt.reason;
        const usableAttemptId = Number.isSafeInteger(number) && number > 0 && number <= 99999999;
        if (usableAttemptId && attemptResultAvailable) {
          try {
            const ar = attemptResult(String(task.id), number);
            if (ar) {
              result = ar.result ?? null;
              if (ar.outcome != null) resultOutcome = ar.outcome;
              if (ar.reason != null) resultReason = ar.reason;
            }
          } catch {
            provenanceSources.attemptResults = 'unknown';
          }
        }
        if (usableAttemptId && attemptReleaseAvailable) {
          try {
            release = attemptRelease(String(task.id), number);
          } catch {
            // Expected to be a local receipt; never publish exception text.
            release = null;
          }
        }

        const outcome = classifyOutcome(
          { ...attempt, outcome: resultOutcome, completionKind: attempt.completionKind },
          result,
        );
        const acceptance = classifyAcceptance(outcome, result, release);
        const reason = safeReason(resultReason, outcome === 'failed' ? DEFAULT_REASON_FAILED : DEFAULT_REASON_UNKNOWN);

        if (devIdCanonical) devIds.add(taskDevId);

        periodAttempts.push({
          devId: taskDevId,
          usableAttemptId,
          number,
          finishedAt,
          outcome,
          reason,
          acceptance,
        });
      }
    }
  }

  /** Totals. */
  const uniqueTasks = devIds.size;
  const attempts = periodAttempts.length;
  const outcomes = { completed: 0, caveat: 0, failed: 0, cancelled: 0, unknown: 0 };
  const acceptance = { confirmed: 0, manualPending: 0, notRecorded: 0 };

  for (const entry of periodAttempts) {
    outcomes[entry.outcome] += 1;
    if (entry.acceptance === 'confirmed') acceptance.confirmed += 1;
    else if (entry.acceptance === 'manual-pending') acceptance.manualPending += 1;
    else acceptance.notRecorded += 1;
  }

  // The portal's public attempt ID omits queue generation. Keep all generations
  // in totals but show at most one row per public ID, newest first.
  const linkable = periodAttempts.filter((entry) => isCanonicalDevId(entry.devId) && entry.usableAttemptId);
  linkable.sort((a, b) => {
    if (b.finishedAt !== a.finishedAt) return b.finishedAt - a.finishedAt;
    if (a.devId !== b.devId) return a.devId - b.devId;
    return (
      a.number - b.number ||
      a.outcome.localeCompare(b.outcome) ||
      a.reason.localeCompare(b.reason) ||
      a.acceptance.localeCompare(b.acceptance)
    );
  });

  const limit =
    Number.isSafeInteger(entryLimit) && entryLimit > 0
      ? Math.min(entryLimit, DEFAULT_ENTRY_LIMIT)
      : DEFAULT_ENTRY_LIMIT;
  const entries = [];
  const listed = new Set();
  for (const entry of linkable) {
    if (entries.length >= limit) break;
    const attemptId = `${entry.devId}#${entry.number}`;
    if (listed.has(attemptId)) continue;
    listed.add(attemptId);
    entries.push({
      devId: entry.devId,
      attemptId,
      commit: null,
      outcome: entry.outcome,
      reason: entry.reason,
      acceptance: entry.acceptance,
      finishedAt: entry.finishedAt,
    });
  }

  return {
    schemaVersion: DAILY_REPORT_SCHEMA_VERSION,
    reportKey: `${REPORT_VIEW}:v${DAILY_REPORT_SCHEMA_VERSION}|${tz}|${reportDateValue}`,
    date: reportDateValue,
    timeZone: tz,
    periodStart: start,
    periodEnd: end,
    generatedAt,
    provenance: {
      generatedAt,
      sources: provenanceSources,
      coverage: {
        tasksRead,
        attemptsRead,
        sourceUnavailable: Object.keys(provenanceSources).filter((name) => provenanceSources[name] !== 'ok'),
      },
      workerVersion:
        typeof workerVersion === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(workerVersion) && workerVersion.length < 24
          ? workerVersion
          : null,
      revision: typeof revision === 'string' && /^[0-9a-f]{40}$/.test(revision) ? revision : null,
    },
    totals: {
      uniqueTasks,
      attempts,
      outcomes,
      acceptance,
    },
    entries,
    truncated: entries.length < periodAttempts.length,
  };
}
