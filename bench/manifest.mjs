/**
 * Схема манифеста бенча, валидация и загрузка с кэшем по пути файла.
 * Кэш инвалидируется при изменении файла (mtime + размер).
 * Нет зависимостей — только встроенные модули Node.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Допускаемые направления метрики: «больше — лучше» / «меньше — лучше». */
export const METRIC_DIRECTION = Object.freeze(['more', 'less']);

/** Ключи требований изоляции. */
export const ISOLATION_KEYS = Object.freeze(['network', 'files', 'worktree']);

/** Ключи бюджета запуска. */
export const BUDGET_KEYS = Object.freeze(['timeMs', 'memoryMb', 'tokens']);

/** Ключи критериев оценки (рубрики). */
export const RUBRIC_KEYS = Object.freeze(['name', 'weight', 'max']);

/** Кэш загруженных манифестов: путь файла → { mtimeMs, size, manifest, errors }. */
const cache = new Map();

/** Ошибка «непустая строка». */
function nonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) return `${field}: должна быть непустой строкой`;
  return null;
}

/** Ошибка «массив непустых строк». */
function stringArray(value, field) {
  if (!Array.isArray(value)) return `${field}: должен быть массивом строк`;
  for (const item of value)
    if (typeof item !== 'string' || !item.trim()) return `${field}: все элементы должны быть непустыми строками`;
  return null;
}

/** Ошибка «обычный объект (не null, не массив)». */
function plainObject(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${field}: должен быть объектом`;
  return null;
}

/** Ошибка «конечное неотрицательное число». */
function finiteNumber(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    return `${field}: должно быть неотрицательным числом`;
  return null;
}

/** Ошибка «булево значение». */
function booleanValue(value, field) {
  if (typeof value !== 'boolean') return `${field}: должно быть булевым значением`;
  return null;
}

/** Валидировать вложенный объект метрики. */
function validateMetrics(value, errors) {
  const err = plainObject(value, 'metrics');
  if (err) {
    errors.push(err);
    return;
  }
  const directionErr =
    typeof value.direction !== 'string' || !METRIC_DIRECTION.includes(value.direction)
      ? 'metrics.direction: должен быть «more» или «less»'
      : null;
  if (directionErr) errors.push(directionErr);
  const rangeErr = plainObject(value.range, 'metrics.range');
  if (rangeErr) {
    errors.push(rangeErr);
    return;
  }
  const minErr = finiteNumber(value.range.min, 'metrics.range.min');
  if (minErr) errors.push(minErr);
  const maxErr = finiteNumber(value.range.max, 'metrics.range.max');
  if (maxErr) errors.push(maxErr);
  if (!minErr && !maxErr && value.range.min > value.range.max)
    errors.push('metrics.range: min не может быть больше max');
}

/** Валидировать вложенный объект оценщика. */
function validateJudge(value, errors) {
  const err = plainObject(value, 'judge');
  if (err) {
    errors.push(err);
    return;
  }
  const versionErr = nonEmptyString(value.version, 'judge.version');
  if (versionErr) errors.push(versionErr);
  const rubricErr = plainObject(value.rubric, 'judge.rubric');
  if (rubricErr) {
    errors.push(rubricErr);
    return;
  }
  for (const key of Object.keys(value.rubric)) {
    if (!RUBRIC_KEYS.includes(key)) errors.push(`judge.rubric.${key}: неизвестный критерий`);
  }
  if (typeof value.rubric.weight === 'number' && !Number.isFinite(value.rubric.weight))
    errors.push('judge.rubric.weight: должно быть числом');
  if (typeof value.rubric.max === 'number' && !Number.isFinite(value.rubric.max))
    errors.push('judge.rubric.max: должно быть числом');
}

/** Валидировать вложенный объект бюджета. */
function validateBudgets(value, errors) {
  const err = plainObject(value, 'budgets');
  if (err) {
    errors.push(err);
    return;
  }
  for (const key of BUDGET_KEYS) {
    if (key in value) {
      const field = `budgets.${key}`;
      const numErr = finiteNumber(value[key], field);
      if (numErr) errors.push(numErr);
    }
  }
}

/** Валидировать вложенный объект изоляции. */
function validateIsolation(value, errors) {
  const err = plainObject(value, 'isolation');
  if (err) {
    errors.push(err);
    return;
  }
  for (const key of ISOLATION_KEYS) {
    if (key in value) {
      const boolErr = booleanValue(value[key], `isolation.${key}`);
      if (boolErr) errors.push(boolErr);
    }
  }
}

/**
 * Валидировать манифестベンча.
 * Возвращает { ok, errors[] } — понятные ошибки на русском, без внешних зависимостей.
 */
export function validateManifest(manifest) {
  const errors = [];
  const m = manifest;

  if (m === null || typeof m !== 'object' || Array.isArray(m)) {
    return { ok: false, errors: ['манифест должен быть объектом'] };
  }

  const idErr = nonEmptyString(m.id, 'id');
  if (idErr) errors.push(idErr);

  const versionErr = nonEmptyString(m.version, 'version');
  if (versionErr) errors.push(versionErr);

  const hashErr = nonEmptyString(m.datasetHash, 'datasetHash');
  if (hashErr) errors.push(hashErr);

  const licenseErr = nonEmptyString(m.license, 'license');
  if (licenseErr) errors.push(licenseErr);

  const roleErr = nonEmptyString(m.role, 'role');
  if (roleErr) errors.push(roleErr);

  const capabilitiesErr = stringArray(m.capabilities, 'capabilities');
  if (capabilitiesErr) errors.push(capabilitiesErr);

  if (m.metrics !== undefined) validateMetrics(m.metrics, errors);
  if (m.judge !== undefined) validateJudge(m.judge, errors);
  if (m.budgets !== undefined) validateBudgets(m.budgets, errors);
  if (m.command !== undefined && typeof m.command !== 'string') errors.push('command: должна быть строкой');
  if (m.adapter !== undefined && typeof m.adapter !== 'string') errors.push('adapter: должен быть строкой');
  if (m.isolation !== undefined) validateIsolation(m.isolation, errors);

  for (const key of Object.keys(m)) {
    const known = [
      'id',
      'version',
      'datasetHash',
      'license',
      'role',
      'capabilities',
      'metrics',
      'judge',
      'budgets',
      'command',
      'adapter',
      'isolation',
      'skipReason',
      'tasks',
      'tests',
    ];
    if (!known.includes(key)) errors.push(`${key}: неизвестное поле манифеста`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Прочитать и валидировать JSON-файл манифеста.
 * Результат кэшируется по пути файла; кэш инвалидируется при изменении mtime или размера.
 * Возвращает { ok, manifest, errors }.
 */
export function loadManifest(file) {
  const resolved = path.resolve(file);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    return {
      ok: false,
      manifest: null,
      errors: [`${resolved}: не удалось прочитать файл (${error.code ?? error.message})`],
    };
  }

  const cached = cache.get(resolved);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { ok: cached.ok, manifest: cached.manifest, errors: cached.errors };
  }

  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    const entry = {
      ok: false,
      manifest: null,
      errors: [`${resolved}: не удалось прочитать файл (${error.code ?? error.message})`],
    };
    cache.set(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, ...entry });
    return entry;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const entry = {
      ok: false,
      manifest: null,
      errors: [`${resolved}: некорректный JSON (${error.message})`],
    };
    cache.set(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, ...entry });
    return entry;
  }

  const result = validateManifest(parsed);
  const entry = {
    ok: result.ok,
    manifest: result.ok ? parsed : null,
    errors: result.errors,
  };
  cache.set(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, ...entry });
  return entry;
}

/** Очистить кэш манифестов (все записи или по пути файла). */
export function clearManifestCache(file) {
  if (file === undefined) {
    cache.clear();
    return;
  }
  cache.delete(path.resolve(file));
}
