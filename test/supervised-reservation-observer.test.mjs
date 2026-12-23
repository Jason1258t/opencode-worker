import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import test from 'node:test';
import { dispatchScopeHash } from '../supervised-broker.mjs';
import {
  reservationSnapshot,
  validateReservationRequest,
  validateReservationResponse,
  validateReleaseResponse,
  validateTerminalResponse,
} from '../supervised-reservation-observer.mjs';
const id = 'a'.repeat(32),
  boot = '00000000-0000-4000-8000-000000000001';
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const e = {
    admission: { id, project: 'example', devId: 1, generation: 1, attempt: 1, version: 1, expiresAt: 20000 },
    ref: 'tfc:native/example:1',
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
    },
    controllerUid: 1001,
    runnerUid: 1002,
    witnessUid: 1003,
    witnessReadGid: 1100,
    supervisorControlGid: 1200,
    unitSha256: 'b'.repeat(64),
    unitCommandSha256: 'c'.repeat(64),
    supervisorControlPublicKey: generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }),
  };
  db.exec(
    'CREATE TABLE broker_profile(id TEXT,scopeHash TEXT);CREATE TABLE broker_dispatch(id TEXT,scope TEXT,boot TEXT,state TEXT,manager TEXT,pid TEXT,stop_ack INTEGER);CREATE TABLE broker_lane(runner INTEGER,id TEXT);CREATE TABLE broker_grant(claim TEXT,invocation TEXT,owner TEXT);CREATE TABLE broker_mode(id TEXT,value TEXT);',
  );
  db.prepare('INSERT INTO broker_profile VALUES (?,?)').run(id, dispatchScopeHash(e));
  db.prepare("INSERT INTO broker_dispatch VALUES (?,?,?,'reserved',NULL,NULL,0)").run(id, JSON.stringify(e), boot);
  db.prepare('INSERT INTO broker_lane VALUES (?,?)').run(e.runnerUid, id);
  db.prepare('INSERT INTO broker_grant VALUES (?,?,?)').run(e.request.claimIdentity, e.request.invocation, id);
  db.prepare("INSERT INTO broker_mode VALUES (?,'normal')").run(id);
  return { db, e };
}
test('reservation snapshot is read-only and carries only mechanical bound facts', (t) => {
  const { db, e } = fixture(t);
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  const frame = reservationSnapshot(db, e, id, boot, 10000);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
  assert.equal(frame.state, 'reserved');
  assert.deepEqual(frame.binding, e.request);
  assert.deepEqual(Object.keys(frame).sort(), ['binding', 'boot', 'mode', 'owner', 'runnerUid', 'scopeHash', 'state']);
});
test('released, unknown, hold, stale boot, grant/lane/profile mismatch never become positive', (t) => {
  const { db, e } = fixture(t);
  for (const statement of [
    "UPDATE broker_dispatch SET state='released'",
    "UPDATE broker_dispatch SET state='dispatch-unknown'",
    "UPDATE broker_mode SET value='hold'",
    "UPDATE broker_lane SET id='other'",
    "UPDATE broker_grant SET invocation='other'",
    "UPDATE broker_profile SET scopeHash='other'",
    "UPDATE broker_dispatch SET manager='other'",
    'UPDATE broker_dispatch SET stop_ack=1',
  ]) {
    db.exec('SAVEPOINT negative');
    db.exec(statement);
    assert.throws(() => reservationSnapshot(db, e, id, boot, 10000));
    db.exec('ROLLBACK TO negative;RELEASE negative');
  }
  assert.throws(() => reservationSnapshot(db, e, id, randomUUID(), 10000));
  assert.throws(() => reservationSnapshot(db, e, id, boot, 20000));
});
test('exact nonce protocol and scope/boot response binding reject cached or altered frames', (t) => {
  const { db, e } = fixture(t);
  const nonce = randomUUID(),
    request = { protocol: 'ocw-root-reservation/v1', id, nonce, op: 'read-reservation' };
  assert.deepEqual(validateReservationRequest(request, id), request);
  for (const patch of [{ extra: true }, { nonce: 'bad' }, { op: 'start' }, { id: 'b'.repeat(32) }])
    assert.throws(() => validateReservationRequest({ ...request, ...patch }, id));
  const response = { protocol: request.protocol, id, nonce, frame: reservationSnapshot(db, e, id, boot, 10000) };
  assert.deepEqual(validateReservationResponse(response, e, id, nonce, boot), response.frame);
  assert.throws(() => validateReservationResponse(response, e, id, randomUUID(), boot));
  assert.throws(() => validateReservationResponse(response, e, id, nonce, randomUUID()));
  assert.throws(() =>
    validateReservationResponse({ ...response, frame: { ...response.frame, state: 'released' } }, e, id, nonce, boot),
  );
});

test('read-release protocol is additive; exact ten-field facts bind scope/boot/nonce without expiry', (t) => {
  const { e } = fixture(t),
    nonce = randomUUID();
  const request = { protocol: 'ocw-root-reservation/v1', id, nonce, op: 'read-release' };
  assert.deepEqual(validateReservationRequest(request, id), request);
  for (const patch of [{ op: 'release' }, { op: 'inspect' }, { unit: 'other' }, { nonce: 1 }])
    assert.throws(() => validateReservationRequest({ ...request, ...patch }, id));
  const frame = {
    scopeHash: dispatchScopeHash(e),
    boot,
    owner: id,
    runnerUid: e.runnerUid,
    binding: e.request,
    managerInvocation: null,
    pid: null,
    state: 'reserved',
    purpose: 'unused-revocation',
    stopAck: 0,
  };
  const response = { protocol: request.protocol, id, nonce, frame };
  assert.deepEqual(validateReleaseResponse(response, e, id, nonce, boot), frame);
  assert.equal(Object.keys(frame).length, 10);
  const extended = { ...response, frame: { ...frame, mode: 'hold', cancellation: 'marked' } };
  assert.deepEqual(validateTerminalResponse(extended, e, id, nonce, boot), extended.frame);
  for (const patch of [{ mode: 'unknown' }, { cancellation: 'none' }, { mode: undefined }])
    assert.throws(() =>
      validateTerminalResponse({ ...extended, frame: { ...extended.frame, ...patch } }, e, id, nonce, boot),
    );
  for (const patch of [
    { scopeHash: 'f'.repeat(64) },
    { boot: randomUUID() },
    { owner: 'other' },
    { runnerUid: e.controllerUid },
    { binding: { ...e.request, attempt: 2 } },
    { state: 'dispatch-unknown' },
    { state: 'released' },
    { purpose: 'consume' },
    { managerInvocation: 'f'.repeat(32) },
    { pid: '1' },
    { stopAck: 1 },
    { permission: true },
    { mode: 'hold' },
  ])
    assert.throws(() => validateReleaseResponse({ ...response, frame: { ...frame, ...patch } }, e, id, nonce, boot));
  for (const patch of [{ nonce: randomUUID() }, { protocol: 'other' }, { id: 'b'.repeat(32) }, { extra: true }])
    assert.throws(() => validateReleaseResponse({ ...response, ...patch }, e, id, nonce, boot));
  assert.throws(() => validateReleaseResponse(response, e, id, nonce, randomUUID()));
  assert.throws(() => validateReservationResponse(response, e, id, nonce, boot));
});
test('read-release known facts require drained-held with exact manager/PID/ack, never partial or unknown', (t) => {
  const { e } = fixture(t),
    nonce = randomUUID();
  const frame = {
    scopeHash: dispatchScopeHash(e),
    boot,
    owner: id,
    runnerUid: e.runnerUid,
    binding: e.request,
    managerInvocation: 'f'.repeat(32),
    pid: '123',
    state: 'drained-held',
    purpose: 'terminal-or-revocation',
    stopAck: 0,
  };
  const response = { protocol: 'ocw-root-reservation/v1', id, nonce, frame };
  for (const stopAck of [0, 1])
    assert.equal(
      validateReleaseResponse({ ...response, frame: { ...frame, stopAck } }, e, id, nonce, boot).stopAck,
      stopAck,
    );
  for (const patch of [
    { state: 'dispatched' },
    { state: 'stop-acked' },
    { state: 'dispatch-unknown' },
    { state: 'released' },
    { managerInvocation: null },
    { managerInvocation: randomUUID() },
    { pid: null },
    { pid: '0' },
    { pid: 123 },
    { stopAck: 2 },
    { purpose: 'unused-revocation' },
  ])
    assert.throws(() => validateReleaseResponse({ ...response, frame: { ...frame, ...patch } }, e, id, nonce, boot));
});
