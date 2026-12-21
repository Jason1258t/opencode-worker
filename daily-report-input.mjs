import {
  constants,
  openSync,
  fstatSync,
  fchmodSync,
  readSync,
  closeSync,
  writeFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { localDayBounds } from './daily-report.mjs';
import { previousCivilDate } from './daily-report-publisher.mjs';

export const DAILY_INPUT = '/var/lib/ocw-daily-inbox/report.json';
const MAX_INPUT_BYTES = 640 * 1024;
const MAX_ROWS = 1500;
const OUTCOMES = new Set(['completed', 'failed', 'cancelled']);
const REASONS = new Set([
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
const CAVEATS = new Set(['caveat', 'warning', 'handoff', 'blocked']);

const rowNumber = (n) => (Number.isSafeInteger(n) && n > 0 && n <= 99999999 ? n : null);
const workerVersion = (n) => (typeof n === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(n) ? n : null);

function bounds(date, timeZone) {
  if (typeof timeZone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(timeZone))
    throw new TypeError('Invalid daily-report time zone');
  return localDayBounds(
    date,
    new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }),
  );
}

function strictFields(object, fields) {
  return (
    object &&
    typeof object === 'object' &&
    !Array.isArray(object) &&
    Object.keys(object).length === fields.length &&
    fields.every((k) => Object.hasOwn(object, k))
  );
}
const ROW_KEYS = ['group', 'devId', 'number', 'finishedAt', 'outcome', 'reason', 'caveat', 'accepted', 'receipt'];
function validateInput(input, { date, timeZone }) {
  const { start, end } = bounds(date, timeZone);
  if (
    !strictFields(input, ['version', 'date', 'timeZone', 'workerVersion', 'rows']) ||
    input.version !== 1 ||
    input.date !== date ||
    input.timeZone !== timeZone ||
    input.workerVersion !== workerVersion(input.workerVersion) ||
    !Array.isArray(input.rows) ||
    input.rows.length > MAX_ROWS
  )
    throw new Error('Invalid or stale daily source');
  for (const r of input.rows) {
    if (
      !strictFields(r, ROW_KEYS) ||
      rowNumber(r.group) !== r.group ||
      r.group === null ||
      (r.devId !== null && (!Number.isSafeInteger(r.devId) || r.devId <= 0)) ||
      rowNumber(r.number) !== r.number ||
      !Number.isSafeInteger(r.finishedAt) ||
      r.finishedAt < start ||
      r.finishedAt >= end ||
      (r.outcome !== null && !OUTCOMES.has(r.outcome)) ||
      (r.reason !== null && !REASONS.has(r.reason)) ||
      typeof r.caveat !== 'boolean' ||
      (r.accepted !== null && typeof r.accepted !== 'boolean') ||
      ![null, 'ready', 'pending'].includes(r.receipt)
    )
      throw new Error('Invalid daily source row');
  }
  return input;
}

/** Only controller-owned typed metadata. No task text, commit, receipt, config or runner result bodies cross the boundary. */
export function projectDailyInput(db, { date, timeZone, version }) {
  const { start, end } = bounds(date, timeZone);
  const rows = db
    .prepare(
      `
    SELECT t.rowid AS task_group,t.dev_id AS dev_id,
           json_extract(j.value,'$.number') AS attempt_number,
           json_extract(j.value,'$.finishedAt') AS finished_at,
           COALESCE(a.outcome,json_extract(j.value,'$.outcome')) AS outcome,
           COALESCE(a.reason,json_extract(j.value,'$.reason')) AS reason,
           json_extract(j.value,'$.completionKind') AS completion_kind,
           CASE WHEN json_valid(a.result) THEN json_extract(a.result,'$.completionKind') END AS result_kind,
           CASE WHEN json_valid(a.result) THEN json_type(a.result,'$.warning') END AS warning_type,
           CASE WHEN json_valid(a.result) THEN json_extract(a.result,'$.warning') NOT IN ('',0) END AS warning_set,
           CASE WHEN json_valid(a.result) THEN json_type(a.result,'$.accepted') END AS accepted_type,
           CASE WHEN json_valid(r.receipt) THEN json_type(r.receipt,'$.ready') END AS ready_type,
           CASE WHEN json_valid(r.receipt) THEN json_type(r.receipt,'$.delivery') END AS delivery_type
    FROM tasks AS t
    JOIN json_each(t.data,'$.attempts') AS j ON j.type='object'
    LEFT JOIN attempt_results a ON a.task_id=t.id AND a.number=json_extract(j.value,'$.number')
    LEFT JOIN attempt_release r ON r.task_id=t.id AND r.number=json_extract(j.value,'$.number')
    WHERE json_type(j.value,'$.finishedAt')='integer'
      AND json_extract(j.value,'$.finishedAt') >= ? AND json_extract(j.value,'$.finishedAt') < ?
    LIMIT ?
  `,
    )
    .all(start, end, MAX_ROWS + 1);
  if (rows.length > MAX_ROWS) throw new RangeError('Daily source exceeds row budget');
  const groups = new Map();
  return validateInput(
    {
      version: 1,
      date,
      timeZone,
      workerVersion: workerVersion(version),
      rows: rows.map((r) => {
        if (!groups.has(r.task_group)) groups.set(r.task_group, groups.size + 1);
        return {
          group: groups.get(r.task_group),
          devId: Number.isSafeInteger(r.dev_id) && r.dev_id > 0 ? r.dev_id : null,
          number: rowNumber(r.attempt_number),
          finishedAt: r.finished_at,
          outcome: OUTCOMES.has(r.outcome) ? r.outcome : null,
          reason: REASONS.has(r.reason) ? r.reason : null,
          caveat:
            CAVEATS.has(r.completion_kind) ||
            CAVEATS.has(r.result_kind) ||
            (r.warning_type !== 'null' && r.warning_set === 1),
          accepted: r.accepted_type === 'true' ? true : r.accepted_type === 'false' ? false : null,
          receipt:
            r.ready_type === 'true' ? 'ready' : r.ready_type !== null || r.delivery_type !== null ? 'pending' : null,
        };
      }),
    },
    { date, timeZone },
  );
}

export function exportDailyInput(db, { file = DAILY_INPUT, timeZone, now = Date.now(), version }) {
  const date = previousCivilDate(now, timeZone);
  const payload = Buffer.from(JSON.stringify(projectDailyInput(db, { date, timeZone, version })));
  if (payload.length > MAX_INPUT_BYTES) throw new RangeError('Daily source too large');
  const temporary = join(dirname(file), '.report-' + randomUUID());
  try {
    writeFileSync(temporary, payload, { mode: 0o640, flag: 'wx' });
    // Controller startup marks umask 077; exact mode on this metadata-only temporary file is intentional.
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_NOFOLLOW);
    try {
      fchmodSync(fd, 0o640);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      /* no leftovers after rename */
    }
  }
  return date;
}

export function readDailyInput(file, request, exporterUid) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let input;
  try {
    const stat = fstatSync(fd);
    if (
      !Number.isSafeInteger(exporterUid) ||
      stat.uid !== exporterUid ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o027) !== 0 ||
      stat.size < 2 ||
      stat.size > MAX_INPUT_BYTES
    )
      throw new Error('Invalid daily source file');
    const data = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < data.length) {
      const n = readSync(fd, data, used, data.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== stat.size) throw new Error('Changed daily source file');
    input = validateInput(JSON.parse(data.subarray(0, used).toString('utf8')), request);
  } finally {
    closeSync(fd);
  }
  const groups = new Map();
  for (const r of input.rows) {
    if (!groups.has(r.group)) groups.set(r.group, { id: r.group, devId: r.devId, attempts: [] });
    const group = groups.get(r.group);
    if (group.devId !== r.devId) throw new Error('Inconsistent daily source group');
    group.attempts.push({
      number: r.number,
      finishedAt: r.finishedAt,
      outcome: r.outcome,
      reason: r.reason,
      completionKind: r.caveat ? 'warning' : null,
      result: r.accepted === null ? null : { accepted: r.accepted },
      release: r.receipt === null ? null : { ready: r.receipt === 'ready' },
    });
  }
  // Release and result values are already projected. No dynamic lookups, no arbitrary text inputs.
  const attempts = new Map(input.rows.filter((r) => r.number !== null).map((r) => [r.group + ':' + r.number, r]));
  return {
    tasks: [...groups.values()],
    workerVersion: input.workerVersion,
    attemptResult: (group, number) => {
      const r = attempts.get(group + ':' + number);
      return r
        ? { outcome: r.outcome, reason: r.reason, result: r.accepted === null ? null : { accepted: r.accepted } }
        : null;
    },
  };
}
