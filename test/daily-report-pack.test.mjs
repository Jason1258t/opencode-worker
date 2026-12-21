import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { exportDailyInput, readDailyInput } from '../daily-report-input.mjs';
import { DailyReportPublisher } from '../daily-report-publisher.mjs';
import { createDailyReportTransport } from '../daily-report-service.mjs';

const PACK_SHA = 'c4f3d68b69e11571504c34b1cc07fd008a8e0c3c';
const root = process.env.PACK_DAILY_TEST_SOURCE;
test(
  'exact Pack lineage: typed SQLite producer to scoped receiver, lost ACK and same receipt',
  { skip: !root },
  async (t) => {
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), PACK_SHA);
    const dir = mkdtempSync(join(tmpdir(), 'ocw-daily-pack-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const packData = join(dir, 'pack');
    const repo = join(dir, 'builder');
    mkdirSync(packData, { mode: 0o700 });
    mkdirSync(repo, { mode: 0o700 });
    const credentialPath = join(dir, 'credential');
    execFileSync(
      process.execPath,
      [
        join(root, 'pack-server/cli.mjs'),
        'daily-report-key',
        'add',
        'Synthetic delivery',
        '--out',
        credentialPath,
        '--ttl-days',
        '1',
      ],
      {
        env: { DATA_DIR: packData, PATH: process.env.PATH },
        stdio: 'pipe',
      },
    );
    const credential = readFileSync(credentialPath, 'utf8').trim();
    const reserve = createServer();
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const { port } = reserve.address();
    await new Promise((resolve) => reserve.close(resolve));
    const child = spawn(process.execPath, [join(root, 'pack-server/server.mjs')], {
      env: {
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: packData,
        REPO_DIR: repo,
        REPO_MANAGED: '0',
        AUTO_BUILD: 'off',
        HOME: dir,
        PATH: process.env.PATH,
      },
      stdio: 'ignore',
    });
    const exit = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await exit;
      }
    });
    const base = 'http://127.0.0.1:' + port;
    let healthy = false;
    for (let n = 0; n < 40 && !healthy; n++) {
      try {
        healthy = (await fetch(base + '/health', { signal: AbortSignal.timeout(200) })).ok;
      } catch {}
      if (!healthy) await sleep(50);
    }
    assert.equal(healthy, true);
    const file = join(dir, 'report.json');
    const source = new DatabaseSync(':memory:');
    let now = Date.parse('2026-03-30T12:00Z');
    try {
      source.exec(`CREATE TABLE tasks(id text,dev_id integer,data text);
      CREATE TABLE attempt_results(task_id text,number integer,outcome text,reason text,result text);
      CREATE TABLE attempt_release(task_id text,number integer,receipt text);`);
      source.prepare('INSERT INTO tasks VALUES (?,?,?)').run(
        'controller-task',
        13,
        JSON.stringify({
          attempts: [{ number: 1, finishedAt: Date.parse('2026-03-29T21:59Z'), outcome: 'completed' }],
        }),
      );
      exportDailyInput(source, { file, timeZone: 'Europe/Berlin', now, version: '0.13.2' });
    } finally {
      source.close();
    }
    let bytes,
      id,
      n = 0;
    // Tests use real loopback HTTP/SQLite Pack without external TLS/proxy; runtime endpoint still requires HTTPS.
    const send = createDailyReportTransport({
      origin: 'https://pack.example.test',
      credential,
      fetcher: async (url, options) => {
        assert.equal(String(url), 'https://pack.example.test/dev/daily-reports');
        const r = await fetch(base + url.pathname, options);
        if (++n === 1) {
          assert.equal(r.status, 201);
          const received = await r.json();
          id = received.report.id;
          assert.ok(id);
          bytes = options.body;
          throw new Error('test dropped commit reply');
        }
        assert.equal(r.status, 200);
        assert.equal(options.body, bytes);
        assert.equal((await r.clone().json()).report.id, id);
        return r;
      },
    });
    const options = {
      enabled: true,
      dbPath: join(dir, 'outbox.sqlite'),
      timeZone: 'Europe/Berlin',
      now: () => now,
      send,
      readMetadata: (request) => readDailyInput(file, request, process.getuid()),
    };
    let publisher = new DailyReportPublisher(options);
    try {
      assert.deepEqual(await publisher.tick(), { state: 'pending', reason: 'network' });
    } finally {
      publisher.close();
    }
    now += 60_000;
    publisher = new DailyReportPublisher(options);
    try {
      assert.deepEqual(await publisher.tick(), { state: 'delivered', reason: 'already-present', receipt: id });
      assert.deepEqual(await publisher.tick(), { state: 'idle' });
    } finally {
      publisher.close();
    }
    assert.equal(n, 2);
    assert.equal(
      (
        await fetch(base + '/dev/daily-reports', {
          headers: { 'x-tfc-daily-report-authorization': 'Bearer ' + credential },
        })
      ).status,
      403,
    );
  },
);
