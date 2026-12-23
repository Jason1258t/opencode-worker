#!/usr/bin/env node
// Offline inventory only. Never open a live queue or mutate a source/destination.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const refPrefix = 'tfc:pack/pack:';
const token = /^[a-z][a-z0-9-]{0,40}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex = /^[0-9a-f]{64}$/;
const validToken = (n) => typeof n === 'string' && token.test(n);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const validUuid = (n) => typeof n === 'string' && uuid.test(n);
const object = (n) => n !== null && typeof n === 'object' && !Array.isArray(n);
const encode = (n) => JSON.stringify(n, (_, v) => (typeof v === 'bigint' ? { sqliteInteger: String(v) } : v));
const sqlValue = (n) =>
  typeof n === 'bigint' && n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
const identityHash = (n) => hash(encode([n]));
const nullablePositive = (n) => n === null || positive(n);
const localStates = ['pending', 'blocked', 'running', 'completed', 'failed', 'cancelled'];
const canonicalStates = [
  'queued',
  'doing',
  'running',
  'claimed',
  'in-progress',
  'todo',
  'review',
  'done',
  'completed',
  'failed',
  'cancelled',
  'later',
  'finished',
  'open',
  'released',
];
const pending = (r) => ['pending', 'blocked'].includes(r.status);
const active = (r) => pending(r) || r.status === 'running';
const hash = (data) => createHash('sha256').update(data).digest('hex');
const valid = (condition, code) => {
  if (!condition) throw Error(code);
};
const exact = (obj, keys) =>
  obj !== null &&
  typeof obj === 'object' &&
  !Array.isArray(obj) &&
  Object.keys(obj).sort().join(',') === [...keys].sort().join(',');
const parse = (data, code) => {
  try {
    return JSON.parse(data);
  } catch {
    throw Error(code);
  }
};

function checkedPath(path) {
  valid(typeof path === 'string' && isAbsolute(path) && normalize(path) === path, 'noncanonical-path');
  valid(realpathSync(path) === path, 'symlink-path');
  const st = lstatSync(path);
  valid(st.isFile() && st.nlink === 1, 'not-private-regular-copy');
  return st;
}

function readFile(path, { content = false, limit = 2 ** 31 } = {}) {
  const prior = checkedPath(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    valid(st.dev === prior.dev && st.ino === prior.ino && st.isFile() && st.nlink === 1, 'file-identity-changed');
    valid(st.size <= limit, 'input-too-large');
    const digest = createHash('sha256');
    const buffer = Buffer.alloc(65536);
    const chunks = [];
    let n,
      bytes = 0;
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      bytes += n;
      valid(bytes <= limit, 'input-too-large');
      const chunk = buffer.subarray(0, n);
      digest.update(chunk);
      if (content) chunks.push(Buffer.from(chunk));
    }
    const after = fstatSync(fd);
    valid(
      bytes === st.size && after.size === st.size && after.mtimeMs === st.mtimeMs && after.ctimeMs === st.ctimeMs,
      'input-changed',
    );
    const finalPath = checkedPath(path);
    valid(finalPath.dev === st.dev && finalPath.ino === st.ino, 'file-identity-changed');
    return {
      sha256: digest.digest('hex'),
      key: st.dev + ':' + st.ino,
      ...(content && { data: Buffer.concat(chunks).toString('utf8') }),
    };
  } finally {
    closeSync(fd);
  }
}
function checkNoSidecars(path) {
  for (const suffix of ['-wal', '-shm', '-journal'])
    valid(!lstatSync(path + suffix, { throwIfNoEntry: false }), 'sqlite-sidecar-present');
}
function pin(spec, content, seen) {
  valid(
    exact(spec, ['path', 'sha256']) && typeof spec.sha256 === 'string' && hex.test(spec.sha256),
    'invalid-file-pin',
  );
  const file = readFile(spec.path, { content, limit: content ? 8 * 1024 * 1024 : undefined });
  valid(file.sha256 === spec.sha256, 'file-digest-mismatch');
  valid(!seen.has(file.key), 'duplicate-file-identity');
  seen.add(file.key);
  return file;
}
function canonicalRows(input, known) {
  valid(
    exact(input, ['schema', 'refPrefix', 'completeQueued', 'rows']) &&
      input.schema === 1 &&
      input.refPrefix === refPrefix &&
      input.completeQueued === true &&
      Array.isArray(input.rows),
    'invalid-canonical-snapshot',
  );
  const out = new Map(),
    positions = [];
  for (const row of input.rows) {
    valid(
      exact(row, ['id', 'ref', 'project', 'queueGeneration', 'queuedAt', 'queueOrder', 'status', 'workerMayTake']) &&
        positive(row.id) &&
        row.ref === refPrefix + row.id &&
        (row.project === null || validToken(row.project)) &&
        nullablePositive(row.queueGeneration) &&
        nullablePositive(row.queuedAt) &&
        canonicalStates.includes(row.status) &&
        typeof row.workerMayTake === 'boolean' &&
        !out.has(row.id),
      'invalid-or-duplicate-canonical-row',
    );
    if (row.status === 'queued') {
      valid(
        positive(row.queueGeneration) &&
          positive(row.queuedAt) &&
          Number.isSafeInteger(row.queueOrder) &&
          row.queueOrder >= 0,
        'invalid-queued-canonical-row',
      );
      positions.push(row);
    } else valid(row.queueOrder === null, 'nonqueued-order');
    out.set(row.id, { ...row, registered: known.has(row.project) });
  }
  positions.sort((a, b) => a.queueOrder - b.queueOrder);
  for (let i = 0; i < positions.length; i++) {
    const r = positions[i],
      prev = positions[i - 1];
    valid(
      r.queueOrder === i && (!prev || prev.queuedAt < r.queuedAt || (prev.queuedAt === r.queuedAt && prev.id < r.id)),
      'invalid-canonical-order',
    );
  }
  return out;
}

// Unknown task fields may describe a reservation, approval, recovery or a
// write in flight. A versioned audit shall hold them rather than ignore them.
const safeFields = new Set([
  'id',
  'project',
  'devId',
  'text',
  'status',
  'createdAt',
  'attempts',
  'queueGeneration',
  'updatedAt',
  'trackerKind',
  'trackerArea',
  'blockedReason',
  'readyAt',
  'readyGeneration',
  'error',
  'notBefore',
]);
const neutralFields = new Map([
  ['trackerQueueHold', false],
  ['cancelRequested', false],
  ['waitNetwork', false],
  ['trackerOutcome', null],
  ['trackerOutcomeId', null],
  ['notice', null],
  ['noticeId', null],
  ['trackerDisposition', null],
  ['recovery', null],
  ['automaticResumeFrom', null],
]);

function readQueue(source, seen) {
  const spec = { path: source.path, sha256: source.sha256 };
  const before = pin(spec, false, seen);
  checkNoSidecars(source.path);
  const uri = pathToFileURL(source.path);
  uri.searchParams.set('immutable', '1');
  const db = new DatabaseSync(uri.href, { readOnly: true });
  let rows;
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    valid(
      db
        .prepare('PRAGMA quick_check')
        .all()
        .every((r) => Object.values(r)[0] === 'ok'),
      'sqlite-integrity-failure',
    );
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map((r) => r.name),
    );
    valid(tables.has('tasks'), 'missing-tasks-table');
    const diagnostics = [];
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((r) => r.name),
    );
    const taskColumns = ['id', 'project', 'dev_id', 'status', 'created', 'data', 'queue_at'];
    const select = taskColumns.map((name) => (columns.has(name) ? name : `NULL AS ${name}`)).join(',');
    const order = [
      columns.has('queue_at') && columns.has('created')
        ? 'COALESCE(queue_at,created)'
        : columns.has('created')
          ? 'created'
          : columns.has('queue_at')
            ? 'queue_at'
            : null,
      'rowid',
    ]
      .filter(Boolean)
      .join(',');
    const statement = db.prepare(`SELECT ${select} FROM tasks ORDER BY ${order}`);
    statement.setReadBigInts(true);
    rows = statement.all().map((raw, i) => {
      const row = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, sqlValue(v)]));
      const failed = [];
      const critical = [];
      let task = null;
      try {
        if (typeof row.data === 'string') task = JSON.parse(row.data);
      } catch {
        /* diagnostic below */
      }
      if (!object(task)) {
        failed.push('json-data');
        task = {};
      }
      const check = (condition, name) => {
        if (!condition) failed.push(name);
      };
      const compare = (sql, json, sqlValid, jsonValid, field, identity = false) => {
        check(sqlValid, 'sql-' + field);
        check(jsonValid, 'json-' + field);
        if (sqlValid && jsonValid && sql !== json) {
          failed.push('mismatch-' + field);
          if (identity) critical.push('identity-mismatch-' + field);
        }
      };
      compare(row.id, task.id, validUuid(row.id), validUuid(task.id), 'uuid', true);
      compare(row.dev_id, task.devId, positive(row.dev_id), positive(task.devId), 'dev-id', true);
      compare(row.project, task.project, validToken(row.project), validToken(task.project), 'project');
      compare(row.status, task.status, localStates.includes(row.status), localStates.includes(task.status), 'status');
      compare(row.created, task.createdAt, positive(row.created), positive(task.createdAt), 'created-at');
      check(columns.has('queue_at') && positive(row.queue_at), 'sql-queue-at');
      check(positive(task.queueGeneration), 'json-generation');
      check(Array.isArray(task.attempts), 'json-attempts');
      if (!positive(row.dev_id)) critical.push('unknown-local-dev-id');
      const unknown =
        (task.error !== undefined &&
          task.error !== null &&
          task.error !== '' &&
          !(row.status === 'blocked' && task.error === task.blockedReason)) ||
        Object.keys(task).some(
          (key) => !safeFields.has(key) && !(neutralFields.has(key) && task[key] === neutralFields.get(key)),
        );
      const queueId = validUuid(row.id) ? row.id : null;
      return {
        source: source.id,
        role: source.role,
        queueId,
        ...(queueId === null && { invalidQueueIdSha256: identityHash(row.id) }),
        devId: positive(row.dev_id) ? row.dev_id : null,
        ...(!positive(row.dev_id) && { invalidDevIdSha256: identityHash(row.dev_id) }),
        ...(positive(task.devId) && task.devId !== row.dev_id && { jsonDevId: task.devId }),
        ...(validUuid(task.id) && task.id !== row.id && { jsonQueueId: task.id }),
        ...(task.devId !== undefined && !positive(task.devId) && { invalidJsonDevIdSha256: identityHash(task.devId) }),
        ...(task.id !== undefined && !validUuid(task.id) && { invalidJsonQueueIdSha256: identityHash(task.id) }),
        project: validToken(row.project) ? row.project : null,
        generation: positive(task.queueGeneration) ? task.queueGeneration : null,
        queuedAt: positive(row.queue_at) ? row.queue_at : null,
        sourceOrder: i,
        status: localStates.includes(row.status) ? row.status : 'unknown',
        attempts: Array.isArray(task.attempts) ? task.attempts.length : null,
        uncertain: unknown,
        failed,
        critical,
        evidence: [],
        rowSha256: hash(encode([row.id, row.project, row.dev_id, row.status, row.created, row.data, row.queue_at])),
      };
    });
    const byId = new Map();
    for (const row of rows) {
      const key = row.queueId ? identityHash(row.queueId) : row.invalidQueueIdSha256;
      if (!byId.has(key)) byId.set(key, []);
      byId.get(key).push(row);
    }
    for (const [table, column] of [
      ['attempt_results', 'task_id'],
      ['attempt_release', 'task_id'],
      ['attempt_release_intent', 'task_id'],
      ['queue_assignment_receipts', 'queue_id'],
      ['quota_reservations', 'task_id'],
      ['quota_usage', 'task_id'],
      ['generation_events', 'task_id'],
    ]) {
      if (!tables.has(table)) continue;
      if (
        !db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .some((c) => c.name === column)
      ) {
        diagnostics.push({ source: source.id, table, reason: 'missing-evidence-identity-column' });
        continue;
      }
      const evidenceStatement = db.prepare(`SELECT DISTINCT ${column} AS id FROM ${table} ORDER BY id`);
      evidenceStatement.setReadBigInts(true);
      for (const { id: raw } of evidenceStatement.all()) {
        const id = sqlValue(raw);
        const exactRows = byId.get(identityHash(id)) ?? [];
        const strict = [
          'attempt_results',
          'attempt_release',
          'attempt_release_intent',
          'queue_assignment_receipts',
        ].includes(table);
        const numeric = typeof id === 'string' && /^[1-9]\d*$/.test(id) ? Number(id) : id;
        const matches = exactRows.length
          ? exactRows
          : !strict && positive(numeric)
            ? rows.filter((r) => r.devId === numeric)
            : [];
        if (matches.length) for (const row of matches) row.evidence.push(table);
        else if (strict || (id !== null && id !== ''))
          diagnostics.push({
            source: source.id,
            table,
            evidenceIdSha256: identityHash(id),
            reason: 'orphan-task-evidence',
          });
      }
    }
    rows.diagnostics = diagnostics;
  } finally {
    db.close();
  }
  checkNoSidecars(source.path);
  const after = readFile(source.path);
  valid(after.key === before.key && after.sha256 === before.sha256, 'sqlite-input-changed');
  return rows;
}

function audit(manifest, files, manifestHash) {
  valid(
    exact(manifest, ['schema', 'registry', 'canonical', 'sources']) &&
      manifest.schema === 1 &&
      Array.isArray(manifest.registry) &&
      manifest.registry.length > 0 &&
      manifest.registry.every((n) => typeof n === 'string' && n !== 'unassigned' && token.test(n)) &&
      new Set(manifest.registry).size === manifest.registry.length &&
      Array.isArray(manifest.sources) &&
      manifest.sources.length >= 2 &&
      manifest.sources.filter((s) => s?.role === 'destination').length === 1,
    'invalid-manifest',
  );
  const known = new Set(manifest.registry),
    names = new Set();
  const canonicalFile = pin(manifest.canonical, true, files);
  const canonical = canonicalRows(parse(canonicalFile.data, 'invalid-canonical-json'), known);
  const local = [],
    diagnostics = [];
  for (const s of manifest.sources) {
    valid(
      exact(s, ['id', 'role', 'path', 'sha256']) &&
        validToken(s.id) &&
        !names.has(s.id) &&
        ['source', 'destination'].includes(s.role),
      'invalid-source',
    );
    names.add(s.id);
    const rows = readQueue(s, files);
    local.push(...rows);
    diagnostics.push(...rows.diagnostics);
  }
  const byUuid = new Map(),
    byDev = new Map();
  for (const row of local) {
    const key = row.queueId ? identityHash(row.queueId) : row.invalidQueueIdSha256;
    if (!byUuid.has(key)) byUuid.set(key, []);
    byUuid.get(key).push(row);
    if (row.devId !== null) {
      if (!byDev.has(row.devId)) byDev.set(row.devId, []);
      byDev.get(row.devId).push(row);
    }
  }
  const conflicts = new Set(),
    exactPresent = new Set();
  const affected = new Set();
  for (const row of local) {
    if (row.failed.length && row.devId !== null) affected.add(row.devId);
    for (const reason of row.critical) {
      diagnostics.push({ source: row.source, sourceOrder: row.sourceOrder, reason });
      if (row.devId !== null) conflicts.add(row.devId);
      if (row.jsonDevId !== undefined) conflicts.add(row.jsonDevId);
    }
  }
  for (const rows of byUuid.values()) {
    if (rows.length === 1) continue;
    // The only permitted repeat is a byte-identical row already in the
    // destination. Historical copies or changed evidence are ambiguous.
    if (
      rows.length === 2 &&
      rows.every((r) => r.queueId !== null && r.failed.length === 0) &&
      rows[0].role !== rows[1].role &&
      rows[0].rowSha256 === rows[1].rowSha256 &&
      JSON.stringify(rows[0].evidence) === JSON.stringify(rows[1].evidence)
    )
      exactPresent.add(rows[0].queueId);
    else {
      for (const r of rows) if (r.devId !== null) conflicts.add(r.devId);
      diagnostics.push({
        reason: 'duplicate-local-identity',
        queueIdentitySha256: identityHash(rows[0].queueId ?? rows[0].invalidQueueIdSha256),
      });
    }
  }
  for (const [devId, rows] of byDev) {
    // Different terminal generations are ordinary history. Two UUIDs for the
    // same positive generation, or multiple active UUIDs, are not.
    const distinctActive = new Set(rows.filter(active).map((r) => r.queueId ?? r.invalidQueueIdSha256));
    const generations = new Map();
    for (const r of rows)
      if (r.generation !== null) {
        const key = r.queueId ?? r.invalidQueueIdSha256;
        if (generations.has(r.generation) && generations.get(r.generation) !== key) conflicts.add(devId);
        generations.set(r.generation, key);
      }
    if (distinctActive.size > 1) conflicts.add(devId);
  }
  function verdict(r) {
    const c = canonical.get(r.devId);
    if (conflicts.has(r.devId)) return 'hold-collision';
    if (r.failed.length) return 'hold-malformed-local-record';
    if (affected.has(r.devId)) return 'hold-malformed-related-record';
    if (!pending(r)) return r.status === 'running' ? 'hold-running' : 'hold-terminal';
    if (r.attempts || r.uncertain || r.evidence.length) return 'hold-execution-evidence';
    if (!c) return 'hold-no-canonical-row';
    if (c.status !== 'queued') return 'hold-canonical-not-queued';
    if (!c.workerMayTake) return 'hold-canonical-denied';
    if (!known.has(r.project) || !c.registered) return 'hold-unregistered';
    if (r.project !== c.project) return 'hold-project-mismatch';
    if (r.generation === null) return 'hold-generation-unknown';
    if (r.generation < c.queueGeneration) return 'hold-superseded';
    if (r.generation > c.queueGeneration) return 'hold-canonical-generation-stale';
    if (r.queuedAt !== c.queuedAt) return 'hold-order-mismatch';
    if (
      byDev
        .get(r.devId)
        .some(
          (x) =>
            x.queueId !== r.queueId &&
            (x.attempts || x.uncertain || x.evidence.length || x.status === 'running' || !pending(x)),
        )
    )
      return 'hold-prior-execution';
    if (conflicts.size || diagnostics.length) return 'hold-global-collision';
    return r.role === 'destination' || exactPresent.has(r.queueId) ? 'already-present-exact' : 'safe-never-started';
  }
  const inventory = local.map((r) => {
    const c = canonical.get(r.devId);
    const { uncertain, critical: _critical, failed, ...out } = r;
    return {
      ...out,
      identityGuard: failed.length ? 'malformed-record' : uncertain ? 'unknown-lifecycle-fields' : 'known-fields',
      ...(failed.length && { validationFailures: failed }),
      canonicalOrder: c?.queueOrder ?? null,
      canonicalGeneration: c?.queueGeneration ?? null,
      canonicalProject: c?.project ?? null,
      canonicalStatus: c?.status ?? null,
      verdict: verdict(r),
    };
  });
  const queued = [...canonical.values()]
    .filter((r) => r.status === 'queued')
    .sort((a, b) => a.queueOrder - b.queueOrder)
    .map((c) => {
      const matches = inventory.filter((r) => r.devId === c.id);
      const candidate =
        matches.find((r) => r.verdict === 'already-present-exact' && r.role === 'destination') ??
        matches.find((r) => r.verdict === 'safe-never-started');
      return {
        devId: c.id,
        project: c.project,
        generation: c.queueGeneration,
        queuedAt: c.queuedAt,
        queueOrder: c.queueOrder,
        queueId: candidate?.queueId ?? null,
        verdict: candidate?.verdict ?? (matches.length ? 'hold-local-records' : 'hold-no-local-match'),
      };
    });
  const plan = {
    schema: 1,
    mode: 'read-only-not-authority',
    coverage: 'supplied-snapshots-only',
    manifestSha256: manifestHash,
    canonicalSha256: canonicalFile.sha256,
    registry: [...known].sort(),
    sources: manifest.sources.map((s) => ({ id: s.id, role: s.role, sha256: s.sha256 })),
    conflicts: [...conflicts].sort((a, b) => a - b),
    diagnostics,
    queued,
    inventory,
  };
  return { ...plan, reportSha256: hash(JSON.stringify(plan)) };
}

// Root initializer reuses exactly the same inventory, never trusts a supplied
// summary as migration authority.
export function readAuditManifest(path) {
  const file = readFile(path, { content: true, limit: 8 * 1024 * 1024 });
  const manifest = parse(file.data, 'invalid-manifest-json');
  return { manifest, report: audit(manifest, new Set([file.key]), file.sha256) };
}

// Only selected, individually unambiguous rows can be exported to a new paused
// queue. Global collisions remain a global HOLD; this helper does not waive them.
export function verifiedSeedRows(path, selection) {
  const { manifest, report } = readAuditManifest(path);
  valid(Array.isArray(selection) && selection.length <= 1000, 'invalid-seed-selection');
  const ids = new Set(),
    devIds = new Set(),
    rows = [];
  for (const seed of selection) {
    valid(
      exact(seed, ['source', 'queueId', 'devId', 'generation', 'project', 'queuedAt', 'rowSha256']) &&
        !ids.has(seed.queueId) &&
        !devIds.has(seed.devId),
      'invalid-seed-selection',
    );
    ids.add(seed.queueId);
    devIds.add(seed.devId);
    const matches = report.inventory.filter(
      (r) =>
        r.source === seed.source &&
        r.queueId === seed.queueId &&
        r.devId === seed.devId &&
        r.generation === seed.generation &&
        r.project === seed.project &&
        r.queuedAt === seed.queuedAt &&
        r.rowSha256 === seed.rowSha256 &&
        ['safe-never-started', 'already-present-exact', 'hold-global-collision'].includes(r.verdict),
    );
    valid(matches.length === 1, 'seed-not-individually-safe');
    const spec = manifest.sources.find((s) => s.id === seed.source);
    const before = readFile(spec.path);
    valid(before.sha256 === spec.sha256, 'file-digest-mismatch');
    checkNoSidecars(spec.path);
    const uri = pathToFileURL(spec.path);
    uri.searchParams.set('immutable', '1');
    const db = new DatabaseSync(uri.href, { readOnly: true });
    let row;
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      const statement = db.prepare('SELECT id,project,dev_id,status,created,data,queue_at FROM tasks WHERE id=?');
      statement.setReadBigInts(true);
      const raw = statement.all(seed.queueId);
      valid(raw.length === 1, 'seed-row-missing');
      row = Object.fromEntries(Object.entries(raw[0]).map(([k, v]) => [k, sqlValue(v)]));
      valid(
        hash(encode([row.id, row.project, row.dev_id, row.status, row.created, row.data, row.queue_at])) ===
          seed.rowSha256,
        'seed-row-changed',
      );
    } finally {
      db.close();
    }
    checkNoSidecars(spec.path);
    const after = readFile(spec.path);
    valid(after.key === before.key && after.sha256 === before.sha256, 'sqlite-input-changed');
    rows.push({ seed, row });
  }
  rows.sort((a, b) => a.seed.queuedAt - b.seed.queuedAt || a.seed.devId - b.seed.devId);
  return { manifest, report, rows };
}
if (
  process.argv[1] &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
    } catch {
      return false;
    }
  })()
) {
  try {
    valid(process.argv.length === 3, 'usage: node tools/queue-route-audit.mjs /canonical/manifest.json');
    const { report: result } = readAuditManifest(process.argv[2]);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.conflicts.length || result.diagnostics.length) process.exitCode = 2;
  } catch (error) {
    // Do not leak SQLite payloads, task text or filesystem paths in a failure.
    const reason = /^[a-z0-9-]+$/.test(error?.message ?? '') ? error.message : 'input-unreadable-or-invalid';
    process.stderr.write(JSON.stringify({ schema: 1, ok: false, reason }) + '\n');
    process.exitCode = 2;
  }
}
