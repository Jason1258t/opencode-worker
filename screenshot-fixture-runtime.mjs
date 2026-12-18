import { createHash } from 'node:crypto';
import { renderBuiltInScreenshot } from './browser-preflight.mjs';
import { parseScreenshotJob } from './screenshot-job-contract.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
// Fingerprint the compiled-in renderer and identifier, not a caller-supplied artifact.
export const fixtureBuildSha256 = sha256('ocw-builtin-screenshot-v1\0' + renderBuiltInScreenshot.toString());

/**
 * In-process coordinator prototype: only trusted caller code can create/use it.
 * A production coordinator must authorize submitters, persist receipts, and enforce OS network denial.
 */
export function createFixtureScreenshotCoordinator(runtime, { clock = Date.now, browserOptions } = {}) {
  const used = new Map();
  let active = false;
  return async (wire) => {
    const now = clock();
    const job = parseScreenshotJob(wire, now);
    for (const [id, expiry] of used) if (expiry <= now) used.delete(id);
    if (job.buildSha256 !== fixtureBuildSha256) throw new Error('Unapproved fixture build');
    if (active || used.has(job.jobId) || used.size >= 64) throw new Error('Screenshot job unavailable');
    used.set(job.jobId, job.expiresAtMs);
    active = true;
    try {
      const remaining = Math.min(15_000, job.expiresAtMs - now);
      const { png, metadata } = await renderBuiltInScreenshot(
        runtime,
        { ...browserOptions, timeoutMs: remaining },
        job.scenarioId,
        job.viewport,
      );
      if (clock() >= job.expiresAtMs) throw new Error('Screenshot job expired');
      return {
        png,
        receipt: Object.freeze({
          schema: 1,
          jobId: job.jobId,
          buildSha256: job.buildSha256,
          scenarioId: job.scenarioId,
          viewport: job.viewport,
          pngSha256: sha256(png),
          bytes: png.length,
          width: metadata.width,
          height: metadata.height,
        }),
      };
    } finally {
      active = false;
    }
  };
}
