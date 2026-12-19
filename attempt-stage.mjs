const phases = new Set(['initialization', 'git', 'tracker-read', 'tracker-claim', 'stand', 'model', 'artifact']);

// A signed response with a specific denial is different from the loss of a response.
// Unknown status, gateway error, request timeout, or cancellation do not prove rollback.
export function classifyAttemptStage(phase, network) {
  const stage = phases.has(phase) ? phase : 'unknown';
  const status = network?.status;
  const claimOutcomeUncertain =
    stage === 'tracker-claim' &&
    network?.operation === 'tracker POST' &&
    !(Number.isInteger(status) && [400, 401, 403, 404, 405, 409, 410, 422].includes(status));
  return { stage, ...(claimOutcomeUncertain && { claimOutcomeUncertain: true }) };
}
