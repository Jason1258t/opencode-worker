import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDailyReport, DAILY_REPORT_SCHEMA_VERSION, REPORT_VIEW, DEFAULT_ENTRY_LIMIT } from '../daily-report.mjs';
import fixture from './fixtures/daily-report-v1.fixture.json' with { type: 'json' };

const GEN = 1781526600000; // фиксированный generatedAt фикстуры

test('consts: schema version, view, default entry limit', () => {
  assert.equal(DAILY_REPORT_SCHEMA_VERSION, '1');
  assert.equal(REPORT_VIEW, 'daily-worker-report');
  assert.equal(DEFAULT_ENTRY_LIMIT, 100);
});

test('fixture: каждый сценарий совпадает с ожидаемым отчётом (buildDailyReport)', () => {
  for (const [name, scenario] of Object.entries(fixture.scenarios)) {
    const actual = buildDailyReport({
      date: scenario.date,
      timeZone: scenario.timeZone,
      generatedAt: scenario.generatedAt,
      tasks: scenario.tasks,
      entryLimit: scenario.entryLimit,
    });
    assert.deepStrictEqual(actual, scenario.expected, `сценарий ${name}`);
  }
});

test('reportKey: стабилен и равен daily-worker-report:v1|<tz>|<date>', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: [],
  });
  assert.equal(report.reportKey, 'daily-worker-report:v1|UTC|2026-06-15');

  const ny = buildDailyReport({
    date: '2026-07-15',
    timeZone: 'America/New_York',
    generatedAt: GEN,
    tasks: [],
  });
  assert.equal(ny.reportKey, 'daily-worker-report:v1|America/New_York|2026-07-15');
  assert.equal(ny.timeZone, 'America/New_York');
  assert.equal(ny.date, '2026-07-15');
});

test('детерминизм: повтор вызова с одинаковым generatedAt даёт байтово идентичный JSON', () => {
  const params = {
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 100,
  };
  const a = JSON.stringify(buildDailyReport(params));
  const b = JSON.stringify(buildDailyReport(params));
  const c = JSON.stringify(buildDailyReport({ ...params, generatedAt: GEN + 1 }));
  assert.equal(a, b, 'повтор с одинаковым generatedAt должен быть идентичен');
  assert.notEqual(a, c, 'разный generatedAt должен менять отчёт');
});

test('totals: outcomes сумма = attempts; denominator точен', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 100,
  });
  const { attempts, outcomes } = report.totals;
  const sum = outcomes.completed + outcomes.caveat + outcomes.failed + outcomes.cancelled + outcomes.unknown;
  assert.equal(sum, attempts, `сумма исходов ${sum} должна равняться attempts ${attempts}`);
  assert.equal(attempts, 11);
  assert.equal(outcomes.completed, 5);
  assert.equal(outcomes.caveat, 1);
  assert.equal(outcomes.failed, 3);
  assert.equal(outcomes.cancelled, 1);
  assert.equal(outcomes.unknown, 1);
});

test('totals: uniqueTasks считает разные canonical devId (исключая неканонический 0)', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 100,
  });
  // devId=0 (t-11) не канонический → не в uniqueTasks; t-8/t-10 вне периода → не считаются.
  assert.equal(report.totals.uniqueTasks, 8);
});

test('acceptance: независима от выполнения; confirmed + manualPending + notRecorded = attempts', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 100,
  });
  const { attempts, acceptance } = report.totals;
  const sum = acceptance.confirmed + acceptance.manualPending + acceptance.notRecorded;
  assert.equal(sum, attempts, `сумма приёмки ${sum} должна равняться attempts ${attempts}`);
  assert.equal(acceptance.confirmed, 1);
  assert.equal(acceptance.manualPending, 1);
  assert.equal(acceptance.notRecorded, 9);
});

test('failed→completed: задачи с неудачной первой и успешной второй попыткой — отдельные записи, разные исходы', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 100,
  });
  const t2 = report.entries.filter((e) => e.attemptId === '102#1' || e.attemptId === '102#2');
  assert.equal(t2.length, 2, 'обе попытки задачи t-2 должны быть в отчёте');
  const first = t2.find((e) => e.attemptId === '102#1');
  const second = t2.find((e) => e.attemptId === '102#2');
  assert.equal(first.outcome, 'failed');
  assert.equal(second.outcome, 'completed');
  assert.notEqual(first.outcome, second.outcome);
  assert.equal(second.acceptance, 'confirmed');
});

test('пустой день: tasks=[] → attempts=0, entries=[], truncated=false, ничего не принято', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: [],
    entryLimit: 100,
  });
  assert.equal(report.totals.attempts, 0);
  assert.equal(report.totals.uniqueTasks, 0);
  assert.deepEqual(report.entries, []);
  assert.equal(report.truncated, false);
  assert.equal(report.totals.acceptance.confirmed, 0);
  assert.equal(report.totals.acceptance.manualPending, 0);
  assert.equal(report.totals.acceptance.notRecorded, 0);
});

test('частичный день: попытка вне [periodStart, periodEnd) не попадает в отчёт', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.partial.tasks,
    entryLimit: 100,
  });
  assert.equal(report.totals.attempts, 0);
  assert.equal(report.totals.uniqueTasks, 0);
  assert.deepEqual(report.entries, []);
  // покрытие фиксирует чтение, даже если выборка пуста
  assert.equal(report.provenance.coverage.tasksRead, 1);
  assert.equal(report.provenance.coverage.attemptsRead, 2);
});

test('redaction allowlist: небезопасный raw-текст причины не эхоится, подставляется safe-код', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 100,
  });
  const rawReason = 'raw stack trace here';
  const badEntry = report.entries.find((e) => e.attemptId === '104#1');
  assert.ok(badEntry, 'запись t-4 должна присутствовать');
  assert.ok(!badEntry.reason.includes(rawReason), 'raw-текст причины не должен эхоиться');
  assert.ok(!/stack|trace|error|адрес|-2/i.test(badEntry.reason), 'причина не должна содержать сырые фрагменты');
  assert.equal(badEntry.reason, 'failed', 'небезопасная причина для failed мапится на safe-код failed');
  // также unknown-причина мапится на 'unknown'
  const unknownEntry = report.entries.find((e) => e.attemptId === '103#1');
  assert.equal(unknownEntry.reason, 'unknown');
});

test('redaction: raw-текст на русском (ошибка адреса -2) не эхоится', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: [
      {
        id: 't-raw',
        devId: 401,
        project: 'tfc-plans',
        status: 'failed',
        createdAt: GEN,
        attempts: [{ number: 1, finishedAt: 1781510400000, outcome: 'failed', reason: 'ошибка адреса -2' }],
      },
    ],
    entryLimit: 100,
  });
  const entry = report.entries[0];
  assert.equal(entry.reason, 'failed');
  assert.ok(!entry.reason.includes('адреса'), 'русский raw-текст не должен эхоиться');
  assert.ok(!entry.reason.includes('-2'), 'сырой код ошибки не должен эхоиться');
});

test('timezone/DST: America/New_York — reportKey/date/timeZone верны, период детерминирован', () => {
  const report = buildDailyReport({
    date: '2026-07-15',
    timeZone: 'America/New_York',
    generatedAt: GEN,
    tasks: [],
  });
  assert.equal(report.reportKey, 'daily-worker-report:v1|America/New_York|2026-07-15');
  assert.equal(report.date, '2026-07-15');
  assert.equal(report.timeZone, 'America/New_York');
  assert.ok(Number.isFinite(report.periodStart));
  assert.ok(Number.isFinite(report.periodEnd));
  // детерминизм периода для одного и того же входа
  const again = buildDailyReport({
    date: '2026-07-15',
    timeZone: 'America/New_York',
    generatedAt: GEN,
    tasks: [],
  });
  assert.equal(again.periodStart, report.periodStart);
  assert.equal(again.periodEnd, report.periodEnd);
});

test('timezone/DST: событие ровно на границе полночи локального времени принадлежит ровно одному дню (UTC механизм)', () => {
  // Граница полночи UTC = граница локального дня для UTC. Событие ровно в periodStart следующего дня
  // попадает в новый день (periodStart инклюзив), а не в предыдущий (periodEnd эксклюзив).
  const midnight = new Date('2026-06-16T00:00:00Z').getTime(); // 2026-06-16T00:00:00Z
  const prevDay = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: [
      {
        id: 'b-1',
        devId: 501,
        project: 'tfc-plans',
        status: 'completed',
        createdAt: GEN,
        attempts: [{ number: 1, finishedAt: midnight, outcome: 'completed' }],
      },
    ],
    entryLimit: 100,
  });
  assert.equal(
    prevDay.totals.attempts,
    0,
    'событие в periodEnd предыдущего дня не попадает в предыдущий день (эксклюзив)',
  );

  const nextDay = buildDailyReport({
    date: '2026-06-16',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: [
      {
        id: 'b-1',
        devId: 501,
        project: 'tfc-plans',
        status: 'completed',
        createdAt: GEN,
        attempts: [{ number: 1, finishedAt: midnight, outcome: 'completed' }],
      },
    ],
    entryLimit: 100,
  });
  assert.equal(nextDay.totals.attempts, 1, 'событие в periodStart нового дня попадает в новый день (инклюзив)');
  assert.equal(nextDay.entries[0].finishedAt, midnight);
});

test('commit: всегда null в этом инкременте', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 100,
  });
  for (const entry of report.entries) {
    assert.equal(entry.commit, null, `commit должен быть null для ${entry.attemptId}`);
  }
  // пустой отчёт тоже не нарушает инвариант
  const empty = buildDailyReport({ date: '2026-06-15', timeZone: 'UTC', generatedAt: GEN, tasks: [] });
  assert.deepEqual(empty.entries, []);
});

test('entries: ограничены entryLimit и truncated=true при превышении', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 3,
  });
  assert.equal(report.entries.length, 3);
  assert.equal(report.truncated, true);
  // totals не обрезаются — все попытки учтены
  assert.equal(report.totals.attempts, 11);
  // без лимита truncated=false
  const full = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: fixture.scenarios.full.tasks,
    entryLimit: 100,
  });
  assert.equal(full.truncated, true, 'неидентифицируемый Dev ID учитывается в итогах, без строки');
  assert.equal(full.entries.length, 10);
  assert.equal(full.totals.attempts, 11);
});

test('источник недоступен: attemptResult не функция → provenance.sources unknown, sourceUnavailable не пусто, данные читаются из attempt.result', () => {
  const attemptResult = null; // не функция
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: [
      {
        id: 'src-1',
        devId: 601,
        project: 'tfc-plans',
        status: 'completed',
        createdAt: GEN,
        attempts: [{ number: 1, finishedAt: 1781510400000, outcome: 'completed', reason: null, result: { ok: true } }],
      },
    ],
    entryLimit: 100,
    attemptResult,
  });
  assert.equal(report.provenance.sources.attemptResults, 'unknown');
  assert.ok(report.provenance.coverage.sourceUnavailable.includes('attemptResults'));
  assert.ok(report.provenance.coverage.sourceUnavailable.length > 0, 'sourceUnavailable не пусто');
  // данные всё равно прочитаны из attempt.result
  assert.equal(report.provenance.coverage.tasksRead, 1);
  assert.equal(report.provenance.coverage.attemptsRead, 1);
  assert.equal(report.totals.attempts, 1);
  assert.equal(report.entries[0].outcome, 'completed');
});

test('источник недоступен: attemptResult передан не-функцией (строка) → sourceUnavailable содержит attemptResults', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: [],
    entryLimit: 100,
    attemptResult: 'not-a-function',
  });
  assert.equal(report.provenance.sources.attemptResults, 'unknown');
  assert.ok(report.provenance.coverage.sourceUnavailable.includes('attemptResults'));
});

test('schemaVersion и generatedAt в проценанси соответствуют входу', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    timeZone: 'UTC',
    generatedAt: GEN,
    tasks: [],
    entryLimit: 100,
  });
  assert.equal(report.schemaVersion, DAILY_REPORT_SCHEMA_VERSION);
  assert.equal(report.generatedAt, GEN);
  assert.equal(report.provenance.generatedAt, GEN);
  assert.equal(report.provenance.workerVersion, null);
  assert.equal(report.provenance.revision, null);
});

test('DST: the actual first and last instants span 23 and 25 hours', () => {
  for (const [date, hours, start, end] of [
    ['2026-03-08', 23, '2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z'],
    ['2026-11-01', 25, '2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z'],
  ]) {
    const report = buildDailyReport({ date, timeZone: 'America/New_York', generatedAt: GEN });
    assert.equal(report.periodStart, Date.parse(start));
    assert.equal(report.periodEnd, Date.parse(end));
    assert.equal(report.periodEnd - report.periodStart, hours * 3600000);
  }
  assert.throws(() => buildDailyReport({ date: '2026-02-31', generatedAt: GEN }), /календарная дата/);
});

test('metadata stays bounded and only canonical reason codes and Dev links are published', () => {
  const marker = 'fixture_private_marker';
  const date = '2026-06-15';
  const finishedAt = Date.parse(date + 'T20:00:00Z');
  const tasks = Array.from({ length: 104 }, (_, n) => ({
    id: 'local-fixture-' + n,
    devId: n,
    attempts: [{ number: n === 1 ? 100000000 : 1, finishedAt, outcome: 'failed', reason: marker }],
  }));
  const report = buildDailyReport({ date, generatedAt: GEN, tasks, entryLimit: 10000, workerVersion: marker });
  assert.equal(report.totals.attempts, 104);
  assert.equal(report.entries.length, 100);
  assert.equal(report.truncated, true);
  assert(report.entries.every((e) => e.reason === 'failed' && e.devId >= 2 && e.attemptId === e.devId + '#1'));
  assert.equal(report.provenance.workerVersion, null);
  assert(!JSON.stringify(report).includes(marker));
});

test('failed local metadata lookup is unknown and does not expose errors or double-count reads', () => {
  const report = buildDailyReport({
    date: '2026-06-15',
    generatedAt: GEN,
    tasks: [
      {
        id: 'local-fixture',
        devId: 1,
        attempts: [{ number: 1, finishedAt: Date.parse('2026-06-15T20:00:00Z'), outcome: 'completed' }],
      },
    ],
    attemptResult: () => {
      throw new Error('fixture-private-read');
    },
  });
  assert.equal(report.provenance.coverage.attemptsRead, 1);
  assert.equal(report.totals.attempts, 1);
  assert(report.provenance.coverage.sourceUnavailable.includes('attemptResults'));
  assert(!JSON.stringify(report).includes('fixture-private-read'));
});

test('synthetic receipt identity: replay sealed bytes, never regenerate the payload on retry', () => {
  const params = { date: '2026-06-15', timeZone: 'UTC', generatedAt: GEN, tasks: [] };
  const report = buildDailyReport(params);
  const bytes = JSON.stringify(report);
  const syntheticReceipts = new Map();
  const post = (key, payload) => {
    if (!syntheticReceipts.has(key)) {
      syntheticReceipts.set(key, payload);
      return 201;
    }
    return syntheticReceipts.get(key) === payload ? 200 : 409;
  };
  assert.equal(post(report.reportKey, bytes), 201);
  assert.equal(post(report.reportKey, bytes), 200);
  const rebuilt = buildDailyReport({ ...params, generatedAt: GEN + 1000 });
  assert.equal(rebuilt.reportKey, report.reportKey);
  assert.equal(post(rebuilt.reportKey, JSON.stringify(rebuilt)), 409);
});

test('rerun generations retain both attempts without duplicate public IDs', () => {
  const date = '2026-06-15';
  const recent = Date.parse(date + 'T20:00:00Z');
  const tasks = [
    { id: 'old-fixture-generation', devId: 5, attempts: [{ number: 1, finishedAt: recent - 1000, outcome: 'failed' }] },
    { id: 'new-fixture-generation', devId: 5, attempts: [{ number: 1, finishedAt: recent, outcome: 'completed' }] },
  ];
  const report = buildDailyReport({ date, generatedAt: GEN, tasks });
  assert.equal(report.totals.attempts, 2);
  assert.equal(report.totals.uniqueTasks, 1);
  assert.equal(report.entries.length, 1);
  assert.equal(report.entries[0].attemptId, '5#1');
  assert.equal(report.entries[0].finishedAt, recent);
  assert.equal(report.entries[0].outcome, 'completed');
  assert.equal(report.truncated, true);
});
