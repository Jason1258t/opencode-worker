// A cumulative budget is admitted only from a separately verified signed origin.
// This validator does not by itself establish the origin or retirement authority.
export function validEngineeringRetryBudget(v, generation, queueId) {
  const keys = [
    'schema',
    'priorGeneration',
    'priorQueueId',
    'closureSha256',
    'proofSha256',
    'usedCalls',
    'outputReserved',
    'remainingCalls',
    'remainingOutputTokens',
  ];
  return (
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k)) &&
    v.schema === 1 &&
    Number.isSafeInteger(v.priorGeneration) &&
    v.priorGeneration > 0 &&
    (generation === undefined || v.priorGeneration === generation - 1) &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.priorQueueId) &&
    (queueId === undefined || queueId !== v.priorQueueId) &&
    [v.closureSha256, v.proofSha256].every((x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)) &&
    [v.usedCalls, v.outputReserved, v.remainingCalls, v.remainingOutputTokens].every(Number.isSafeInteger) &&
    v.usedCalls >= 0 &&
    v.outputReserved >= v.usedCalls &&
    v.remainingCalls > 0 &&
    v.remainingOutputTokens > 0 &&
    v.usedCalls + v.remainingCalls === 12 &&
    v.outputReserved + v.remainingOutputTokens === 15000 &&
    v.outputReserved <= v.usedCalls * 1250
  );
}
