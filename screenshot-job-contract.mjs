// Validation only. This module does not open files, sockets, or a browser.
const MAX_JOB_MS = 60_000;
const HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const POLICY = Object.freeze({
  'fixture.home': '/',
  'fixture.tasks': '/tasks',
});
const VIEWPORTS = Object.freeze({
  desktop: Object.freeze({ width: 1440, height: 900 }),
  mobile: Object.freeze({ width: 390, height: 844 }),
});
const FIELDS = ['schema', 'jobId', 'buildSha256', 'scenarioId', 'viewport', 'issuedAtMs', 'expiresAtMs'];

function invalid() {
  // Do not echo user-supplied contents (paths, headers, tokens, etc.).
  return new TypeError('Invalid screenshot job');
}

/** Coordinator must authenticate submitter and authorize exact build/scenario independently. */
export function parseScreenshotJob(raw, nowMs) {
  if (!Buffer.isBuffer(raw) || !raw.length || raw.length > 1024 || !Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw invalid();
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw invalid();
  }
  if (
    !body ||
    Object.getPrototypeOf(body) !== Object.prototype ||
    Object.keys(body).length !== FIELDS.length ||
    !FIELDS.every((key) => Object.hasOwn(body, key)) ||
    body.schema !== 1 ||
    typeof body.jobId !== 'string' ||
    !UUID.test(body.jobId) ||
    typeof body.buildSha256 !== 'string' ||
    !HEX.test(body.buildSha256) ||
    typeof body.scenarioId !== 'string' ||
    !Object.hasOwn(POLICY, body.scenarioId) ||
    typeof body.viewport !== 'string' ||
    !Object.hasOwn(VIEWPORTS, body.viewport) ||
    !Number.isSafeInteger(body.issuedAtMs) ||
    !Number.isSafeInteger(body.expiresAtMs) ||
    body.issuedAtMs < 0 ||
    body.issuedAtMs > nowMs ||
    body.expiresAtMs <= nowMs ||
    body.expiresAtMs - body.issuedAtMs > MAX_JOB_MS
  ) {
    throw invalid();
  }
  // Strict canonical wire encoding prevents duplicate fields/ambiguous serializations.
  const canonical = JSON.stringify(Object.fromEntries(FIELDS.map((key) => [key, body[key]])));
  if (!raw.equals(Buffer.from(canonical))) throw invalid();
  return Object.freeze({ ...body, route: POLICY[body.scenarioId], dimensions: VIEWPORTS[body.viewport] });
}
