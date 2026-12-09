/** Видимый префикс потока: незаконченные секреты остаются только в ограниченном приватном буфере. */
const MARKERS = ['nvapi-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'];

export function redactStream(text, redact, secrets = [], complete = false) {
  if (complete) return redact(text);
  let end = text.length;
  const pendingToken = /(?:nvapi-|gh[pousr]_)[A-Za-z0-9_-]*$/.exec(text);
  if (pendingToken) end = Math.min(end, pendingToken.index);
  const forms = [
    ...new Set([
      ...MARKERS,
      ...secrets
        .filter((s) => typeof s === 'string' && s.length >= 1)
        .flatMap((s) => [s, JSON.stringify(s).slice(1, -1)]),
    ]),
  ];
  for (const secret of forms) {
    const from = Math.max(0, text.length - secret.length + 1);
    for (let at = text.indexOf(secret[0], from); at >= 0; at = text.indexOf(secret[0], at + 1)) {
      if (secret.startsWith(text.slice(at))) {
        end = Math.min(end, at);
        break;
      }
    }
  }
  // Граница другого частичного секрета могла пройти внутри уже полного: не публикуем и его префикс.
  let previous;
  do {
    previous = end;
    for (const secret of forms) {
      const at = text.lastIndexOf(secret, end - 1);
      if (at >= 0 && at < end && at + secret.length > end) end = at;
    }
  } while (end < previous);
  return redact(text.slice(0, end));
}
