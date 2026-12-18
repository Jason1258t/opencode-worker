// Disposable CI controller, not an operator command or runtime endpoint.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';

const manifestSha256 = '64cec8532b1ba6e492682a0868ded1591c8513773943707bed723726f60d317f';
const socketPath = '/run/ocw-screenshot/capture.sock';
function send(body) {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const req = request(
      {
        socketPath,
        path: '/v1/capture',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw), Connection: 'close' },
      },
      (res) => {
        const parts = [];
        let seen = 0;
        res.on('data', (part) => {
          seen += part.length;
          if (seen > 1_500_000) req.destroy(new Error('Capture response too large'));
          else parts.push(part);
        });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts)) }));
      },
    );
    req.setTimeout(20_000, () => req.destroy(new Error('Capture timed out')));
    req.on('error', reject);
    req.end(raw);
  });
}
const createBody = (fixtureId) => ({ version: 1, requestId: randomUUID(), fixtureId, manifestSha256 });
const arg = process.argv[2];
if (arg === '--outsider') {
  assert.equal((await send(createBody('freellmapi-mobile'))).status, 403);
  console.log('same UID outside trusted controller cgroup rejected');
} else {
  for (let i = 0; i < 250 && !existsSync(path.join(arg, 'ready')); i++)
    await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(existsSync(path.join(arg, 'ready')));
  const records = [];
  for (const [fixtureId, width, height] of [
    ['freellmapi-mobile', 390, 844],
    ['worker-dashboard', 1440, 900],
  ]) {
    const body = createBody(fixtureId);
    const result = await send(body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const { pngBase64, pngSha256, ...header } = result.body;
    assert.deepEqual(header, { ...body, width, height });
    const png = Buffer.from(pngBase64, 'base64');
    assert.equal(pngSha256, createHash('sha256').update(png).digest('hex'));
    assert.equal(png.readUInt32BE(16), width);
    assert.equal(png.readUInt32BE(20), height);
    assert.ok(png.length >= 400 && png.length <= 1_048_576);
    records.push({ fixtureId, width, height, pngSha256, bytes: png.length });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await send(body)).status, 409);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  writeFileSync(path.join(arg, 'verified.json'), JSON.stringify(records) + '\n', { mode: 0o600, flag: 'wx' });
}
