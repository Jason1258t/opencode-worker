import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolveBrowser } from '../browser-runtime.mjs';
import { createFixtureScreenshotCoordinator, fixtureBuildSha256 } from '../screenshot-fixture-runtime.mjs';

const wire = (job) => Buffer.from(JSON.stringify(job));
const now = Date.now();
const job = {
  schema: 1,
  jobId: '01234567-89ab-cdef-0123-456789abcdef',
  buildSha256: fixtureBuildSha256,
  scenarioId: 'fixture.home',
  viewport: 'desktop',
  issuedAtMs: now,
  expiresAtMs: now + 60_000,
};
const deny = createFixtureScreenshotCoordinator({ binary: '/not-to-be-launched' }, { clock: () => now });
await assert.rejects(deny(wire({ ...job, buildSha256: '0'.repeat(64) })), /Unapproved fixture build/);
await assert.rejects(deny(wire({ ...job, url: 'https://example.invalid' })), /Invalid screenshot job/);
await assert.rejects(deny(wire({ ...job, expiresAtMs: now })), /Invalid screenshot job/);

if (process.env.OCW_TEST_BROWSER_REAL === '1') {
  const requireLinuxSandbox = process.env.OCW_TEST_BROWSER_LINUX_SANDBOX === '1';
  const request = createFixtureScreenshotCoordinator(await resolveBrowser(), {
    browserOptions: { requireLinuxSandbox },
  });
  for (const [j, width, height] of [
    [job, 1440, 900],
    [
      { ...job, scenarioId: 'fixture.tasks', viewport: 'mobile', jobId: '01234567-89ab-cdef-0123-456789abcdee' },
      390,
      844,
    ],
  ]) {
    const pending = request(wire(j));
    await assert.rejects(request(wire(j)), /Screenshot job unavailable/);
    const { png, receipt } = await pending;
    await assert.rejects(request(wire(j)), /Screenshot job unavailable/);
    assert.deepEqual(receipt, {
      schema: 1,
      jobId: j.jobId,
      buildSha256: fixtureBuildSha256,
      scenarioId: j.scenarioId,
      viewport: j.viewport,
      pngSha256: createHash('sha256').update(png).digest('hex'),
      bytes: png.length,
      width,
      height,
    });
    assert.ok(png.length >= 60 && png.length <= 1_048_576);
    assert.equal(png.readUInt32BE(16), width);
    assert.equal(png.readUInt32BE(20), height);
    console.log(
      `${requireLinuxSandbox ? 'attested' : 'sandboxed'} synthetic ${j.viewport}: ${width}×${height}, ${png.length} bytes, ${receipt.pngSha256}`,
    );
  }
}
