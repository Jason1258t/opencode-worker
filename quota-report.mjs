import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Диагностика одного набора журналов. Не является источником допуска.
export function summarizeCalls(databases, from, to) {
  if (!databases.length || !Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || from >= to)
    throw Error('Неверное окно');
  const groups = new Map(),
    seen = new Map();
  for (const db of databases) {
    const table = db.prepare("SELECT type FROM sqlite_schema WHERE name='quota_http_calls'").get();
    if (table?.type !== 'table') throw Error('Нет журнала');
    for (const row of db
      .prepare(
        'SELECT id,provider,transport,origin,started,ended,status,metadata FROM quota_http_calls WHERE started<? AND (started>=? OR ended IS NULL)',
      )
      .iterate(to, from)) {
      const { id, provider, transport, origin, started, ended, status, metadata } = row;
      if (
        !['nvidia', 'freellmapi', 'ollama'].includes(provider) ||
        !['live', 'probe', 'benchmark', 'metadata'].includes(origin) ||
        !['fetch', 'proxy', 'tool-check', 'speed', 'opencode'].includes(transport) ||
        typeof id !== 'string' ||
        id.length !== 36 ||
        !Number.isSafeInteger(started)
      )
        throw Error('Неизвестный формат');
      const signature = JSON.stringify(row);
      if (seen.has(id)) {
        if (seen.get(id) !== signature) throw Error('Расхождение снимков');
        continue;
      }
      seen.set(id, signature);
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
  return { from, to, trust: 'unknown', remainingTokens: null, groups: [...groups.values()] };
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
