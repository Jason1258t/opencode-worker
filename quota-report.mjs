import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Диагностика одного набора журналов. Не является источником допуска.
export function summarizeCalls(databases, from, to) {
  if (!databases.length || !Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || from >= to)
    throw Error('Неверное окно');
  const groups = new Map(),
    calls = new Map(),
    seen = new Map();
  for (const db of databases) {
    const table = db.prepare("SELECT type FROM sqlite_schema WHERE name='quota_http_calls'").get();
    if (table?.type !== 'table') throw Error('Нет журнала');
    const physicalTable = db.prepare("SELECT type FROM sqlite_schema WHERE name='physical_call_observations'").get();
    const observation =
      physicalTable?.type === 'table'
        ? db.prepare('SELECT * FROM physical_call_observations WHERE physicalCallId=?')
        : null;
    for (const row of db
      .prepare(
        'SELECT id,provider,model,transport,origin,started,ended,status,metadata FROM quota_http_calls WHERE started<? AND (started>=? OR ended IS NULL)',
      )
      .iterate(to, from)) {
      const { id, provider, model, transport, origin, started, ended, status, metadata } = row;
      if (
        !['nvidia', 'freellmapi', 'ollama', 'sybil'].includes(provider) ||
        !['live', 'probe', 'benchmark', 'metadata'].includes(origin) ||
        !['fetch', 'proxy', 'tool-check', 'speed', 'opencode'].includes(transport) ||
        typeof model !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model) ||
        /sk-|nvapi-/i.test(model) ||
        typeof id !== 'string' ||
        id.length !== 36 ||
        !Number.isSafeInteger(started)
      )
        throw Error('Неизвестный формат');
      const physical = observation?.get(id) ?? null;
      const signature = JSON.stringify({ row, physical });
      if (seen.has(id)) {
        if (seen.get(id) !== signature) throw Error('Расхождение снимков');
        continue;
      }
      seen.set(id, signature);
      if (started >= from) summarizePhysical(calls, row, physical);
      const key = [provider, transport, origin].join('/');
      const g = groups.get(key) ?? {
        provider,
        transport,
        origin,
        attempts: 0,
        complete: 0,
        unresolved: 0,
        priorUnresolved: 0,
        throttled: 0,
        missingUsage: 0,
        reportedTokens: null,
      };
      groups.set(key, g);
      if (started < from) {
        g.priorUnresolved++;
        continue;
      }
      g.attempts++;
      if (ended === null) g.unresolved++;
      else g.complete++;
      if (status === 429) g.throttled++;
      if (origin === 'metadata') continue;
      const tokens = metadata && JSON.parse(metadata)?.tokens;
      if (ended === null || !Number.isSafeInteger(tokens) || tokens < 0) g.missingUsage++;
      else {
        g.reportedTokens = (g.reportedTokens ?? 0) + tokens;
        if (!Number.isSafeInteger(g.reportedTokens)) throw Error('Переполнение');
      }
    }
  }
  return {
    from,
    to,
    trust: 'unknown',
    remainingTokens: null,
    groups: [...groups.values()],
    calls: [...calls.values()],
  };
}
// Плоская статистика вызовов: дерево и совпадение logical IDs не нужны.
function summarizePhysical(groups, row, physical) {
  const metadata = row.metadata ? JSON.parse(row.metadata) : null;
  const route =
    typeof metadata?.routedVia === 'string' &&
    /^(?:aihorde|cloudflare|google|groq|openrouter|ovh|unorouter|nvidia)\/[a-z0-9._:/-]{1,110}$/i.test(
      metadata.routedVia,
    ) &&
    !/sk-|nvapi-|:\/\/|[a-z0-9_]{35}/i.test(metadata.routedVia)
      ? metadata.routedVia
      : null;
  const key = JSON.stringify([row.provider, row.model, row.transport, row.origin, route]);
  const group = groups.get(key) ?? {
    provider: row.provider,
    model: row.model,
    transport: row.transport,
    origin: row.origin,
    routedVia: route,
    attempts: 0,
    confirmedDispatches: 0,
    refusals: 0,
    throttled: 0,
    transportFailures: 0,
    cancelled: 0,
    incompleteStreams: 0,
    open: 0,
    reportedTokens: null,
    unknownUsage: 0,
    httpStatuses: {},
    durationMs: null,
    ttftMs: null,
    firstVisibleTextMs: null,
  };
  groups.set(key, group);
  group.attempts++;
  if (row.status !== null || physical?.dispatchEvidence === 'node-client-request-finish') group.confirmedDispatches++;
  if (row.status !== null) {
    if (!Number.isInteger(row.status) || row.status < 100 || row.status > 599) throw Error('Неверный HTTP статус');
    group.httpStatuses[row.status] = (group.httpStatuses[row.status] ?? 0) + 1;
  }
  if (row.status >= 400 || physical?.protocolCompletion === 'error' || physical?.finishReason === 'content_filter')
    group.refusals++;
  if (row.status === 429) group.throttled++;
  if (['network', 'timeout'].includes(physical?.termination)) group.transportFailures++;
  if (physical?.termination === 'cancelled') group.cancelled++;
  if (physical?.protocolCompletion === 'incomplete') group.incompleteStreams++;
  if (row.ended === null && physical?.endMs == null) group.open++;
  if (row.origin !== 'metadata') {
    const tokens = metadata?.tokens;
    if (row.ended === null || !Number.isSafeInteger(tokens) || tokens < 0) group.unknownUsage++;
    else {
      group.reportedTokens = (group.reportedTokens ?? 0) + tokens;
      if (!Number.isSafeInteger(group.reportedTokens)) throw Error('Переполнение');
    }
  }
  for (const [field, value] of [
    ['durationMs', physical?.endMs],
    ['ttftMs', physical?.firstTokenMs],
    ['firstVisibleTextMs', physical?.firstVisibleTextMs],
  ]) {
    if (value == null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw Error('Неверное время наблюдения');
    const metric = group[field] ?? { samples: 0, total: 0, min: value, max: value };
    metric.samples++;
    metric.total += value;
    metric.min = Math.min(metric.min, value);
    metric.max = Math.max(metric.max, value);
    if (!Number.isFinite(metric.total)) throw Error('Переполнение');
    group[field] = metric;
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [from, to, ...files] = process.argv.slice(2);
  const databases = [];
  try {
    if (!process.getuid?.() || !/^\d+$/.test(from) || !/^\d+$/.test(to)) throw Error();
    for (const file of files) {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.uid !== process.getuid()) throw Error();
      const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
      databases.push(db);
      db.exec('PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;');
    }
    console.log(JSON.stringify(summarizeCalls(databases, Number(from), Number(to))));
  } catch {
    console.error('Нет достоверной сводки. Проверьте владельца, интервал и согласованность журналов.');
    process.exitCode = 1;
  } finally {
    for (const db of databases) db.close();
  }
}
