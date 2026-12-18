#!/usr/bin/env node
// Trusted operator entrypoint. No listener or worker integration; only compiled-in synthetic fixtures.
import assert from 'node:assert/strict';
import os from 'node:os';
import { readFileSync, readlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { captureReviewedFixture, reviewFixture } from './screenshot-reviewed-fixture.mjs';
import { createFixtureScreenshotCoordinator, fixtureBuildSha256 } from './screenshot-fixture-runtime.mjs';

function resourceProof() {
  const relative = readFileSync('/proc/self/cgroup', 'utf8').match(
    /^0::(\/system.slice\/ocw971-probe-[a-zA-Z0-9]+\.service)$/m,
  )?.[1];
  if (!relative) return null;
  const root = '/sys/fs/cgroup' + relative;
  const counter = (file, field) => {
    const n = new RegExp(`^${field} (\\d+)$`, 'm').exec(readFileSync(root + '/' + file, 'utf8'));
    return n ? Number(n[1]) : null;
  };
  return {
    tasksMax: Number(readFileSync(root + '/pids.max', 'utf8').trim()),
    taskRejections: counter('pids.events', 'max'),
    outOfMemory: counter('memory.events', 'oom'),
  };
}

async function main() {
  assert.equal(process.argv.length, 2, 'Probe accepts no arguments');
  assert.equal(process.platform, 'linux', 'Probe requires Linux');
  assert.ok(process.getuid() > 0, 'Probe must not run as root');
  const currentNet = readlinkSync('/proc/self/ns/net');
  // The trusted system controller reads its original namespace before starting the unit.
  const managerNet = process.env.OCW_PROBE_HOST_NET_NAMESPACE;
  assert.match(managerNet ?? '', /^net:\[\d+\]$/u, 'Host namespace attestation is missing');
  assert.notEqual(currentNet, managerNet, 'Probe must use a separate network namespace');
  assert.ok(
    Object.values(os.networkInterfaces())
      .flat()
      .every((address) => address.internal),
    'Network is exposed',
  );
  const runtime = { binary: '/opt/google/chrome/chrome', version: '159.0.8154.112', source: 'vendor-package' };
  const browserOptions = { env: { HOME: '/tmp', TMPDIR: '/tmp', PATH: '/usr/bin:/bin' }, requireLinuxSandbox: true };
  const approvedFixture = await reviewFixture(
    fileURLToPath(new URL('./fixture', import.meta.url)),
    '64cec8532b1ba6e492682a0868ded1591c8513773943707bed723726f60d317f',
  );
  const doScreenshot = createFixtureScreenshotCoordinator(runtime, { browserOptions });
  const receipts = [];
  for (const [scenarioId, viewport] of [
    ['fixture.home', 'desktop'],
    ['fixture.tasks', 'mobile'],
  ]) {
    const now = Date.now();
    const job = {
      schema: 1,
      jobId: randomUUID(),
      buildSha256: fixtureBuildSha256,
      scenarioId,
      viewport,
      issuedAtMs: now,
      expiresAtMs: now + 30_000,
    };
    const { receipt } = await doScreenshot(Buffer.from(JSON.stringify(job)));
    // No PNG bytes, arbitrary paths, environment or browser stderr leave this operator probe.
    receipts.push({ ok: true, chromiumSandbox: 'PID namespaces + Seccomp-BPF', ...receipt });
  }
  const reviewedReceipts = await captureReviewedFixture(approvedFixture, runtime, browserOptions);
  const resources = resourceProof();
  assert.ok(
    resources && resources.tasksMax === 256 && resources.taskRejections === 0 && resources.outOfMemory === 0,
    'Temporary unit resource ceiling was not verified',
  );
  for (const receipt of [...receipts, ...reviewedReceipts.map((item) => ({ ok: true, ...item }))])
    console.log(JSON.stringify(receipt));
  console.log(JSON.stringify({ ok: true, stage: 'complete', captures: 4, resources }));
}
main().catch((e) => {
  let resources;
  try {
    resources = resourceProof() ?? undefined;
  } catch {}
  console.log(
    JSON.stringify({
      ok: false,
      ...(resources && { resources }),
      stage: e?.stage ?? 'operator-isolation',
      code: e?.code ?? 'not-proven',
      ...(e?.cdpMethod && { method: e.cdpMethod }),
      ...(e?.cdpStatus && { status: e.cdpStatus }),
      ...(e?.cdpReason && { reason: e.cdpReason }),
      ...(e?.chromiumDiagnostic && { chromiumDiagnostic: e.chromiumDiagnostic }),
    }),
  );
  process.exitCode = 1;
});
