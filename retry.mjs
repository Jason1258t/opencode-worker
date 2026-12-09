export function retryAfter(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(String(value)) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, Number.MAX_SAFE_INTEGER - now) : 0;
}
export function retryDelay(config, retries, providerDelay = 0, random = Math.random()) {
  const backoff = Math.min(config.retryMaxMs, config.retryBaseMs * 2 ** retries * (1 + random * 0.2));
  return Math.max(providerDelay, backoff);
}
