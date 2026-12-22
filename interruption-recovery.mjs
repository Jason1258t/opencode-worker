import fs from 'node:fs';
import path from 'node:path';
const safeReadTools = new Set(['read', 'glob', 'grep']);

export function createToolRecoveryEvidence() {
  const calls = new Map();
  let unverified = false;
  const cliCalls = new Set();
  return {
    observe(event) {
      if (event.k !== 'tool') return;
      if (typeof event.id !== 'string' || !event.id || !safeReadTools.has(event.name) || calls.size >= 256) {
        unverified = true;
        return;
      }
      const previous = calls.get(event.id);
      if (previous && previous.name !== event.name) unverified = true;
      if (previous?.status === 'completed' && event.status !== 'completed') unverified = true;
      calls.set(event.id, { name: event.name, status: event.status });
    },
    observeCli(callId) {
      if (typeof callId !== 'string' || !callId || cliCalls.size >= 256) unverified = true;
      else cliCalls.add(callId);
    },
    completedReadOnly() {
      return (
        !unverified &&
        calls.size > 0 &&
        [...calls.values()].every((call) => call.status === 'completed') &&
        [...cliCalls].every((id) => [...calls.keys()].filter((key) => key.endsWith(':tool:' + id)).length === 1)
      );
    },
  };
}

/** A runtime interruption is not permission to replay externally visible actions. */
export function safeStreamRecovery(task, attempt, result) {
  const identity = result?.provenance;
  return Boolean(
    attempt?.provider === 'nvidia' &&
    typeof attempt.model === 'string' &&
    attempt.model.startsWith('nvidia/') &&
    !attempt.pilot &&
    !attempt.ordinaryAdmission &&
    !task.cancelRequested &&
    !task.attempts.some((previous) => previous.recovery?.note === 'verified-stream') &&
    result?.ok === false &&
    result.resumeable === true &&
    result.agentStarted === true &&
    (result.toolUsed === false || (result.toolUsed === true && result.completedReadOnlyTools === true)) &&
    typeof result.sessionId === 'string' &&
    result.sessionId.length > 0 &&
    identity?.queueId === task.id &&
    identity?.attemptNumber === attempt.number &&
    identity?.rootSessionId === result.sessionId,
  );
}

// До первого внешнего действия разрешаем только одно подтверждённое прерывание.
// Пропуск в журнале или неизвестная фаза инструмента снимают разрешение.
const memoryReplayVersions = new Map([
  ['created', 1],
  ['agent.selected', 1],
  ['model.selected', 1],
  ['inbox.enqueued', 1],
  ['inbox.delivered', 1],
  ['execution.started', 1],
  ['execution.interrupted', 1],
  ['instructions.updated', 2],
  ['step.started', 1],
  ['step.streamed', 1],
  ['step.ended', 1],
  ['step.failed', 1],
  ['text.started', 1],
  ['text.ended', 1],
  ['reasoning.started', 1],
  ['reasoning.ended', 1],
  ['tool.input.started', 1],
  ['tool.input.ended', 1],
  ['tool.called', 1],
  ['tool.success', 2],
]);

export function memoryReplay(sessionId) {
  let seq = -1,
    synced = false,
    started = false,
    interrupted = false,
    valid = true;
  const calls = new Map();
  return {
    accept(event) {
      const { type: raw, data, durable } = event ?? {};
      if (raw === 'log.synced') {
        if (
          !valid ||
          synced ||
          seq < 0 ||
          event.aggregateID !== sessionId ||
          !Number.isSafeInteger(event.seq) ||
          event.seq !== seq
        )
          valid = false;
        synced = true;
        return;
      }
      const type = typeof raw === 'string' ? raw.replace(/^session\./, '') : null;
      if (
        !valid ||
        synced ||
        durable?.aggregateID !== sessionId ||
        !memoryReplayVersions.has(type) ||
        durable.version !== memoryReplayVersions.get(type) ||
        data?.sessionID !== sessionId ||
        typeof type !== 'string' ||
        durable?.seq !== ++seq ||
        data.metadata?.sessionID
      ) {
        valid = false;
        return;
      }
      if (type === 'execution.started') {
        if (started) valid = false;
        started = true;
      } else if (type === 'execution.interrupted') {
        if (!started || interrupted) valid = false;
        interrupted = true;
      } else if (type.startsWith('execution.')) valid = false;
      if (!type.startsWith('tool.')) return;
      const id = data.id,
        phase = calls.get(id)?.phase;
      if (phase && data.name != null && calls.get(id).name !== data.name) valid = false;
      if (!started || interrupted || typeof id !== 'string' || !id || calls.size > 256) valid = false;
      else if (type === 'tool.input.started' && !phase && safeReadTools.has(data.name))
        calls.set(id, { phase: 'input', name: data.name });
      else if (phase === 'input' && type === 'tool.input.ended') return;
      else if (phase === 'input' && type === 'tool.called') calls.get(id).phase = 'running';
      else if (phase === 'running' && type === 'tool.success') calls.get(id).phase = 'done';
      else valid = false;
    },
    complete: () => valid && synced && interrupted && [...calls.values()].every((value) => value.phase === 'done'),
  };
}

export function watchMemoryStop(dir, nativeSession) {
  // Кооперативное прерывание ограничено временем ожидания контроллера.
  // Без его запроса результат попытки остаётся обычным.
  const requestFile = path.join(dir, 'memory-stop.request');
  let stopping = null;
  const observeStop = () => {
    if (stopping) return;
    try {
      const stat = fs.lstatSync(requestFile, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size !== 32) return;
      const nonce = fs.readFileSync(requestFile, 'utf8');
      if (!/^[a-f0-9]{32}$/.test(nonce)) return;
      stopping = nativeSession.interruptForMemory().then(
        (ok) => (ok ? nonce : null),
        () => null,
      );
    } catch {
      /* Нет подтверждения — нет продолжения. */
    }
  };
  const timer = setInterval(observeStop, 250);
  timer.unref();
  return {
    close() {
      clearInterval(timer);
      return stopping;
    },
  };
}
