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
