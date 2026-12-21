// Ответ трекера классифицируем отдельно от решения о повторе. После отправки записи
// транспорт не знает, успела ли удалённая сторона зафиксировать действие.
export function trackerFailureKind({ status, cause }) {
  if ((status >= 300 && status < 400) || cause.code === 'TRACKER_REDIRECT') return 'redirect';
  if (status === 401) return 'authentication';
  if (status === 403) return 'authorization';
  if (status === 407) return 'proxy';
  if (status === 429) return 'rate-limit';
  if (status >= 500) return 'server';
  if (status >= 400) return 'http';
  const code = cause.code ?? '';
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'dns';
  if (['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return 'connect-timeout';
  if (['TimeoutError', 'ABORT_ERR', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) return 'timeout';
  if (/^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_|EPROTO$)/.test(code))
    return 'tls';
  if (/^(ECONN|ENET|EHOST|UND_ERR_SOCKET)/.test(code)) return 'tcp';
  if (code === 'TRACKER_INVALID_RESPONSE') return 'invalid-response';
  return 'unknown';
}

export function validTrackerResponse(method, target, payload, out) {
  if (!out || typeof out !== 'object' || Array.isArray(out) || out.error || out.ok === false) return false;
  const start =
    method === 'POST' &&
    /\/tasks\/(\d+)\/start\/?$/.exec(decodeURIComponent(new URL(target).pathname).replace(/\/+/g, '/'));
  if (!start) return true;
  const body = payload ? JSON.parse(payload) : undefined;
  const task = out.task;
  return (
    task?.id === Number(start[1]) &&
    task.status === 'doing' &&
    (!body?.queueClaim ||
      (Number.isSafeInteger(body.queueClaim.generation) &&
        body.queueClaim.generation > 0 &&
        task.queueGeneration === body.queueClaim.generation))
  );
}
