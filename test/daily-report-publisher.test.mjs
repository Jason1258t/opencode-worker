import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DailyReportPublisher } from '../daily-report-publisher.mjs';

const first = Date.UTC(2026, 10, 2, 12);
const DAY = 86_400_000;
const receipt = 'R'.repeat(20);
const result = (status) => ({ status, body: { report: { id: receipt }, existed: status === 200 } });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-outbox-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const dbPath = path.join(dir, 'outbox.sqlite');
  let now = first;
  let reads = 0;
  const args = {
    enabled: true,
    dbPath,
    timeZone: 'America/New_York',
    now: () => now,
    readMetadata: () => {
      reads += 1;
      return { tasks: [] };
    },
  };
  return {
    args,
    advance: (ms) => (now += ms),
    reads: () => reads,
    rows: () => {
      const db = new DatabaseSync(dbPath);
      try {
        return db.prepare('SELECT * FROM daily_outbox ORDER BY report_key').all();
      } finally {
        db.close();
      }
    },
  };
}

test('disabled does not open a database, read metadata or call a transport', async (t) => {
  const f = fixture(t);
  const publisher = new DailyReportPublisher({
    ...f.args,
    enabled: false,
    send: () => assert.fail('transport was called'),
  });
  assert.deepEqual(await publisher.tick(), { state: 'disabled' });
  assert.equal(fs.existsSync(f.args.dbPath), false);
  assert.equal(f.reads(), 0);
  assert.throws(() => new DailyReportPublisher(f.args), /изолированный адаптер/);
});

test('loopback lost response and process-instance restart replay identical sealed bytes', async (t) => {
  const f = fixture(t);
  let seen;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/dev/daily-reports');
    assert.equal(req.headers.authorization, undefined);
    const envelope = JSON.parse(body);
    assert.equal(envelope.key, 'daily-worker-report:v1|America/New_York|2026-11-01');
    assert.equal(envelope.payload.periodEnd - envelope.payload.periodStart, 25 * 3600000);
    if (!seen) {
      seen = body; // The synthetic receiver commits before losing its response.
      req.socket.destroy();
      return;
    }
    assert.equal(seen, body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result(200).body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const send = async ({ path: endpoint, ...init }) => {
    assert.equal(init.redirect, 'error');
    const r = await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, init);
    return { status: r.status, body: await r.json() };
  };
  let publisher = new DailyReportPublisher({ ...f.args, send });
  try {
    assert.deepEqual(await publisher.tick(), { state: 'pending', reason: 'network' });
    assert.equal(f.rows()[0].body, seen);
  } finally {
    publisher.close();
  }
  f.advance(60_000);
  publisher = new DailyReportPublisher({ ...f.args, send });
  try {
    assert.deepEqual(await publisher.tick(), { state: 'delivered', reason: 'already-present', receipt });
    assert.deepEqual(await publisher.tick(), { state: 'idle' });
    assert.equal(f.reads(), 1);
    assert.equal(f.rows()[0].body, seen);
  } finally {
    publisher.close();
  }
});

test('process exit before receipt fences the lease and preserves the exact stored payload', async (t) => {
  const f = fixture(t);
  const moduleUrl = new URL('../daily-report-publisher.mjs', import.meta.url).href;
  const worker = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import {DailyReportPublisher} from ${JSON.stringify(moduleUrl)};
    await new DailyReportPublisher({
      enabled:true,dbPath:${JSON.stringify(f.args.dbPath)},timeZone:'America/New_York',
      now:()=>${first},readMetadata:()=>({tasks:[]}),send:()=>process.exit(0),
    }).tick();`,
  ]);
  assert.equal(worker.status, 0, worker.stderr?.toString());
  const sealed = f.rows()[0];
  const publisher = new DailyReportPublisher({
    ...f.args,
    send: async ({ body }) => {
      assert.equal(body, sealed.body);
      return result(201);
    },
  });
  try {
    assert.deepEqual(await publisher.tick(), { state: 'idle' });
    f.advance(46_000);
    assert.deepEqual(await publisher.tick(), { state: 'delivered', reason: 'created', receipt });
    assert.equal(f.rows()[0].attempts, 2);
    assert.equal(f.reads(), 0);
  } finally {
    publisher.close();
  }
});

test('two instances cannot issue a concurrent duplicate while the first lease is held', async (t) => {
  const f = fixture(t);
  let release;
  let sends = 0;
  const send = () => {
    sends += 1;
    return new Promise((resolve) => {
      release = resolve;
    });
  };
  const a = new DailyReportPublisher({ ...f.args, send });
  const b = new DailyReportPublisher({ ...f.args, send });
  try {
    const pending = a.tick();
    assert.deepEqual(await b.tick(), { state: 'idle' });
    assert.equal(sends, 1);
    release(result(201));
    assert.equal((await pending).state, 'delivered');
  } finally {
    a.close();
    b.close();
  }
});

test('honors bounded backoff, terminal conflict and durable authorization hold', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const send = async () => ({ status: [429, 409, 403][calls++], retryAfterMs: 120_000 });
  let publisher = new DailyReportPublisher({ ...f.args, send });
  try {
    assert.deepEqual(await publisher.tick(), { state: 'pending', reason: 'temporary-http' });
    f.advance(119_999);
    assert.deepEqual(await publisher.tick(), { state: 'idle' });
    f.advance(1);
    assert.deepEqual(await publisher.tick(), { state: 'terminal', reason: 'conflict' });
    assert.deepEqual(await publisher.tick(), { state: 'idle' });
    f.advance(DAY);
    assert.deepEqual(await publisher.tick(), { state: 'terminal', reason: 'auth-denied' });
  } finally {
    publisher.close();
  }
  f.advance(31 * DAY);
  publisher = new DailyReportPublisher({ ...f.args, send });
  try {
    assert.deepEqual(await publisher.tick(), { state: 'auth-hold' });
    assert.equal(calls, 3);
    assert.equal(f.rows().length, 0);
  } finally {
    publisher.close();
  }
});

test('invalid success receipts use bounded retries and never confirm delivery', async (t) => {
  const f = fixture(t);
  let sends = 0;
  const publisher = new DailyReportPublisher({
    ...f.args,
    send: async () => {
      sends += 1;
      return { status: 201, body: { report: { id: 'invalid' }, existed: false } };
    },
  });
  try {
    for (let i = 1; i <= 6; i += 1) {
      const out = await publisher.tick();
      assert.equal(out.state, i < 6 ? 'pending' : 'terminal');
      f.advance(60 * 60_000);
    }
    assert.equal(sends, 6);
    assert.equal(f.rows()[0].reason, 'retry-limit');
    assert.equal(f.rows()[0].receipt, null);
  } finally {
    publisher.close();
  }
});
