import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';

// Только метки и конечные коды; содержимое провайдера никогда не попадает в SQLite.
export function physicalCall(db, id, lineage = {}, clock = () => performance.now()) {
  db.exec(`CREATE TABLE IF NOT EXISTS physical_call_observations (
    physicalCallId TEXT PRIMARY KEY, logicalRequestId TEXT, retryIndex INTEGER,
    dispatchMs REAL, headersMs REAL, firstByteMs REAL, firstEventMs REAL,
    firstVisibleTextMs REAL, firstTokenMs REAL, endMs REAL, termination TEXT, errorClass TEXT,
    lineageSource TEXT NOT NULL, dispatchEvidence TEXT, protocolCompletion TEXT,
    finishReason TEXT, deliveryOutcome TEXT, usageState TEXT NOT NULL DEFAULT 'unknown')`);
  const logical =
    typeof lineage.logicalRequestId === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(lineage.logicalRequestId)
      ? lineage.logicalRequestId
      : null;
  const retry =
    logical && Number.isSafeInteger(lineage.retryIndex) && lineage.retryIndex >= 0 ? lineage.retryIndex : null;
  db.prepare(
    `INSERT INTO physical_call_observations
    (physicalCallId,logicalRequestId,retryIndex,lineageSource) VALUES(?,?,?,?)`,
  ).run(id, logical, retry, logical && retry !== null ? 'caller' : 'unknown');
  const started = clock();
  const row = {
    dispatchMs: null,
    headersMs: null,
    firstByteMs: null,
    firstEventMs: null,
    firstVisibleTextMs: null,
    firstTokenMs: null,
    endMs: null,
    termination: null,
    errorClass: null,
    dispatchEvidence: null,
    protocolCompletion: null,
    finishReason: null,
    deliveryOutcome: null,
    usageState: 'unknown',
  };
  const update = db.prepare(`UPDATE physical_call_observations SET
    dispatchMs=?,headersMs=?,firstByteMs=?,firstEventMs=?,firstVisibleTextMs=?,firstTokenMs=?,
    endMs=?,termination=?,errorClass=?,dispatchEvidence=?,protocolCompletion=?,finishReason=?,
    deliveryOutcome=?,usageState=? WHERE physicalCallId=?`);
  const persist = () => update.run(...Object.values(row), id);
  const elapsed = () => Math.max(0, clock() - started);
  let decoder = new StringDecoder('utf8'),
    pending = '',
    invalid = false,
    sse = false,
    done = false,
    protocolError = false,
    recognized = false,
    initialText = true,
    nativeInvalid = false,
    nativeTerminal = false;
  const choices = new Set(),
    finished = new Set();
  const finishReasons = new Set();
  function value(data, at) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      invalid = true;
      return;
    }
    if (data.error) {
      protocolError = true;
      return;
    }
    if (!Array.isArray(data.choices)) {
      nativeInvalid = true;
      return;
    }
    recognized = true;
    row.firstEventMs ??= at;
    for (const choice of data.choices) {
      const index = choice?.index;
      if (!Number.isSafeInteger(index) || index < 0 || index > 127) {
        invalid = true;
        continue;
      }
      if (finished.has(index)) invalid = true;
      choices.add(index);
      if (
        ['content', 'reasoning_content'].some(
          (k) => typeof choice?.delta?.[k] === 'string' && choice.delta[k].length > 0,
        ) ||
        (typeof choice?.message?.content === 'string' && choice.message.content.length > 0)
      )
        row.firstTokenMs ??= at;
      // Reasoning и аргументы tools не являются видимым текстом.
      if (
        (typeof choice?.delta?.content === 'string' && choice.delta.content.length > 0) ||
        (typeof choice?.message?.content === 'string' && choice.message.content.length > 0)
      )
        row.firstVisibleTextMs ??= at;
      if (choice.finish_reason != null) {
        if (['stop', 'length', 'tool_calls', 'function_call', 'content_filter'].includes(choice.finish_reason)) {
          finished.add(index);
          finishReasons.add(choice.finish_reason);
        } else invalid = true;
      }
    }
  }
  function consume(text, at) {
    if (invalid) return;
    if (initialText && text.length) {
      text = text.replace(/^\uFEFF/, '');
      initialText = false;
    }
    pending += text;
    if (sse) {
      let match;
      while ((match = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
        if (match.index > 1048576) {
          invalid = true;
          break;
        }
        const frame = pending.slice(0, match.index);
        pending = pending.slice(match.index + match[0].length);
        const lines = frame.split(/\r\n|\n|\r/);
        if (
          lines.some(
            (l) => l && !l.startsWith('data:') && !l.startsWith(':') && !l.startsWith('id:') && l !== 'event: message',
          )
        )
          nativeInvalid = true;
        const data = lines
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data) continue;
        if (done) {
          invalid = true;
          break;
        }
        if (data.trim() === '[DONE]') {
          done = true;
          continue;
        }
        try {
          value(JSON.parse(data), at);
        } catch {
          invalid = true;
          break;
        }
      }
    }
    if (pending.length > 1048576) invalid = true;
    if (invalid) pending = '';
  }
  return {
    dispatch() {
      if (row.endMs !== null) return;
      row.dispatchMs ??= elapsed();
      row.dispatchEvidence = 'node-client-request-finish';
      persist();
    },
    headers(headers) {
      if (row.endMs !== null) return;
      row.headersMs ??= elapsed();
      if (!row.dispatchEvidence) row.dispatchEvidence = 'response-headers';
      const type = typeof headers?.get === 'function' ? headers.get('content-type') : headers?.['content-type'];
      sse = /^text\/event-stream(?:;|$)/i.test(type || '');
      persist();
    },
    chunk(bytes) {
      if (row.endMs !== null || !bytes?.length) return;
      const at = elapsed();
      const previous = [row.firstByteMs, row.firstEventMs, row.firstTokenMs, row.firstVisibleTextMs].join('/');
      row.firstByteMs ??= at;
      consume(decoder.write(Buffer.from(bytes)), at);
      if (previous !== [row.firstByteMs, row.firstEventMs, row.firstTokenMs, row.firstVisibleTextMs].join('/'))
        persist();
    },
    delivery(outcome) {
      if (row.deliveryOutcome !== null || !['complete', 'failed'].includes(outcome)) return;
      row.deliveryOutcome = outcome;
      persist();
    },
    end(termination = 'eof', errorClass = null, usageState = 'unknown') {
      if (row.endMs !== null) return;
      const at = elapsed();
      consume(decoder.end(), at);
      if (termination === 'eof' && !sse && !invalid) {
        try {
          value(JSON.parse(pending), at);
        } catch {
          invalid = true;
        }
      }
      row.endMs = at;
      row.termination = ['eof', 'network', 'timeout', 'cancelled'].includes(termination) ? termination : 'network';
      row.errorClass = ['network', 'timeout', 'cancelled', 'http', 'stream'].includes(errorClass) ? errorClass : null;
      row.protocolCompletion = protocolError
        ? 'error'
        : !recognized
          ? 'unknown'
          : termination === 'eof' &&
              !invalid &&
              (!sse || (done && !pending.trim())) &&
              choices.size > 0 &&
              [...choices].every((i) => finished.has(i))
            ? 'complete'
            : 'incomplete';
      // Separate native delivery acceptance from historical raw SSE telemetry:
      // some approved providers close cleanly after all choices finish without
      // sending [DONE]. Never accept malformed/truncated or error frames.
      nativeTerminal =
        termination === 'eof' &&
        !invalid &&
        !nativeInvalid &&
        !protocolError &&
        recognized &&
        choices.size > 0 &&
        [...choices].every((i) => finished.has(i)) &&
        (!sse || !pending.trim());
      row.finishReason = finishReasons.size === 1 ? [...finishReasons][0] : null;
      row.usageState = usageState === 'reported' ? 'reported' : 'unknown';
      persist();
      pending = '';
      decoder = null;
    },
    terminalFrameSeen() {
      return sse && (finished.size > 0 || done);
    },
    terminalEvidence() {
      return nativeTerminal;
    },
  };
}

export function physicalFailure(error) {
  const codes = [error?.name, error?.code, error?.cause?.name, error?.cause?.code];
  if (
    codes.some((code) =>
      [
        'TimeoutError',
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT',
      ].includes(code),
    )
  )
    return 'timeout';
  if (codes.some((code) => ['AbortError', 'ABORT_ERR'].includes(code))) return 'cancelled';
  return 'network';
}
