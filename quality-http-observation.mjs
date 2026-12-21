/** Контракт доверенного non-stream HTTP-наблюдения: никакой сети и исполнения output. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const QUALITY_HTTP_OBSERVATION = Object.freeze({
  version: 'ocw-http-observation-v1',
  decoderHash: createHash('sha256')
    .update(readFileSync(new URL(import.meta.url)))
    .digest('hex'),
  dispatchBoundary: 'node-client-request-finish',
  maxBodyBytes: 32768,
});

/** Transport передаёт только наблюдённые bytes/status/termination. Производные поля создаёт приложение. */
export function decodeQualityHttpObservation(input) {
  if (
    !input ||
    Object.keys(input).some((k) => !['termination', 'httpStatus', 'wireBody'].includes(k)) ||
    !['eof', 'timeout', 'cancelled', 'network', 'oversize'].includes(input.termination) ||
    !Buffer.isBuffer(input.wireBody) ||
    input.wireBody.length > QUALITY_HTTP_OBSERVATION.maxBodyBytes ||
    !(
      input.httpStatus === null ||
      (Number.isInteger(input.httpStatus) && input.httpStatus >= 200 && input.httpStatus <= 599)
    ) ||
    (input.httpStatus === null && (input.termination === 'eof' || input.wireBody.length))
  )
    throw new TypeError('Неверное доверенное HTTP-наблюдение');
  const { termination, httpStatus } = input;
  const wireBody = Buffer.from(input.wireBody);
  const result = {
    termination,
    httpStatus,
    wireBody,
    bodyComplete: termination === 'eof',
    actualModel: null,
    actualModelSource: 'unknown',
    output: undefined,
    outcome: 'failed',
    errorClass: 'unknown',
    reasonCode: termination,
  };
  if (termination !== 'eof') {
    if (termination === 'cancelled') result.outcome = 'cancelled';
    if (['timeout', 'network', 'cancelled'].includes(termination)) result.errorClass = termination;
    return result;
  }
  if (httpStatus !== 200) {
    result.reasonCode = 'http-status';
    result.errorClass = httpStatus === 429 ? 'rate-limit' : httpStatus >= 500 ? 'server' : 'unknown';
    return result;
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(wireBody));
  } catch {
    result.reasonCode = 'invalid-envelope';
    return result;
  }
  const output = parsed?.choices?.[0]?.message?.content;
  result.outcome = 'completed';
  result.errorClass = null;
  result.reasonCode = typeof output === 'string' ? null : 'missing-output';
  result.output = typeof output === 'string' ? output : undefined;
  if (
    typeof parsed?.model === 'string' &&
    parsed.model.length > 0 &&
    parsed.model.length <= 512 &&
    !/[\r\n]/.test(parsed.model)
  ) {
    result.actualModel = parsed.model;
    result.actualModelSource = 'response-body-reported';
  }
  return result;
}
