/**
 * Журнал стадий попытки: дописываемый JSONL рядом с логом попытки.
 * Каждая запись — с временем, стадией и результатом; записи не переписываются, порядок сохраняется.
 * Пишут и очередь (стадии worker/systemd), и агент (git/tracker/model/tool/check) — файл общий.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Стадии журнала: порядок — для чтения, не для логики. */
export const STAGES = ['worker', 'git', 'tracker', 'model', 'tool', 'check', 'network', 'retry', 'resume', 'systemd'];

export const journalFile = (dir) => path.join(dir, 'journal.jsonl');
export const toolsFile = (dir) => path.join(dir, 'tools.jsonl');

/** Запись в журнал: время, стадия, событие, результат и подробности. */
export function appendJournal(dir, entry) {
  const line = JSON.stringify({ at: Date.now(), ...entry });
  try {
    fs.appendFileSync(journalFile(dir), `${line}\n`, { mode: 0o600 });
  } catch {
    /* Журнал — наблюдение: его отсутствие не должно ронять попытку. */
  }
}

/** Вызов инструмента агента — отдельным потоком: по нему видно ход работы без разбора журнала OpenCode. */
export function appendTool(dir, entry) {
  const line = JSON.stringify({ at: Date.now(), ...entry });
  try {
    fs.appendFileSync(toolsFile(dir), `${line}\n`, { mode: 0o600 });
  } catch {
    /* Как и журнал, история инструментов — наблюдение. */
  }
}

function readLines(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean);
}

/** Журнал попытки: новые записи последними, фильтры по стадии и времени. */
export function readJournal(dir, { limit = 200, stage = null, since = null } = {}) {
  const entries = [];
  for (const line of readLines(journalFile(dir))) {
    try {
      const entry = JSON.parse(line);
      if (!entry || typeof entry !== 'object') continue;
      if (stage && entry.stage !== stage) continue;
      if (since && !(Number(entry.at) >= Number(since))) continue;
      entries.push(entry);
    } catch {
      /* Строка не JSON — не запись журнала: пропускаем, а не роняем чтение. */
    }
  }
  return limit > 0 ? entries.slice(-limit) : entries;
}

/** История вызовов инструментов: новые последними. */
export function readTools(dir, { limit = 200 } = {}) {
  const entries = [];
  for (const line of readLines(toolsFile(dir))) {
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object') entries.push(entry);
    } catch {
      /* Строка не JSON — пропускаем. */
    }
  }
  return limit > 0 ? entries.slice(-limit) : entries;
}

/**
 * Последний полезный шаг: последнее успешное действие агента или проверки.
 * Ошибки и служебные записи очереди полезным шагом не считаются.
 */
export function lastUsefulStep(entries) {
  const useful = new Set(['git', 'tool', 'check', 'model', 'tracker']);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.status !== 'ok') continue;
    if (!useful.has(entry.stage)) continue;
    return entry;
  }
  return null;
}
