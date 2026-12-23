import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  signPoolMembership,
  verifyPoolMembership,
  verifyPoolTransition,
  dynamicPoolValue,
  parsePoolMarker,
  poolSha256,
  validateDynamicLaneReceipts,
} from '../src/common/index.mjs';
import { commitPoolMembership } from '../src/storage/index.mjs';
const a = 'a'.repeat(32),
  b = 'b'.repeat(32),
  c = 'c'.repeat(32),
  d = 'd'.repeat(32),
  h = (x) => x.repeat(64);
const key = generateKeyPairSync('ed25519'),
  now = Date.now();
const slot = (id, executorId) => ({ id, executorId, scopeHash: poolSha256(id), profileSha256: h('f') });
const legacy = JSON.stringify([a, b]);
const proof = (id) => ({ id, scopeHash: poolSha256(id), sha256: poolSha256('closure' + id) });
const retire = (id) => ({ id, scopeHash: poolSha256(id), closureSha256: proof(id).sha256 });
const signed = (previous, version, slots, retired = []) =>
  signPoolMembership(
    {
      schema: 2,
      version,
      previousSha256: poolSha256(previous ?? ''),
      issuedAt: now,
      slots,
      retired,
    },
    key.privateKey,
  );
const transition = (previous, next, opts = {}) =>
  verifyPoolTransition({ previous, next, scopeOf: poolSha256, readRetirement: proof, ...opts });
const pool = (next) => ({
  legacy: false,
  envelope: next,
  value: dynamicPoolValue(next),
  ids: next.record.slots.map((s) => s.id),
});

test('legacy exact scope closure to empty, new member, retained other member, and no retired revival', () => {
  const empty = signed(legacy, 1, [], [retire(a), retire(b)]);
  assert.deepEqual(verifyPoolMembership(empty, key.publicKey), empty);
  assert.deepEqual(transition(legacy, empty).removed, [a, b]);
  assert.throws(() => transition(legacy, empty, { localRunning: [a] }));
  assert.throws(() => transition(legacy, empty, { readRetirement: () => null }));
  assert.throws(() => transition(legacy, signed(legacy, 1, [], [retire(a)])));
  const first = dynamicPoolValue(empty),
    start = signed(first, 2, [slot(c, 'main')]);
  assert.deepEqual(transition(first, start, { retiredEver: [a, b] }).added, [c]);
  const third = signed(dynamicPoolValue(start), 3, [slot(d, 'freellmapi'), slot(c, 'main')]);
  assert.deepEqual(transition(dynamicPoolValue(start), third, { localRunning: [c], retiredEver: [a, b] }).added, [d]);
  assert.throws(() => transition(first, signed(first, 2, [slot(a, 'main')]), { retiredEver: [a, b] }));
  const mutated = { ...slot(c, 'main'), profileSha256: h('e') };
  assert.throws(() => transition(dynamicPoolValue(start), signed(dynamicPoolValue(start), 3, [mutated])));
  assert.throws(() => transition(first, signed(legacy, 2, [slot(c, 'main')])));
  assert.throws(() =>
    verifyPoolMembership({ ...empty, record: { ...empty.record, issuedAt: now - 1 } }, key.publicKey),
  );
  assert.throws(() => verifyPoolMembership(empty, generateKeyPairSync('ed25519').publicKey));
});

test('membership CAS is durable and never rewrites local attempt history; failed addition rolls back marker', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`create table settings(key text primary key,value text);
    create table supervised_pool_membership(version integer primary key,digest text unique,previous_digest text,previous_value text,manifest text);
    create table attempts(id text primary key,outcome text);
    create table control_state(id integer primary key,version integer,epoch integer);
    insert into control_state values(1,6,123)`);
  db.prepare("insert into settings values('supervised-pool',?)").run(legacy);
  db.prepare('insert into attempts values(?,?)').run(a, 'cancelled');
  const empty = signed(legacy, 1, [], [retire(a), retire(b)]),
    next = pool(empty),
    tx = transition(legacy, empty);
  assert.throws(() =>
    commitPoolMembership(db, { previous: legacy, pool: next, transition: tx, localRunning: () => [a] }),
  );
  assert.equal(db.prepare("select value from settings where key='supervised-pool'").get().value, legacy);
  assert.equal(db.prepare('select count(*) n from supervised_pool_membership').get().n, 0);
  commitPoolMembership(db, { previous: legacy, pool: next, transition: tx, localRunning: () => [] });
  assert.equal(db.prepare("select value from settings where key='supervised-pool'").get().value, next.value);
  assert.equal(db.prepare('select version from control_state where id=1').get().version, 6);
  const added = pool(signed(next.value, 2, [slot(c, 'main')]));
  assert.throws(() =>
    commitPoolMembership(db, {
      previous: legacy,
      pool: added,
      transition: { value: added.value },
      localRunning: () => [],
    }),
  );
  assert.throws(() =>
    commitPoolMembership(db, {
      previous: next.value,
      pool: added,
      transition: { value: 'broken' },
      localRunning: () => [],
    }),
  );
  assert.equal(db.prepare('select count(*) n from supervised_pool_membership').get().n, 1);
  assert.equal(db.prepare('select outcome from attempts').get().outcome, 'cancelled');
  assert.equal(parsePoolMarker(next.value).version, 1);
  commitPoolMembership(db, {
    previous: next.value,
    pool: added,
    transition: transition(next.value, added.envelope),
    localRunning: () => [],
  });
  assert.equal(db.prepare('select count(*) n from supervised_pool_membership').get().n, 2);
  assert.equal(db.prepare('select version from control_state where id=1').get().version, 6);
  assert.equal(
    db.prepare('select previous_value from supervised_pool_membership where version=1').get().previous_value,
    legacy,
  );
  db.close();
});

test('registration and readiness require same exact candidate, lane, profile and lease', () => {
  const e = {
    admission: { id: c, expiresAt: now + 60000 },
    ref: 'tfc:pack/pack:42',
    request: {
      queueId: randomUUID(),
      generation: 1,
      attempt: 1,
      executorId: 'main',
      claimIdentity: randomUUID(),
      invocation: randomUUID(),
    },
  };
  const registration = {
    schema: 1,
    state: 'registered',
    admissionId: c,
    taskRef: e.ref,
    queueId: e.request.queueId,
    generation: 1,
    attempt: 1,
    executorId: 'main',
    claimIdentity: e.request.claimIdentity,
    invocation: e.request.invocation,
    profileSha256: h('a'),
    candidateSha256: h('b'),
    expiresAt: e.admission.expiresAt,
    replayed: false,
  };
  const ready = { ...registration, state: 'ready' },
    args = { registration, ready, e, slot: slot(c, 'main') };
  assert.deepEqual(validateDynamicLaneReceipts(args), ready);
  for (const patch of [
    { state: 'released' },
    { profileSha256: h('c') },
    { candidateSha256: h('c') },
    { queueId: randomUUID() },
    { executorId: 'freellmapi' },
    { expiresAt: now },
    { claimIdentity: randomUUID() },
  ])
    assert.throws(() => validateDynamicLaneReceipts({ ...args, ready: { ...ready, ...patch } }));
});
