import { isDeepStrictEqual as same } from 'node:util';
export const originTaskBudget = Object.freeze({ calls: 12, outputTokens: 15000 });
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), keys.split(',').sort());
const check = (v) => {
  if (!v) throw Error('Origin cumulative budget held');
};
export function priorOriginBudget(seed, records = []) {
  if (seed.origin === 'new-origin' || seed.origin === 'post-audit-new-origin')
    return { calls: 0, outputReserved: 0, carried: false };
  check(seed.origin === 'post-audit-successor');
  const matches = records.filter((p) => same(p.seed, seed));
  check(matches.length === 1);
  const predecessor = matches[0].proof.predecessor,
    b = predecessor?.budget;
  if (b) return { calls: b.usedCalls, outputReserved: b.usedOutputReserved, carried: true };
  // Older valid signed records could only follow no-dispatch (or no native
  // enrollment) closures. They never authorized a nonnull manager/PID.
  check(
    predecessor?.registrationOnly ||
      (predecessor?.retirement &&
        predecessor?.physical?.released === true &&
        predecessor.physical.managerInvocation === null &&
        predecessor.physical.pid === null),
  );
  return { calls: 0, outputReserved: 0, carried: false };
}
export function makeOriginBudget(seed, records, physical, ledger = null) {
  const prior = priorOriginBudget(seed, records),
    dispatched = physical?.managerInvocation != null;
  check(dispatched === Boolean(ledger));
  const b = {
    schema: 1,
    source: dispatched ? 'protected-model-ledger' : 'never-dispatched',
    priorCalls: prior.calls,
    priorOutputReserved: prior.outputReserved,
    attemptCalls: ledger?.calls ?? 0,
    attemptOutputReserved: ledger?.outputReserved ?? 0,
    physicalCalls: ledger?.physicalCalls ?? 0,
    unresolvedCalls: ledger?.unresolvedCalls ?? 0,
    ledgerIdentitySha256: ledger?.ledgerIdentitySha256 ?? null,
    modelIdentitySha256: ledger?.modelIdentitySha256 ?? null,
    usedCalls: prior.calls + (ledger?.calls ?? 0),
    usedOutputReserved: prior.outputReserved + (ledger?.outputReserved ?? 0),
    remainingCalls: originTaskBudget.calls - prior.calls - (ledger?.calls ?? 0),
    remainingOutputTokens: originTaskBudget.outputTokens - prior.outputReserved - (ledger?.outputReserved ?? 0),
  };
  validateOriginBudget(b, seed, records, physical);
  return b;
}
export function validateOriginBudget(b, seed, records, physical) {
  const prior = priorOriginBudget(seed, records),
    dispatched = physical?.managerInvocation != null;
  if (!b) {
    check(!dispatched && !prior.carried && prior.calls === 0 && prior.outputReserved === 0);
    return null;
  }
  check(
    exact(
      b,
      'schema,source,priorCalls,priorOutputReserved,attemptCalls,attemptOutputReserved,physicalCalls,unresolvedCalls,ledgerIdentitySha256,modelIdentitySha256,usedCalls,usedOutputReserved,remainingCalls,remainingOutputTokens',
    ) &&
      b.schema === 1 &&
      b.source === (dispatched ? 'protected-model-ledger' : 'never-dispatched') &&
      b.priorCalls === prior.calls &&
      b.priorOutputReserved === prior.outputReserved &&
      [
        b.attemptCalls,
        b.attemptOutputReserved,
        b.physicalCalls,
        b.unresolvedCalls,
        b.usedCalls,
        b.usedOutputReserved,
        b.remainingCalls,
        b.remainingOutputTokens,
      ].every(count) &&
      b.physicalCalls <= b.attemptCalls &&
      b.unresolvedCalls <= b.physicalCalls &&
      b.attemptOutputReserved <= 1250 * b.attemptCalls &&
      (dispatched
        ? hex(b.ledgerIdentitySha256) && hex(b.modelIdentitySha256)
        : b.ledgerIdentitySha256 === null &&
          b.modelIdentitySha256 === null &&
          b.attemptCalls === 0 &&
          b.attemptOutputReserved === 0 &&
          b.physicalCalls === 0 &&
          b.unresolvedCalls === 0) &&
      b.usedCalls === prior.calls + b.attemptCalls &&
      b.usedOutputReserved === prior.outputReserved + b.attemptOutputReserved &&
      b.remainingCalls === originTaskBudget.calls - b.usedCalls &&
      b.remainingOutputTokens === originTaskBudget.outputTokens - b.usedOutputReserved &&
      b.remainingCalls > 0 &&
      b.remainingOutputTokens > 0,
  );
  return b;
}
export function remainingOriginBudget(records, queueId) {
  const matches = records.filter((p) => p.seed.queueId === queueId);
  if (!matches.length) return null;
  check(matches.length === 1);
  const record = matches[0],
    predecessor = record.proof.predecessor,
    budget = predecessor?.budget;
  if (!budget) return null;
  const prior = predecessor.retirement ?? predecessor.registrationOnly?.finalEnvelope.record.candidate.request;
  check(prior && prior.generation + 1 === record.seed.generation && prior.queueId !== queueId);
  const closureSha256 =
    predecessor.receipt?.canonicalClosureReceiptSha256 ??
    predecessor.registrationOnly?.finalEnvelope.record.canonicalClosure?.canonicalClosureReceiptSha256;
  check(hex(closureSha256) && hex(record.seed.proofSha256));
  return {
    schema: 1,
    priorGeneration: prior.generation,
    priorQueueId: prior.queueId,
    closureSha256,
    proofSha256: record.seed.proofSha256,
    usedCalls: budget.usedCalls,
    outputReserved: budget.usedOutputReserved,
    remainingCalls: budget.remainingCalls,
    remainingOutputTokens: budget.remainingOutputTokens,
  };
}

// Static/legacy lanes have no protected dynamic retry budget. They must not
// admit a successor carrying an explicit remainder, even an explicit zero charge.
export function originBudgetMatches(records, queueId, retryBudget) {
  return same(retryBudget, remainingOriginBudget(records, queueId) ?? undefined);
}
