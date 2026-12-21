import fs from 'node:fs';
import path from 'node:path';

const MAX = 16 * 1024;
const sourceKeys = ['id', 'executorId', 'provider', 'account', 'pool', 'model', 'transport', 'file'];
const recordKeys = [
  'schema',
  'sourceId',
  'sequence',
  'executorId',
  'provider',
  'account',
  'pool',
  'model',
  'transport',
  'unit',
  'observedAt',
  'expiresAt',
  'state',
  'remainingTokens',
];
const bindingKeys = ['executorId', 'provider', 'account', 'pool', 'model', 'transport'];
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const label = (v) => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(v);
function reject(code = 'QUOTA_SOURCE_INVALID') {
  return Object.assign(new Error('Доверенная квота: источник или наблюдение не прошли проверку'), {
    code,
    statusCode: 409,
  });
}

export function validateQuotaSources(sources = []) {
  if (!Array.isArray(sources) || sources.length > 2) throw reject();
  const ids = new Set(),
    slots = new Set(),
    files = new Set();
  for (const s of sources) {
    if (
      !exact(s, sourceKeys) ||
      !sourceKeys.filter((k) => k !== 'file').every((k) => label(s[k])) ||
      !['main', 'freellmapi'].includes(s.executorId) ||
      s.provider !== (s.executorId === 'main' ? 'nvidia' : 'freellmapi') ||
      typeof s.file !== 'string' ||
      !path.isAbsolute(s.file) ||
      path.normalize(s.file) !== s.file ||
      ids.has(s.id) ||
      slots.has(s.executorId) ||
      files.has(s.file)
    )
      throw reject();
    ids.add(s.id);
    slots.add(s.executorId);
    files.add(s.file);
  }
  return sources;
}

/** Источник не может изменяться runner: root-owned файл и защищённые канонические каталоги. */
export function readProtectedQuota(file) {
  let fd;
  try {
    if (fs.realpathSync(file) !== file) throw reject();
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      const st = fs.lstatSync(dir);
      const stickyRoot = st.uid === 0 && (st.mode & 0o1000) !== 0;
      if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022 && !stickyRoot)) throw reject();
      if (dir === path.dirname(dir)) break;
    }
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(fd);
    if (
      !before.isFile() ||
      before.uid !== 0 ||
      before.nlink !== 1 ||
      before.mode & 0o022 ||
      before.size < 1 ||
      before.size > MAX
    )
      throw reject();
    const data = Buffer.alloc(MAX + 1);
    const count = fs.readSync(fd, data, 0, data.length, 0);
    const after = fs.fstatSync(fd);
    if (
      count !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw reject();
    return data.subarray(0, count);
  } catch {
    throw reject('QUOTA_SOURCE_CUSTODY');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export class TrustedQuota {
  // read — внутренняя тестовая подстановка. API/CLI не могут выбрать reader, файл или бюджет.
  constructor(db, sources = [], { read = readProtectedQuota, now = Date.now } = {}) {
    this.db = db;
    this.sources = structuredClone(validateQuotaSources(sources));
    this.read = read;
    this.now = now;
    if (sources.length)
      db.exec(
        'CREATE TABLE IF NOT EXISTS trusted_quota_observations(source_id TEXT PRIMARY KEY,sequence INTEGER NOT NULL,record TEXT NOT NULL)',
      );
  }
  refresh(sourceId) {
    const s = this.sources.find((v) => v.id === sourceId);
    if (!s) throw reject('QUOTA_SOURCE_NOT_CONFIGURED');
    let value;
    try {
      const data = this.read(s.file);
      if (!Buffer.isBuffer(data) || data.length > MAX) throw reject();
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    } catch {
      throw reject('QUOTA_SOURCE_READ');
    }
    const now = this.now();
    if (
      !exact(value, recordKeys) ||
      value.schema !== 1 ||
      value.unit !== 'tokens' ||
      value.sourceId !== s.id ||
      !positive(value.sequence) ||
      !bindingKeys.every((k) => value[k] === s[k]) ||
      !positive(value.observedAt) ||
      value.observedAt > now ||
      !positive(value.expiresAt) ||
      value.expiresAt <= now ||
      value.expiresAt - value.observedAt > 30000 ||
      !['known', 'unknown'].includes(value.state) ||
      (value.state === 'unknown'
        ? value.remainingTokens !== null
        : !Number.isSafeInteger(value.remainingTokens) || value.remainingTokens < 0)
    )
      throw reject();
    const record = JSON.stringify(Object.fromEntries(recordKeys.map((k) => [k, value[k]])));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.db.prepare('SELECT sequence,record FROM trusted_quota_observations WHERE source_id=?').get(s.id);
      if (
        old &&
        (old.sequence > value.sequence ||
          (old.sequence === value.sequence && old.record !== record) ||
          JSON.parse(old.record).observedAt > value.observedAt)
      )
        throw reject('QUOTA_SOURCE_REPLAY');
      const changed = !old || old.sequence !== value.sequence;
      if (changed)
        this.db
          .prepare(
            'INSERT INTO trusted_quota_observations VALUES (?,?,?) ON CONFLICT(source_id) DO UPDATE SET sequence=excluded.sequence,record=excluded.record',
          )
          .run(s.id, value.sequence, record);
      const result = { changed, ...this.snapshot() };
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  snapshot() {
    const slots = {};
    for (const id of ['main', 'freellmapi']) {
      const s = this.sources.find((v) => v.executorId === id);
      const raw = s && this.db.prepare('SELECT record FROM trusted_quota_observations WHERE source_id=?').get(s.id);
      const value = raw && JSON.parse(raw.record);
      const binding = value && bindingKeys.every((k) => value[k] === s[k]);
      const expired = value && value.expiresAt <= this.now();
      const fresh = binding && !expired && value.state === 'known' && value.observedAt <= this.now();
      slots[id] = {
        state: fresh ? 'fresh' : binding && expired ? 'expired' : 'unknown',
        sourceId: s?.id ?? null,
        ...(s && Object.fromEntries(bindingKeys.map((k) => [k, s[k]]))),
        sequence: value?.sequence ?? null,
        observedAt: value?.observedAt ?? null,
        expiresAt: value?.expiresAt ?? null,
        remainingTokens: fresh ? value.remainingTokens : null,
      };
    }
    return { routingEnabled: false, slots };
  }
}
