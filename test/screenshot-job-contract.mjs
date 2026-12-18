import assert from 'node:assert/strict';
import { parseScreenshotJob } from '../screenshot-job-contract.mjs';

const now = 1_800_000_000_000;
const job = {
  schema: 1,
  jobId: '01234567-89ab-cdef-0123-456789abcdef',
  buildSha256: 'a'.repeat(64),
  scenarioId: 'fixture.tasks',
  viewport: 'mobile',
  issuedAtMs: now,
  expiresAtMs: now + 60_000,
};
const wire = (v) => Buffer.from(JSON.stringify(v));
const shouldReject = (v) => assert.throws(() => parseScreenshotJob(v, now), /^TypeError: Invalid screenshot job$/);
assert.deepEqual(parseScreenshotJob(wire(job), now), {
  ...job,
  route: '/tasks',
  dimensions: { width: 390, height: 844 },
});
const desktop = parseScreenshotJob(wire({ ...job, scenarioId: 'fixture.home', viewport: 'desktop' }), now);
assert.equal(desktop.route, '/');
assert.deepEqual(desktop.dimensions, { width: 1440, height: 900 });
assert.equal(Object.isFrozen(desktop), true);
assert.equal(Object.isFrozen(desktop.dimensions), true);
for (const value of [
  { ...job, url: 'https://example.invalid' },
  { ...job, command: 'fixture' },
  { ...job, outputPath: 'fixture' },
  { ...job, headers: {} },
  { ...job, scenarioId: 'constructor' },
  { ...job, viewport: '__proto__' },
  { ...job, buildSha256: 'A'.repeat(64) },
  { ...job, issuedAtMs: now + 1 },
  { ...job, expiresAtMs: now },
  { ...job, expiresAtMs: now + 60_001 },
  null,
  [job],
]) {
  shouldReject(wire(value));
}
shouldReject(Buffer.from(JSON.stringify(job).replace('{"schema":1', '{"schema":2,"schema":1')));
shouldReject(Buffer.from(JSON.stringify(job, null, 2)));
shouldReject(Buffer.from([0xff]));
shouldReject(Buffer.alloc(1025));
console.log('screenshot job: canonical fixture-only inputs, bounds and static desktop/mobile targets OK');
