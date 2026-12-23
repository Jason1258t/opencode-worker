import assert from 'node:assert/strict';
import { createHash, randomUUID, sign } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
const hash = (x) => createHash('sha256').update(x).digest('hex');
export async function driveActualServerEngineering({
  driverPath,
  id,
  ref,
  r,
  receipt,
  artifact,
  effect,
  criterion,
  source,
  directCall,
  readFence,
  roleKeys,
  roles,
}) {
  const { driveEngineeringSuccess } = await import(pathToFileURL(driverPath));
  const { canonicalEngineeringJson, poolSha256 } = await import(
    pathToFileURL(join(dirname(driverPath), '../src/common/index.mjs'))
  );
  const input = {
    project: r.project,
    repository: r.engineeringScope.repository,
    policySha256: r.engineeringScope.scopeSha256,
    checks: r.engineeringScope.checks ?? [{ id: 'fixture', argv: ['node', '--test', 'test.mjs'] }],
  };
  const ctx = {
    e: { devId: id, ref },
    r,
    slot: { scopeHash: r.engineeringScope.scopeSha256, id: hash(r.invocation).slice(0, 32) },
    candidate: { input },
    pins: { pairScope: Array(14).fill(null) },
  };
  ctx.pins.pairScope[13] = criterion;
  const policy = {
    schema: 1,
    enabled: true,
    projects: [
      {
        project: input.project,
        repository: input.repository,
        policySha256: input.policySha256,
        checksSha256: poolSha256(canonicalEngineeringJson(input.checks)),
        criterionSha256: poolSha256(criterion),
      },
    ],
  };
  const observed = { managerInvocation: hash(r.claimIdentity).slice(0, 32), boot: randomUUID(), saved: { pid: 123 } };
  const storage = new Map(),
    calls = [];
  let completion = null,
    scope;
  const makeScope = () => {
    if (!scope) {
      const issuedAt = Date.now();
      scope = {
        protocol: 'ordinary-engineering-check-v1',
        receipt,
        invocation: r.invocation,
        reportId: io.get('lifecycle', 'report-receipt.json').reportId,
        commit: source,
        artifact: hash(JSON.stringify(artifact)),
        num: 1,
        criterion,
        engineeringScope: r.engineeringScope,
        effect,
        issuedAt,
        validUntil: issuedAt + 90000,
      };
    }
    return scope;
  };
  const makeTicket = (s) => ({
    scope: s,
    signature: sign(null, Buffer.from(JSON.stringify(s)), roleKeys.effectAuthority.privateKey).toString('base64'),
    operatorSignature: sign(
      null,
      Buffer.from(JSON.stringify(['ordinary-operator-v1', roles.operator.id, roles.controller.id, r.branch, s])),
      roleKeys.operator.privateKey,
    ).toString('base64'),
  });
  const io = {
    has: (area, name) => storage.has(area + '/' + name),
    get: (area, name) => storage.get(area + '/' + name),
    put: (area, name, value) => {
      const key = area + '/' + name;
      if (storage.has(key)) assert.deepEqual(storage.get(key), value);
      else storage.set(key, value);
      return value;
    },
    hold: (reason) => {
      throw Error('Driver unexpectedly held: ' + reason);
    },
    collect: async () => {
      calls.push('collect');
      io.put('operator', 'artifact.json', {
        action: 'collect',
        scopeHash: ctx.slot.scopeHash,
        invocation: observed.managerInvocation,
        boot: observed.boot,
        pid: observed.saved.pid,
        artifact,
      });
    },
    unit: async (role) => {
      calls.push(role);
      if (role === 'engineering-prepare')
        return { semanticReceipt: { verified: true }, effect, checkScope: makeScope() };
      if (role === 'review-approve') {
        const t = makeTicket(makeScope());
        return { scope: t.scope, operatorSignature: t.operatorSignature };
      }
      if (role === 'engineering-execute') return { state: 'verified', receipt: { record: { effect } } };
      if (role === 'review-check') return makeTicket(makeScope());
      if (role === 'review-witness') return { verified: true };
      throw Error('Unexpected root fixture role ' + role);
    },
    readFence: async () => {
      calls.push('fence');
      return readFence();
    },
    effect: async () => {
      calls.push('effect');
      io.put('operator', 'effect.json', { verified: true });
    },
    completion: () => completion,
  };
  const post = async (actualRef, operation, body) => {
    assert.equal(actualRef, ref);
    calls.push(operation);
    const response = await directCall(actualRef, operation, body);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const run = () => driveEngineeringSuccess(ctx, observed, { post, policy, io });
  assert.deepEqual(await run(), { state: 'waiting-controller-seal' });
  const report = io.get('lifecycle', 'report-receipt.json'),
    intent = io.get('lifecycle', 'report-intent.json');
  assert.equal(report.reportId, scope.reportId);
  assert.equal(report.artifact, scope.artifact);
  assert.deepEqual(calls, [
    'collect',
    'reconciliation-report',
    'engineering-prepare',
    'review-approve',
    'engineering-execute',
    'review-check',
    'reconciliation-check-signed',
    'fence',
    'effect',
  ]);
  return {
    completionId: intent.completionId,
    reportId: report.reportId,
    scope,
    report,
    async seal(binding) {
      completion = binding;
      assert.deepEqual(await run(), { state: 'waiting-canonical-terminal' });
      assert.deepEqual(await run(), { state: 'waiting-canonical-terminal' });
      assert.equal(calls.filter((x) => x === 'review-witness').length, 1);
      assert.equal(calls.length, 10);
    },
  };
}
