/**
 * Сетевые ошибки worker: операция, безопасный адрес, HTTP-статус, код причины и длительность.
 * Адрес без учётных данных и query: токены прокси и провайдера в журнал не попадают.
 */

/** Адрес без учётных данных, query и фрагмента — в журнал, отчёт и диагностику. */
export function safeEndpoint(url) {
  if (!url) return '';
  try {
    const parsed = new URL(String(url));
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/** Код причины сетевой ошибки (ECONNREFUSED, ENOTFOUND, CERT_HAS_EXPIRED): fetch прячет его в cause. */
export function causeCode(error) {
  const seen = new Set();
  let current = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (typeof current.code === 'string' && current.code) return current.code;
    if (current.name === 'TimeoutError') return 'TimeoutError';
    current = current.cause;
  }
  return null;
}

/**
 * Код из текста сообщения: провайдер шлёт «ENETUNREACH: …» без поля code. Список конечный, чтобы слово
 * «error» в произвольном тексте не сдало логическую ошибку за сетевую.
 */
const CODE_IN_TEXT =
  /\b(E(?:NETUNREACH|HOSTUNREACH|NETDOWN|CONNREFUSED|CONNRESET|CONNABORTED|NOTFOUND|TIMEDOUT|PROTO)|EAI_AGAIN|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))\b/;

export function codeFromText(message) {
  const match = CODE_IN_TEXT.exec(String(message ?? ''));
  return match ? match[1] : null;
}

/** Текст причины: у fetch это «fetch failed», у тела — сообщение провайдера. */
export function causeMessage(error) {
  const parts = [];
  const seen = new Set();
  let current = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (typeof current.message === 'string' && current.message.trim()) parts.push(current.message.trim());
    current = current.cause;
  }
  return [...new Set(parts)].join(' → ');
}

/** HTTP-статус из ошибки: у провайдера он в statusCode или data.statusCode. */
export function errorStatus(error) {
  const candidates = [error?.status, error?.statusCode, error?.data?.statusCode, error?.response?.status];
  for (const value of candidates) {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 100 && number <= 599) return number;
  }
  return null;
}

/**
 * Структурированная сетевая ошибка: операция, безопасный endpoint, HTTP-статус, код причины, длительность.
 * Один и тот же вид ошибки выглядит одинаково в журнале, в отчёте и в диагностике.
 */
export function networkFailure({
  operation,
  url = '',
  error = null,
  status = null,
  durationMs = null,
  at = Date.now(),
} = {}) {
  return {
    operation: String(operation ?? 'network'),
    endpoint: safeEndpoint(url),
    status: Number.isFinite(Number(status)) ? Number(status) : errorStatus(error),
    cause: { code: causeCode(error) ?? codeFromText(causeMessage(error)), message: causeMessage(error) },
    durationMs: Number.isFinite(Number(durationMs)) ? Math.round(Number(durationMs)) : null,
    at,
  };
}

/** Одна строка для журнала: операция, адрес, статус, код причины. */
export function failureText(failure) {
  if (!failure) return '';
  const parts = [failure.operation];
  if (failure.endpoint) parts.push(failure.endpoint);
  if (failure.status) parts.push(`HTTP ${failure.status}`);
  if (failure.cause?.code) parts.push(failure.cause.code);
  if (failure.cause?.message) parts.push(failure.cause.message);
  return parts.filter(Boolean).join(' · ');
}

/** Проверка связи: любой ответ по адресу (даже 4xx/5xx) — связь есть; DNS, таймаут, отказ — нет. */
export async function probeNetwork(url, { timeoutMs = 10000 } = {}) {
  if (!url) return true;
  try {
    await fetch(String(url), { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Безопасность автоповтора: до внешних действий агента любая ошибка повторяется новой попыткой
 * (сеть появится — worker дождётся; при сети — в лимите maxAttempts). После старта повторяют только
 * сетевой сбой, и не заново, а продолжением той же сессии: инструменты уже действовали вовне.
 */
export function retrySafety({ agentStarted = false, toolUsed = false, errorEvent = false, networkLike = false } = {}) {
  return {
    retryable: !agentStarted || (!!errorEvent && !toolUsed),
    resumeable: !!agentStarted && !!networkLike,
  };
}

/** Сеть или провайдер, а не логика агента: по такой ошибке повтор безопасен. */
export function isNetworkFailure(failure) {
  if (!failure) return false;
  if (failure.status && failure.status >= 500) return true;
  if (failure.status === 429) return true;
  const code = failure.cause?.code ?? codeFromText(failure.cause?.message) ?? '';
  if (/^UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)$/.test(code)) return true;
  if (/^(E[A-Z]+|CERT_|UNABLE_TO_VERIFY)/.test(code)) return true;
  if (code === 'TimeoutError') return true;
  const message = failure.cause?.message ?? '';
  return (
    /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|socket hang up|network|could not resolve|name resolution/i.test(
      message,
    ) ||
    /connection (?:timed out|refused|reset|closed)|operation timed out|failed to connect|couldn't connect|no route to host/i.test(
      message,
    )
  );
}
