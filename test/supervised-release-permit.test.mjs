import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { validateVerifiedClosureReceipt, closurePurposeAllowsKind } from '../supervised-release-permit.mjs';
import { dispatchScopeHash, releaseSnapshot } from '../supervised-broker.mjs';
const key = generateKeyPairSync('ed25519').publicKey;
const der = key.export({ format: 'der', type: 'spki' });
const id = 'a'.repeat(32),
  boot = randomUUID(),
  completionId = randomUUID();
const e = {
  admission: { id, project: 'example', devId: 1, generation: 1, attempt: 1, version: 1, expiresAt: 1 },
  ref: 'tfc:pack/example:1',
  devId: 1,
  request: {
    queueId: randomUUID(),
    generation: 1,
    attempt: 1,
    project: 'example',
    expectedRev: 1,
    claimIdentity: randomUUID(),
    executorId: 'main',
    profileId: 'example',
    branch: 'fixture/example',
    invocation: randomUUID(),
    note: 'Аудит',
  },
  controllerUid: 1001,
  runnerUid: 1002,
  witnessUid: 1003,
  witnessReadGid: 1100,
  supervisorControlGid: 1200,
  unitSha256: 'b'.repeat(64),
  unitCommandSha256: 'c'.repeat(64),
  supervisorControlPublicKey: key.export({ format: 'pem', type: 'spki' }),
  taskServiceOrigin: 'https://task.example',
  taskServiceStateVersion: 7,
};
const receipt = {
  schema: 1,
  protocol: 'task-authority/v1',
  kind: 'stopped',
  taskRef: e.ref,
  taskId: 1,
  verifiedRequest: e.request,
  stateVersion: 7,
  completionId,
  controllerSpkiDerBase64: der.toString('base64'),
  controllerSpkiSha256: createHash('sha256').update(der).digest('hex'),
  closureProofSha256: 'd'.repeat(64),
  canonicalClosureReceiptSha256: 'e'.repeat(64),
};
test('closure receipt binds exact completion, kind, task, full request, state version and controller', () => {
  assert.deepEqual(validateVerifiedClosureReceipt(receipt, e, 'stopped', completionId), receipt);
  assert.deepEqual(
    validateVerifiedClosureReceipt({ ...receipt, kind: 'terminal' }, e, 'terminal', completionId).kind,
    'terminal',
  );
  for (const patch of [
    { schema: 2 },
    { protocol: 'other' },
    { kind: 'consumed' },
    { taskRef: 'other' },
    { taskId: 2 },
    { taskId: '1' },
    { verifiedRequest: { ...e.request, note: 'Другой' } },
    { stateVersion: 8 },
    { completionId: randomUUID() },
    { controllerSpkiDerBase64: der.toString('base64') + '=' },
    { controllerSpkiSha256: 'f'.repeat(64) },
    { closureProofSha256: 'bad' },
    { canonicalClosureReceiptSha256: 'bad' },
    { extra: true },
  ])
    assert.throws(() => validateVerifiedClosureReceipt({ ...receipt, ...patch }, e, 'stopped', completionId));
  for (const kind of ['consumed', undefined])
    assert.throws(() => validateVerifiedClosureReceipt(receipt, e, kind, completionId));
  assert.throws(() => validateVerifiedClosureReceipt(receipt, e, 'stopped', 'not-uuid'));
  const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
  assert.throws(() =>
    validateVerifiedClosureReceipt(
      {
        ...receipt,
        controllerSpkiDerBase64: other.toString('base64'),
        controllerSpkiSha256: createHash('sha256').update(other).digest('hex'),
      },
      e,
      'stopped',
      completionId,
    ),
  );
});
// Это только offline snapshot валидатора: не новая схема ledger и не kernel evidence.
function fixture() {
  const rows = {
    profile: { scopeHash: dispatchScopeHash(e) },
    saved: { id, scope: JSON.stringify(e), boot, state: 'reserved', manager: null, pid: null, stop_ack: 0 },
    lane: { id },
    grant: { claim: e.request.claimIdentity, invocation: e.request.invocation, owner: id },
    journal: { n: 0 },
  };
  const db = {
    prepare(sql) {
      const name = sql.includes('broker_profile')
        ? 'profile'
        : sql.includes('broker_dispatch')
          ? 'saved'
          : sql.includes('broker_lane')
            ? 'lane'
            : sql.includes('broker_grant')
              ? 'grant'
              : sql.includes('broker_journal')
                ? 'journal'
                : assert.fail('Неожиданный SQL');
      return {
        get() {
          return rows[name];
        },
      };
    },
  };
  return { rows, db };
}
test('mechanical release snapshot retains expired held history but rejects missing permanent identity', () => {
  const { db } = fixture();
  assert.equal(releaseSnapshot(db, e, id, boot).purpose, 'unused-revocation');
  for (const mutate of [
    (r) => (r.profile.scopeHash = 'f'.repeat(64)),
    (r) => (r.saved.scope = '{}'),
    (r) => (r.saved.boot = randomUUID()),
    (r) => (r.saved.state = 'dispatch-unknown'),
    (r) => (r.saved.manager = 'f'.repeat(32)),
    (r) => (r.saved.pid = '2'),
    (r) => (r.saved.stop_ack = 1),
    (r) => (r.lane.id = 'b'.repeat(32)),
    (r) => (r.grant.owner = 'b'.repeat(32)),
    (r) => (r.grant.claim = randomUUID()),
    (r) => (r.grant.invocation = randomUUID()),
    (r) => (r.journal.n = 1),
  ]) {
    const { db, rows } = fixture();
    mutate(rows);
    assert.throws(() => releaseSnapshot(db, e, id, boot));
  }
  assert.throws(() => releaseSnapshot(db, e, id, randomUUID()));
});
test('known drained-held permits natural retained identity, never unknown/released/partial identity', () => {
  for (const stop_ack of [0, 1]) {
    const { db, rows } = fixture();
    Object.assign(rows.saved, { state: 'drained-held', manager: 'f'.repeat(32), pid: '123', stop_ack });
    assert.equal(releaseSnapshot(db, e, id, boot).purpose, 'terminal-or-revocation');
    for (const patch of [
      { state: 'released' },
      { state: 'stop-acked' },
      { manager: null },
      { pid: null },
      { pid: '0' },
      { stop_ack: 2 },
    ]) {
      const saved = { ...rows.saved };
      Object.assign(rows.saved, patch);
      assert.throws(() => releaseSnapshot(db, e, id, boot));
      rows.saved = saved;
    }
  }
});

test('Отмена до consume привязана к исходному invocation и не заменяет stopped', () => {
  const unused = { ...receipt, kind: 'unused', completionId: e.request.invocation };
  assert.deepEqual(validateVerifiedClosureReceipt(unused, e, 'unused', e.request.invocation), unused);
  assert.throws(() => validateVerifiedClosureReceipt({ ...unused, completionId }, e, 'unused', completionId));
  assert.throws(() => validateVerifiedClosureReceipt(unused, e, 'stopped', e.request.invocation));
});

test('never-admitted receipt is engineering-only and binds exact original invocation, not fabricated start', () => {
  const engineering = { ...e, request: { ...e.request, profileId: 'bounded-engineering-v1' } };
  const proof = {
    ...receipt,
    kind: 'never-admitted',
    verifiedRequest: engineering.request,
    completionId: e.request.invocation,
  };
  assert.deepEqual(validateVerifiedClosureReceipt(proof, engineering, 'never-admitted', e.request.invocation), proof);
  assert.throws(() =>
    validateVerifiedClosureReceipt({ ...proof, completionId }, engineering, 'never-admitted', completionId),
  );
  assert.throws(() =>
    validateVerifiedClosureReceipt({ ...proof, verifiedRequest: e.request }, e, 'never-admitted', e.request.invocation),
  );
  assert.throws(() =>
    validateVerifiedClosureReceipt(
      { ...proof, verifiedRequest: { ...engineering.request, claimIdentity: randomUUID() } },
      engineering,
      'never-admitted',
      e.request.invocation,
    ),
  );
});

test('never-reserved withdrawal purpose cannot authorize ordinary physical release or stopped completion', () => {
  assert.equal(closurePurposeAllowsKind('never-reserved-withdrawal', 'never-admitted'), true);
  for (const kind of ['stopped', 'terminal', 'unused', 'consumed'])
    assert.equal(closurePurposeAllowsKind('never-reserved-withdrawal', kind), false);
  assert.equal(closurePurposeAllowsKind('unknown', 'never-admitted'), false);
  assert.equal(closurePurposeAllowsKind('unused-revocation', 'never-admitted'), true);
  assert.equal(closurePurposeAllowsKind('terminal-or-revocation', 'never-admitted'), false);
});
