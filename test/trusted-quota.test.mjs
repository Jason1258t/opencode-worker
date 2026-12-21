import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { TrustedQuota, validateQuotaSources, readProtectedQuota } from '../trusted-quota.mjs';
import { createApi } from '../api.mjs';
import { Store } from '../store.mjs';

const sources = ['main', 'freellmapi'].map((id) => ({
  id: id + '-quota',
  executorId: id,
  provider: id === 'main' ? 'nvidia' : id,
  account: 'fixture-account',
  pool: 'fixture-pool',
  model: 'synthetic/' + id,
  transport: 'synthetic-' + id,
  file: '/protected/' + id + '.json',
}));
const baseTime = 1800000000000;
const observation = (s, changes = {}) => ({
  schema: 1,
  sourceId: s.id,
  sequence: 1,
  ...Object.fromEntries(['executorId', 'provider', 'account', 'pool', 'model', 'transport'].map((k) => [k, s[k]])),
  unit: 'tokens',
  observedAt: baseTime,
  expiresAt: baseTime + 30000,
  state: 'known',
  remainingTokens: 4000,
  ...changes,
});
function fixture(db = new DatabaseSync(':memory:')) {
  let now = baseTime;
  const contents = new Map(sources.map((s) => [s.file, Buffer.from(JSON.stringify(observation(s)))]));
  return {
    db,
    channel: new TrustedQuota(db, sources, { now: () => now, read: (file) => contents.get(file) }),
    contents,
    set: (s, changes) => contents.set(s.file, Buffer.from(JSON.stringify(observation(s, changes)))),
    advance: (ms) => {
      now += ms;
    },
  };
}

test('по умолчанию оба слота unknown, нет скрытого создания legacy budget', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const channel = new TrustedQuota(db);
    assert.equal(channel.snapshot().slots.main.state, 'unknown');
    assert.equal(channel.snapshot().slots.freellmapi.state, 'unknown');
    assert.throws(() => channel.refresh('main-quota'));
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='trusted_quota_observations'").get().n,
      0,
    );
  } finally {
    db.close();
  }
});

test('строгие bindings и данные источника: каждая мутация от положительного baseline', () => {
  assert.equal(validateQuotaSources(sources), sources);
  for (const change of [{ executorId: 'other' }, { provider: 'other' }, { file: '../file' }, { key: 'PRIVATE' }])
    assert.throws(() => validateQuotaSources([{ ...sources[0], ...change }]));
  assert.throws(() => validateQuotaSources([sources[0], sources[0]]));
  for (const s of sources) {
    const f = fixture();
    try {
      assert.equal(f.channel.refresh(s.id).slots[s.executorId].state, 'fresh');
      for (const change of [
        { sourceId: 'other' },
        { executorId: 'other' },
        { provider: 'other' },
        { account: 'other' },
        { pool: 'other' },
        { model: 'synthetic/other' },
        { transport: 'other' },
        { unit: 'requests' },
        { observedAt: baseTime + 1 },
        { expiresAt: baseTime },
        { expiresAt: baseTime + 30001 },
        { remainingTokens: -1 },
        { remainingTokens: '4000' },
        { remainingTokens: null },
        { extra: 'PRIVATE' },
      ]) {
        f.set(s, change);
        assert.throws(
          () => f.channel.refresh(s.id),
          (error) => {
            assert.ok(!error.message.includes('PRIVATE'));
            return true;
          },
        );
      }
      f.set(s, { state: 'unknown', remainingTokens: null, sequence: 2 });
      assert.equal(f.channel.refresh(s.id).slots[s.executorId].state, 'unknown');
    } finally {
      f.db.close();
    }
  }
});

test('replay не продлевает TTL, sequence конфликт и rollback отклоняются, zero остаётся известным нулём', () => {
  const f = fixture();
  const s = sources[0];
  try {
    assert.equal(f.channel.refresh(s.id).changed, true);
    f.advance(10000);
    const again = f.channel.refresh(s.id);
    assert.equal(again.changed, false);
    assert.equal(again.slots.main.expiresAt, baseTime + 30000);
    f.set(s, { remainingTokens: 3999 });
    assert.throws(() => f.channel.refresh(s.id));
    f.set(s, { sequence: 2, remainingTokens: 0 });
    assert.equal(f.channel.refresh(s.id).slots.main.remainingTokens, 0);
    f.set(s, {});
    assert.throws(() => f.channel.refresh(s.id));
    f.advance(20000);
    assert.equal(f.channel.snapshot().slots.main.state, 'expired');
    assert.equal(f.channel.snapshot().slots.main.remainingTokens, null);
    assert.throws(() => f.channel.refresh(s.id));
  } finally {
    f.db.close();
  }
});

test('durable highwater переживает restart; наблюдение не меняет legacy used/reserved/routing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'quota-ledger-'));
  let store = new Store(path.join(dir, 'queue.db'));
  try {
    const pool = store.setQuotaPool({ provider: 'freellmapi', account: 'legacy', endpoint: 'synthetic', limit: 9000 });
    store.reserveQuota({ poolId: pool.id, taskId: 'existing', tokens: 1000 });
    const before = store.quotaSnapshot();
    let f = fixture(store.db);
    f.set(sources[0], { sequence: 5 });
    f.channel.refresh(sources[0].id);
    f.channel.refresh(sources[1].id);
    assert.deepEqual(store.quotaSnapshot(), before);
    assert.equal(f.channel.snapshot().routingEnabled, false);
    store.close();
    store = new Store(path.join(dir, 'queue.db'));
    f = fixture(store.db);
    assert.throws(() => f.channel.refresh(sources[0].id));
    assert.equal(f.channel.snapshot().slots.main.sequence, 5);
    const changedBinding = sources.map((s) => ({ ...s, account: 'different' }));
    const channel = new TrustedQuota(store.db, changedBinding, { now: () => baseTime });
    assert.equal(channel.snapshot().slots.main.state, 'unknown');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('реальные API и CLI: только configured sourceId, авторизация, Origin и неизвестный источник', async () => {
  const f = fixture();
  const token = 'synthetic-quota-client-token';
  const worker = {
    config: { token },
    store: {},
    attachScheduler() {},
    trustedQuota: f.channel,
    status: () => ({ trustedQuota: f.channel.snapshot() }),
  };
  const server = createApi(worker);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'quota-cli-'));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = path.join(dir, 'client.json');
  await writeFile(client, JSON.stringify({ url: base, token }));
  const cli = (...args) =>
    promisify(execFile)(process.execPath, [fileURLToPath(new URL('../ocw.mjs', import.meta.url)), 'quota', ...args], {
      env: { PATH: process.env.PATH, OCW_CLIENT_CONFIG: client },
      timeout: 5000,
    });
  try {
    assert.equal((await fetch(base + '/quota')).status, 401);
    assert.equal(
      (
        await fetch(base + '/quota', {
          headers: { authorization: 'Bearer ' + token, origin: 'https://fixture.invalid' },
        })
      ).status,
      403,
    );
    for (const data of [
      { sourceId: sources[0].id, remainingTokens: 99999 },
      { sourceId: sources[0].id, file: '/tmp/other' },
    ])
      assert.equal(
        (
          await fetch(base + '/quota/refresh', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token },
            body: JSON.stringify(data),
          })
        ).status,
        400,
      );
    assert.equal(JSON.parse((await cli('show')).stdout).slots.main.state, 'unknown');
    assert.equal(JSON.parse((await cli('refresh', sources[0].id)).stdout).slots.main.state, 'fresh');
    assert.equal(JSON.parse((await cli('refresh', sources[1].id)).stdout).slots.freellmapi.state, 'fresh');
    assert.equal(JSON.parse((await cli('refresh', sources[0].id)).stdout).changed, false);
    await assert.rejects(cli('refresh', 'unregistered'));
    await assert.rejects(cli('refresh', sources[0].id, '--file', '/tmp/other'));
    assert.equal(
      (await fetch(base + '/status', { headers: { authorization: 'Bearer ' + token } }).then((r) => r.json()))
        .trustedQuota.slots.main.state,
      'fresh',
    );
    f.advance(30000);
    assert.equal(JSON.parse((await cli('show')).stdout).slots.main.state, 'expired');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    f.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('default reader не принимает источник владельца runner и не раскрывает путь', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'untrusted-quota-'));
  try {
    const file = path.join(dir, 'record.json');
    await writeFile(file, '{}', { mode: 0o666 });
    assert.throws(
      () => readProtectedQuota(file),
      (error) => {
        assert.ok(!error.message.includes(file));
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
