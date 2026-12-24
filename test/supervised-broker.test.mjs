import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { engineeringDestination } from '../src/common/index.mjs';
import {
  validateDispatchEnrollment,
  verifyBrokerEnvelope,
  brokerSigningBytes,
  dispatchScopeHash,
  parseEmptyServiceHooks,
  stableBrokerLaunch,
  emptyUnitJob,
  resetAfterAcknowledgedStop,
  supervisedUnitBusPath,
  supervisedServiceHooks,
  assertFencedDispatches,
  assertStableProcessScan,
  neverReservedSnapshot,
} from '../supervised-broker.mjs';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const id = 'a'.repeat(32);
const expectedBoot = '00000000-0000-4000-8000-000000000001';
const enrollment = {
  admission: { id, project: 'example', devId: 1, generation: 1, attempt: 1, version: 1, expiresAt: Date.now() + 10000 },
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
  },
  controllerUid: 1001,
  runnerUid: 1002,
  witnessUid: 1003,
  witnessReadGid: 1100,
  supervisorControlGid: 1200,
  unitSha256: 'b'.repeat(64),
  unitCommandSha256: 'c'.repeat(64),
  supervisorControlPublicKey: publicKey.export({ format: 'pem', type: 'spki' }),
};
test('old or mismatched dispatch tombstones fail closed instead of reopening a grant', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE broker_dispatch(id TEXT PRIMARY KEY,scope TEXT); CREATE TABLE broker_grant(claim TEXT PRIMARY KEY,invocation TEXT UNIQUE,owner TEXT UNIQUE)',
    );
    assert.doesNotThrow(() => assertFencedDispatches(db));
    db.prepare('INSERT INTO broker_dispatch VALUES (?,?)').run(id, JSON.stringify(enrollment));
    assert.throws(() => assertFencedDispatches(db));
    db.prepare('INSERT INTO broker_grant VALUES (?,?,?)').run(enrollment.request.claimIdentity, randomUUID(), id);
    assert.throws(() => assertFencedDispatches(db));
    db.prepare('UPDATE broker_grant SET invocation=?').run(enrollment.request.invocation);
    assert.doesNotThrow(() => assertFencedDispatches(db));
  } finally {
    db.close();
  }
});
test('dispatch profile pins roles, exact scope and separate public authority key', () => {
  assert.deepEqual(validateDispatchEnrollment(enrollment, id), enrollment);
  for (const change of [
    { runnerUid: 1001 },
    { supervisorControlGid: 1100 },
    { request: { ...enrollment.request, expectedRev: Number.MAX_SAFE_INTEGER } },
    { request: { ...enrollment.request, command: 'id' } },
    { unitSha256: 'bad' },
    { supervisorControlPublicKey: privateKey.export({ format: 'pem', type: 'pkcs8' }) },
    { supervisorControlPublicKey: { key: enrollment.supervisorControlPublicKey } },
    { supervisorControlPublicKey: enrollment.supervisorControlPublicKey.trim() },
  ])
    assert.throws(() => validateDispatchEnrollment({ ...enrollment, ...change }, id));
});
test('signed requests bind operation, identity, expiry, nonce and mode', () => {
  const now = Date.now();
  const value = {
    protocol: 'ocw-supervisor/v1',
    id,
    scopeHash: dispatchScopeHash(enrollment),
    boot: expectedBoot,
    nonce: randomUUID(),
    op: 'reserve',
    mode: null,
    expiresAt: now + 10000,
  };
  value.signature = sign(null, brokerSigningBytes(id, value), privateKey).toString('base64');
  assert.deepEqual(verifyBrokerEnvelope(enrollment, id, value, now, expectedBoot), value);
  for (const change of [
    { op: 'start' },
    { id: 'c'.repeat(32) },
    { nonce: randomUUID() },
    {
      nonce: {
        toString() {
          return value.nonce;
        },
      },
    },
    { mode: 'normal' },
    { expiresAt: now - 1 },
    { signature: value.signature + '=' },
    { extra: true },
  ])
    assert.throws(() => verifyBrokerEnvelope(enrollment, id, { ...value, ...change }, now, expectedBoot));
});

test('same signing key cannot retarget profile scope or boot', () => {
  const now = Date.now();
  const value = {
    protocol: 'ocw-supervisor/v1',
    id,
    scopeHash: dispatchScopeHash(enrollment),
    boot: expectedBoot,
    nonce: randomUUID(),
    op: 'reserve',
    mode: null,
    expiresAt: now + 10000,
  };
  for (const changed of [
    { ...value, scopeHash: 'f'.repeat(64) },
    { ...value, boot: randomUUID() },
  ]) {
    changed.signature = sign(null, brokerSigningBytes(id, changed), privateKey).toString('base64');
    assert.throws(() => verifyBrokerEnvelope(enrollment, id, changed, now, expectedBoot));
  }
});

test('empty hooks require exact positive typed D-Bus arrays', () => {
  const evidence = Array(5).fill('a(sasbttttuii) 0').join('\n') + '\n';
  assert.deepEqual(
    parseEmptyServiceHooks(evidence),
    Object.fromEntries(supervisedServiceHooks.map((name) => [name, ''])),
  );
  for (const value of [
    '',
    Array(4).fill('a(sasbttttuii) 0').join('\n'),
    evidence + 'a(sasbttttuii) 0\n',
    evidence.replace('a(sasbttttuii) 0', 'as 0'),
    evidence.replace('a(sasbttttuii) 0', 'a(sasbttttuii) 1 "command"'),
    evidence.replace(' 0', ' 00'),
  ])
    assert.throws(() => parseEmptyServiceHooks(value));
  assert.equal(
    supervisedUnitBusPath('ocw-supervised-' + id + '.service'),
    '/org/freedesktop/systemd1/unit/ocw_2dsupervised_2d' + id + '_2eservice',
  );
  assert.throws(() => supervisedUnitBusPath('../arbitrary.service'));
});

test('original start must observe a stable complete positive pair', () => {
  const group = '/system.slice/ocw-supervised-' + id + '.service';
  const state = {
    InvocationID: 'a'.repeat(32),
    ActiveState: 'active',
    MainPID: '42',
    ExecMainPID: '42',
    ControlGroup: group,
    ExecStart: 'stable',
  };
  assert.equal(stableBrokerLaunch(state, { ...state }, group), true);
  for (const change of [
    { ActiveState: 'activating' },
    { MainPID: '0' },
    { ExecMainPID: '43' },
    { InvocationID: 'b'.repeat(32) },
    { ControlGroup: '/other' },
    { ExecStart: 'transition' },
  ])
    assert.equal(stableBrokerLaunch(state, { ...state, ...change }, group), false);
  assert.equal(stableBrokerLaunch({ ...state, MainPID: '0' }, { ...state, MainPID: '0' }, group), false);
});

test('reset drain needs a durable acknowledged stop and positive empty Unit.Job', () => {
  const reset = {
    ActiveState: 'inactive',
    SubState: 'dead',
    InvocationID: '',
    MainPID: '0',
    ExecMainPID: '0',
    ControlGroup: '',
  };
  const saved = { state: 'stop-acked', stop_ack: 1 };
  assert.equal(emptyUnitJob('(uo) 0 "/"\n'), true);
  for (const value of ['', 'Job=', '(uo) 1 "/org/freedesktop/systemd1/job/1"', 'u 0', '(uo) 0 "/other"'])
    assert.equal(emptyUnitJob(value), false);
  assert.equal(resetAfterAcknowledgedStop(saved, reset, true), true);
  assert.equal(resetAfterAcknowledgedStop({ ...saved, state: 'drained-held' }, reset, true), true);
  for (const changed of [
    { state: 'stop-intent', stop_ack: 0 },
    { state: 'dispatch-unknown', stop_ack: 0 },
    { state: 'stop-acked', stop_ack: 0 },
  ])
    assert.equal(resetAfterAcknowledgedStop(changed, reset, true), false);
  assert.equal(resetAfterAcknowledgedStop(saved, reset, false), false);
  for (const change of [
    { InvocationID: 'a'.repeat(32) },
    { MainPID: '42' },
    { ExecMainPID: '42' },
    { ControlGroup: '/other' },
    { ActiveState: 'active' },
    { SubState: 'running' },
  ])
    assert.equal(resetAfterAcknowledgedStop(saved, { ...reset, ...change }, true), false);
});

test('optional authority metadata is atomic and note freezes into new scope without defaulting old scopes', () => {
  assert.deepEqual(validateDispatchEnrollment(enrollment, id), enrollment);
  const configured = {
    ...enrollment,
    taskServiceOrigin: 'https://task.example',
    taskServiceStateVersion: 7,
    request: { ...enrollment.request, note: 'Аудит' },
  };
  assert.deepEqual(validateDispatchEnrollment(configured, id), configured);
  assert.notEqual(dispatchScopeHash(configured), dispatchScopeHash(enrollment));
  assert.throws(() => validateDispatchEnrollment({ ...enrollment, taskServiceOrigin: 'https://task.example' }, id));
  assert.throws(() =>
    validateDispatchEnrollment({ ...configured, request: { ...configured.request, note: 'x'.repeat(2401) } }, id),
  );
});

test('проверка PID требует полного стабильного прохода и не скрывает опасный UID при смене списка', () => {
  const snapshots = [['1'], ['1', '2'], ['1', '2'], ['1', '2']];
  const seen = [];
  assertStableProcessScan(
    () => snapshots.shift(),
    (pid) => seen.push(pid),
  );
  assert.deepEqual(seen, ['1', '1', '2']);
  const gone = Object.assign(new Error('исчез'), { code: 'ENOENT' });
  let passes = 0;
  assert.throws(() =>
    assertStableProcessScan(
      () => ['1'],
      () => {
        passes++;
        throw gone;
      },
    ),
  );
  assert.equal(passes, 4);
  for (const problem of ['UID', 'EACCES']) {
    let calls = 0;
    assert.throws(
      () =>
        assertStableProcessScan(
          () => ['1', '2'],
          (pid) => {
            calls++;
            if (pid === '1') throw gone;
            throw new Error(problem);
          },
        ),
      new RegExp(problem),
    );
    assert.equal(calls, 2);
  }
});

test('enrolled but never reserved can be identified only before or after actual withdrawal tombstone', () => {
  const destinationRef = engineeringDestination({ ...enrollment.request, devId: enrollment.devId });
  const e = {
    ...enrollment,
    taskServiceOrigin: 'https://task.example',
    taskServiceStateVersion: 1,
    request: {
      ...enrollment.request,
      profileId: 'bounded-engineering-v1',
      branch: destinationRef.slice('refs/heads/'.length),
      engineeringScope: {
        sourceCommit: 'a'.repeat(40),
        repository: 'example/repo',
        destinationRef,
        scopeSha256: 'c'.repeat(64),
      },
    },
  };
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE broker_dispatch(id TEXT PRIMARY KEY,scope TEXT,boot TEXT,state TEXT,manager TEXT,pid TEXT,stop_ack INTEGER);
      CREATE TABLE broker_grant(claim TEXT PRIMARY KEY,invocation TEXT UNIQUE,owner TEXT UNIQUE);
      CREATE TABLE broker_lane(runner INTEGER PRIMARY KEY,id TEXT);
      CREATE TABLE broker_mode(id TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE broker_profile(id TEXT PRIMARY KEY,scopeHash TEXT);
      CREATE TABLE broker_journal(seq INTEGER PRIMARY KEY,id TEXT,state TEXT);`);
    db.prepare('insert into broker_profile values(?,?)').run(id, dispatchScopeHash(e));
    db.prepare('insert into broker_mode values(?,?)').run(id, 'hold');
    assert.deepEqual(neverReservedSnapshot(db, e, id, expectedBoot), {
      schema: 1,
      id,
      scopeHash: dispatchScopeHash(e),
      neverReserved: true,
      boot: expectedBoot,
    });
    assert.throws(() => neverReservedSnapshot(db, e, id, expectedBoot, { withdrawn: true }));
    db.prepare('insert into broker_grant values(?,?,?)').run(e.request.claimIdentity, e.request.invocation, id);
    assert.throws(() => neverReservedSnapshot(db, e, id, expectedBoot));
    db.prepare('insert into broker_dispatch values(?,?,?,?,?,?,?)').run(
      id,
      JSON.stringify(e),
      expectedBoot,
      'withdrawn',
      null,
      null,
      0,
    );
    db.prepare('insert into broker_journal values(?,?,?)').run(1, id, 'mode-normal');
    db.prepare('insert into broker_journal values(?,?,?)').run(2, id, 'mode-hold');
    db.prepare('insert into broker_journal values(?,?,?)').run(3, id, 'withdrawn');
    assert.deepEqual(neverReservedSnapshot(db, e, id, expectedBoot, { withdrawn: true }), {
      schema: 1,
      id,
      scopeHash: dispatchScopeHash(e),
      released: true,
      withdrawn: true,
      boot: expectedBoot,
      managerInvocation: null,
      pid: null,
      journalSequence: 3,
      currentBoot: expectedBoot,
    });
    const reboot = randomUUID();
    assert.equal(neverReservedSnapshot(db, e, id, reboot, { withdrawn: true }).currentBoot, reboot);
    assert.throws(() => neverReservedSnapshot(db, e, id, expectedBoot));
    db.prepare('insert into broker_lane values(?,?)').run(e.runnerUid, id);
    assert.throws(() => neverReservedSnapshot(db, e, id, expectedBoot, { withdrawn: true }));
    db.exec('delete from broker_lane');
    for (const bad of ['staged', 'reserved', 'released', 'dispatch-unknown']) {
      db.prepare('insert into broker_journal values(?,?,?)').run(4, id, bad);
      assert.throws(() => neverReservedSnapshot(db, e, id, expectedBoot, { withdrawn: true }));
      db.exec('delete from broker_journal where seq=4');
    }
    db.exec("update broker_mode set value='normal'");
    assert.throws(() => neverReservedSnapshot(db, e, id, expectedBoot, { withdrawn: true }));
  } finally {
    db.close();
  }
});

test('actual SQLite default hold is normalized once; explicit hold and prior native actions are never overridden', async () => {
  const { initializeDynamicBrokerMode } = await import('../supervised-broker.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:'),
    id = 'a'.repeat(32);
  db.exec(`create table broker_mode(id text primary key,value text);
    create table broker_journal(seq integer primary key,id text,state text);
    create table broker_dispatch(id text primary key);
    create table broker_lane(runner integer,id text);
    create table broker_grant(owner text,claim text,invocation text);`);
  const e = {
    admission: { id, expiresAt: Date.now() + 60000 },
    request: { profileId: 'bounded-engineering-v1', claimIdentity: 'claim', invocation: 'invocation' },
    runnerUid: 42,
  };
  db.prepare("insert into broker_mode values(?,'hold')").run(id);
  assert.throws(() => initializeDynamicBrokerMode(db, id, e, () => false));
  assert.deepEqual(
    initializeDynamicBrokerMode(db, id, e, () => true),
    { mode: 'normal', initial: true, replayed: false },
  );
  assert.deepEqual(
    initializeDynamicBrokerMode(db, id, e, () => true),
    { mode: 'normal', initial: true, replayed: true },
  );
  assert.equal(db.prepare('select count(*) n from broker_journal').get().n, 1);
  db.prepare("update broker_mode set value='hold' where id=?").run(id);
  db.prepare("insert into broker_journal(id,state) values(?,'mode-hold')").run(id);
  assert.throws(() => initializeDynamicBrokerMode(db, id, e, () => true));
  assert.equal(db.prepare('select value from broker_mode where id=?').get(id).value, 'hold');
  db.prepare('delete from broker_journal').run();
  db.prepare('insert into broker_dispatch values(?)').run(id);
  assert.throws(() => initializeDynamicBrokerMode(db, id, e, () => true));
  db.close();
});

import { exactWithdrawnLocalIntent } from '../tools/engineering-pool-transition.mjs';
test('exact local terminal withdrawal may prove never-reserved only with pending zero attempts and matching closed intent', () => {
  const r = enrollment.request,
    row = { status: 'pending', data: JSON.stringify({ trackerQueueHold: true, attempts: [] }) };
  const intent = {
    id,
    scope_hash: dispatchScopeHash(enrollment),
    queue: r.queueId,
    generation: r.generation,
    claim: r.claimIdentity,
    invocation: r.invocation,
    phase: 'withdrawn',
    stop: 1,
    receipt: null,
  };
  assert.equal(exactWithdrawnLocalIntent([intent], enrollment, id, row), true);
  assert.equal(exactWithdrawnLocalIntent([], enrollment, id, row), true);
  for (const changed of [{ phase: 'start-intent' }, { stop: 0 }, { receipt: '{}' }, { claim: randomUUID() }])
    assert.equal(exactWithdrawnLocalIntent([{ ...intent, ...changed }], enrollment, id, row), false);
  assert.equal(exactWithdrawnLocalIntent([intent, intent], enrollment, id, row), false);
  assert.equal(
    exactWithdrawnLocalIntent([intent], enrollment, id, {
      ...row,
      data: JSON.stringify({ trackerQueueHold: true, attempts: [{}] }),
    }),
    false,
  );
});
test('engineering pre-stage permits additional stable read passes, never an unsafe process', () => {
  let calls = 0;
  const gone = Object.assign(new Error('gone'), { code: 'ENOENT' });
  assertStableProcessScan(
    () => ['1'],
    () => {
      if (++calls < 6) throw gone;
    },
    12,
  );
  assert.equal(calls, 6);
  assert.throws(
    () =>
      assertStableProcessScan(
        () => ['1'],
        () => {
          throw Error('UID present');
        },
        12,
      ),
    /UID present/,
  );
});
