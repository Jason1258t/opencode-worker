import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createApi } from '../api.mjs';
import {
  TrustedScreenshot,
  requestTrustedScreenshot,
  validateScreenshotAccess,
  validateScreenshotApproval,
  validateScreenshotCanaryLimits,
} from '../trusted-screenshot.mjs';

const queueId = 'c78b0690-093c-4cfd-8bbf-90fee4fa3a9e';
const task = { id: queueId, project: 'tfc-plans', devId: 971, queueGeneration: 4 };
const attempt = { number: 2 };
const fixtureId = process.env.OCW_REAL_FIXTURE_ID ?? 'freellmapi-mobile';
function blankPng(width, height) {
  const block = (name, data) => {
    const bytes = Buffer.concat([Buffer.from(name), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(bytes));
    return Buffer.concat([size, bytes, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // Eight-bit grayscale, unfiltered scanlines.
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    block('IHDR', ihdr),
    block('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    block('IEND', Buffer.alloc(0)),
  ]);
}
const approval = {
  queueId,
  project: task.project,
  devId: task.devId,
  generation: 4,
  attempt: 2,
  fixtureId,
  manifestSha256: 'a'.repeat(64),
  expiresAt: 6000,
};

for (const scenario of process.env.OCW_REAL_FIXTURE_ID
  ? [fixtureId]
  : ['freellmapi-mobile', 'freellmapi-mobile-loading', 'worker-dashboard', 'freellmapi-auth-emulator']) {
  test(`${scenario}: точное разрешение, Unix socket, PNG и границы доступа`, async (t) => {
    const fixtureId = scenario;
    const [width, height] =
      fixtureId === 'worker-dashboard'
        ? [1440, 900]
        : fixtureId === 'freellmapi-auth-emulator'
          ? [1440, 1200]
          : [390, 844];
    const scenarioApproval = { ...approval, fixtureId };
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ocwshot-'));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    const db = new DatabaseSync(path.join(temp, 'db'));
    t.after(() => db.close());
    const png = process.env.OCW_REAL_FIXTURE_PNG
      ? await fs.readFile(process.env.OCW_REAL_FIXTURE_PNG)
      : blankPng(width, height);
    const pngSha256 = createHash('sha256').update(png).digest('hex');
    let calls = 0;
    let invalidReceipts = false;
    const server = http.createServer(async (req, res) => {
      calls++;
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/capture');
      let body = '';
      for await (const data of req) body += data.toString();
      const payload = JSON.parse(body);
      assert.deepEqual(Object.keys(payload).sort(), ['fixtureId', 'manifestSha256', 'requestId', 'version']);
      assert.equal(payload.fixtureId, scenarioApproval.fixtureId);
      assert.equal(payload.manifestSha256, scenarioApproval.manifestSha256);
      const out = JSON.stringify({
        ...payload,
        width,
        height,
        pngSha256: invalidReceipts ? '0'.repeat(64) : pngSha256,
        pngBase64: png.toString('base64'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) });
      res.end(out);
    });
    const socket = path.join(temp, 'canary.sock');
    server.listen(socket);
    await once(server, 'listening');
    t.after(() => server.close());
    const options = {
      now: () => 5000,
      capture: (payload, opts) => requestTrustedScreenshot(payload, { socket, ...opts }),
    };
    assert.equal(validateScreenshotApproval(undefined, {}), null);
    assert.throws(() =>
      validateScreenshotApproval({ ...scenarioApproval, url: 'http://example.test' }, { [task.project]: {} }),
    );
    assert.deepEqual(validateScreenshotApproval(scenarioApproval, { [task.project]: {} }), scenarioApproval);
    const screens = new TrustedScreenshot(db, scenarioApproval, options);
    assert.equal(await screens.attach({ ...task, queueGeneration: 3 }, attempt), null);
    assert.equal(await screens.attach({ ...task, project: 'another' }, attempt), null);
    assert.equal(await screens.attach({ ...task, devId: 973 }, attempt), null);
    assert.equal(await screens.attach(task, { number: 1 }), null);
    assert.equal(await new TrustedScreenshot(db, null, options).attach(task, attempt), null);
    assert.equal(
      await new TrustedScreenshot(db, scenarioApproval, { ...options, now: () => 7000 }).attach(task, attempt),
      null,
    );
    assert.equal(calls, 0);
    const receipt = await screens.attach(task, attempt);
    assert.equal(receipt.status, 'captured');
    assert.equal(receipt.pngSha256, pngSha256);
    const reopened = new TrustedScreenshot(db, scenarioApproval, options);
    assert.deepEqual(await reopened.attach(task, attempt), receipt);
    assert.deepEqual(reopened.png(queueId, 2), png);
    assert.equal(calls, 1);
    const otherFixture = fixtureId === 'freellmapi-mobile' ? 'freellmapi-mobile-loading' : 'freellmapi-mobile';
    assert.equal(
      await new TrustedScreenshot(db, { ...scenarioApproval, fixtureId: otherFixture }, options).attach(task, attempt),
      null,
      'другая фикстура не может переиспользовать PNG той же попытки',
    );
    assert.equal(calls, 1);
    assert.throws(() =>
      validateScreenshotApproval({ ...scenarioApproval, fixtureId: 'unknown' }, { [task.project]: {} }),
    );

    const bearer = 't'.repeat(32);
    const api = createApi({
      config: { token: bearer },
      store: { attemptResult: () => ({ result: { trustedScreenshot: receipt } }) },
      trustedScreenshot: reopened,
      attachScheduler: () => {},
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    t.after(() => api.close());
    const url = `http://127.0.0.1:${api.address().port}/tasks/${queueId}/attempts/2/trusted-screenshot`;
    assert.equal((await fetch(url)).status, 401);
    assert.equal(
      (await fetch(url, { headers: { authorization: `Bearer ${bearer}`, origin: 'https://example.test' } })).status,
      403,
    );
    const downloaded = await fetch(url, { headers: { authorization: `Bearer ${bearer}` } });
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), png);
    assert.equal(
      (await fetch(url.replace('/2/', '/3/'), { headers: { authorization: `Bearer ${bearer}` } })).status,
      404,
    );

    invalidReceipts = true;
    const bad = new TrustedScreenshot(db, { ...scenarioApproval, attempt: 3 }, options);
    assert.deepEqual(await bad.attach(task, { number: 3 }), { status: 'unavailable' });
    assert.deepEqual(await bad.attach(task, { number: 3 }), { status: 'unavailable' });
    assert.equal(calls, 2, 'invalid response is not retried');
    assert.equal(bad.png(queueId, 3), null);

    invalidReceipts = false;
    const rule = {
      project: task.project,
      devId: task.devId,
      fixtureId,
      manifestSha256: scenarioApproval.manifestSha256,
    };
    const projects = { [task.project]: {} };
    for (const invalid of [
      [rule, rule],
      [{ ...rule, url: 'http://example.test' }],
      [{ ...rule, fixtureId: 'other' }],
      [{ ...rule, manifestSha256: 'bad' }],
    ])
      assert.throws(() => validateScreenshotAccess(invalid, projects), /trustedScreenshotAccess/);
    const access = validateScreenshotAccess([rule], projects);
    const persistent = new TrustedScreenshot(db, null, { ...options, access });
    assert.equal(await persistent.attach({ ...task, devId: 972 }, attempt), null);
    assert.equal(await persistent.attach({ ...task, project: 'another' }, attempt), null);
    assert.equal(await persistent.attach({ ...task, queueGeneration: null }, attempt), null);
    assert.equal(await persistent.attach({ ...task, id: 'invalid' }, attempt), null);
    assert.equal(calls, 2);
    assert.deepEqual(
      await persistent.attach(task, attempt),
      receipt,
      'legacy receipt stays idempotent across config change',
    );
    const nextTask = { ...task, id: 'c78b0690-093c-4cfd-8bbf-90fee4fa3a91', queueGeneration: 5 };
    const next = await persistent.attach(nextTask, { number: 1 });
    assert.equal(next.status, 'captured');
    assert.equal(await persistent.attach({ ...nextTask, queueGeneration: 6 }, { number: 1 }), null);
    assert.deepEqual(
      await new TrustedScreenshot(db, null, { ...options, access }).attach(nextTask, { number: 1 }),
      next,
    );
    assert.equal((await persistent.attach(nextTask, { number: 2 })).status, 'captured');
    assert.equal(calls, 4, 'one capture per actual queue incarnation and attempt');
  });
}

test('restart after durable pre-send claim cannot rerun unknown capture', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let calls = 0;
    let pending;
    const options = {
      now: () => 5000,
      capture: () => {
        calls++;
        return new Promise((_, reject) => {
          pending = reject;
        });
      },
    };
    const first = new TrustedScreenshot(db, approval, options);
    const inFlight = first.attach(task, attempt);
    const restarted = new TrustedScreenshot(db, approval, options);
    assert.deepEqual(await restarted.attach(task, attempt), { status: 'unavailable' });
    assert.equal(calls, 1);
    pending(new Error('Interrupted'));
    assert.deepEqual(await inFlight, { status: 'unavailable' });
    assert.equal(restarted.png(queueId, attempt.number), null);
  } finally {
    db.close();
  }
});

test('trusted screenshot retention requires explicit finite canary limits', () => {
  assert.equal(validateScreenshotCanaryLimits(undefined), null);
  const limits = { runtimeSeconds: 300, memoryMiB: 1024, swapMiB: 0 };
  assert.deepEqual(validateScreenshotCanaryLimits(limits), limits);
  for (const invalid of [
    {},
    { ...limits, extra: true },
    { ...limits, runtimeSeconds: '300' },
    { ...limits, runtimeSeconds: 301 },
    { ...limits, runtimeSeconds: Infinity },
    { ...limits, memoryMiB: 4097 },
    { ...limits, memoryMiB: 255 },
    { ...limits, swapMiB: -1 },
    { ...limits, swapMiB: 1025 },
  ])
    assert.throws(() => validateScreenshotCanaryLimits(invalid), /trustedScreenshotCanary/);
});
