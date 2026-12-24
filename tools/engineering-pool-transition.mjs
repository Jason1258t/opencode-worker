#!/usr/bin/env node
// Root-only publication; never updates the controller SQLite marker or any task.
// Controller independently validates the signed manifest and CASes its own ledger.
import fs from 'node:fs';
import { join } from 'node:path';
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import {
  readReleasedReservation,
  readWithdrawnReservation,
  loadDispatchEnrollment,
  dispatchScopeHash,
  writeOnce,
} from '../supervised-broker.mjs';
import { readRegistrationFile } from '../supervised-registration.mjs';
import { readOwned } from '../supervised-authority-transport.mjs';
import { validateVerifiedClosureReceipt } from '../supervised-release-permit.mjs';
import { readDynamicSlotScope } from '../supervised-runtime.mjs';
import { currentCandidatePolicy } from '../src/app/dynamic-pool-policy.mjs';
import { verifyRegistrationReceipt } from '../src/app/engineering-registration.mjs';
import { validateSupervisedDocuments } from '../ordinary-fixed-unit.mjs';
import {
  rootMigrationDirectory,
  ENGINEERING_DOCUMENT_BYTES,
  readRootMigrationFile,
  canonicalEngineeringJson,
  poolSha256,
  parsePoolMarker,
  signPoolMembership,
  verifyPoolMembership,
  verifyPoolTransition,
  dynamicPoolValue,
  engineeringOrdinaryScopeDigest,
  validateCandidateOrdinaryProfile,
} from '../src/common/index.mjs';

const base = '/var/lib/ocw-supervised',
  file = join(base, 'pool.json'),
  receiptDir = join(base, 'pool-retirements'),
  historyDir = join(base, 'pool-membership-history');
const deny = () => {
  throw Error('Root protected pool publication held');
};
const id = (x) => typeof x === 'string' && /^[a-f0-9]{32}$/.test(x);
function keys() {
  const dir = '/etc/ocw-supervised';
  rootMigrationDirectory(dir);
  const privateKey = createPrivateKey(readOwned(join(dir, 'pool-signing.key'), 0o400, 8192));
  const publicKey = createPublicKey(readOwned(join(dir, 'pool-signing.pub'), 0o444, 8192));
  if (publicKey.asymmetricKeyType !== 'ed25519' || !publicKey.equals(createPublicKey(privateKey))) deny();
  return { privateKey, publicKey };
}
function rootRetirement(scope) {
  const { root, enrollment: e } = loadDispatchEnrollment(scope);
  const proof = JSON.parse(readOwned(join(root, 'authority/verified-closure-receipt.json'), 0o600, 65536));
  const receipt = validateVerifiedClosureReceipt(proof.receipt, e, proof.receipt.kind, proof.receipt.completionId);
  const permit = readRegistrationFile(join(root, 'supervisor/release-permit.json'), 0, 65536).data;
  const withdrawn = permit.purpose === 'never-reserved-withdrawal';
  if (withdrawn && receipt.kind !== 'never-admitted') deny();
  const actual = withdrawn ? readWithdrawnReservation(scope) : readReleasedReservation(scope);
  if (
    proof.schema !== 1 ||
    proof.scopeHash !== actual.scopeHash ||
    proof.boot !== actual.boot ||
    !same(permit, {
      schema: 1,
      scopeHash: actual.scopeHash,
      boot: actual.boot,
      managerInvocation: actual.managerInvocation,
      receiptSha256: receipt.canonicalClosureReceiptSha256,
      source: 'taskservice-authority',
      purpose: withdrawn
        ? 'never-reserved-withdrawal'
        : actual.managerInvocation === null
          ? 'unused-revocation'
          : 'terminal-or-revocation',
    })
  )
    deny();
  const data = {
    schema: 1,
    id: scope,
    scopeHash: actual.scopeHash,
    queueId: e.request.queueId,
    claimIdentity: e.request.claimIdentity,
    invocation: e.request.invocation,
    generation: e.request.generation,
    attempt: e.request.attempt,
    devId: e.devId,
    executorId: e.request.executorId,
    kind: receipt.kind,
    completionId: receipt.completionId,
    canonicalClosureSha256: receipt.canonicalClosureReceiptSha256,
    rootReleaseSha256: poolSha256(canonicalEngineeringJson(actual)),
    physical: 'released',
    verifiedAt: Date.now(),
  };
  const path = join(receiptDir, scope + '.json');
  if (fs.existsSync(path)) {
    const prior = readRegistrationFile(path, 0, 65536);
    // Previous root observation is immutable, even when the old exited unit
    // has since been cleanly stopped or host rebooted. Fresh physical proof
    // was required above as well.
    if (
      !same({ ...prior.data, rootReleaseSha256: data.rootReleaseSha256, verifiedAt: data.verifiedAt }, data) ||
      !/^[a-f0-9]{64}$/.test(prior.data.rootReleaseSha256) ||
      !Number.isSafeInteger(prior.data.verifiedAt)
    )
      deny();
    return { id: scope, scopeHash: data.scopeHash, sha256: prior.hash };
  }
  writeOnce(receiptDir, scope + '.json', data);
  return { id: scope, scopeHash: data.scopeHash, sha256: readRegistrationFile(path, 0, 65536).hash };
}
function snapshot(db) {
  db.exec('BEGIN');
  try {
    const previous = db.prepare("select value from settings where key='supervised-pool'").get()?.value;
    const table = db
      .prepare("select 1 from sqlite_master where type='table' and name='supervised_pool_membership'")
      .get();
    const rows = table
      ? db
          .prepare(
            'select version,digest,previous_digest,previous_value,manifest from supervised_pool_membership order by version',
          )
          .all()
      : [];
    const localRunning = db
      .prepare("select data from tasks where status='running'")
      .all()
      .map((row) => JSON.parse(row.data).attempts.at(-1)?.supervisedId);
    db.exec('COMMIT');
    return { previous, rows, localRunning };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
function rootDirectory(path) {
  if (!fs.existsSync(path)) {
    fs.mkdirSync(path, { mode: 0o755 });
    fs.chmodSync(path, 0o755);
  }
  rootMigrationDirectory(path);
}
function archived(version, publicKey) {
  const path = join(historyDir, String(version) + '.json');
  if (!fs.existsSync(path)) return null;
  const { data } = readRegistrationFile(path, 0, 32768);
  return verifyPoolMembership(data, publicKey);
}
function currentFile(publicKey) {
  if (!fs.existsSync(file)) return undefined;
  const { data } = readRegistrationFile(file, 0, 32768);
  if (Array.isArray(data)) return JSON.stringify(data);
  return dynamicPoolValue(verifyPoolMembership(data, publicKey));
}
function publishFile(value, expected, publicKey) {
  // Root excludes other publication processes via a private lock. Rename is
  // atomic for readers; fsync makes the signed file durable before CAS.
  if (currentFile(publicKey) !== expected) deny();
  const temp = join(base, '.pool-' + randomBytes(12).toString('hex'));
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, value);
    fs.fchmodSync(fd, 0o444);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (currentFile(publicKey) !== expected) deny();
    fs.renameSync(temp, file);
    const dir = fs.openSync(base, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}
export function publishProtectedPool(configFile, ids) {
  if (
    process.platform !== 'linux' ||
    process.getuid() !== 0 ||
    configFile !== '/etc/ocw-direct/config.json' ||
    !Array.isArray(ids) ||
    ids.length > 2 ||
    !ids.every(id) ||
    new Set(ids).size !== ids.length
  )
    deny();
  rootMigrationDirectory(base);
  readRootMigrationFile(configFile, 1048576);
  const config = loadConfig(configFile);
  if (!config.strictDirectPanel || config.ordinaryTaskService?.engineering !== true) deny();
  const dbPath = join(config.stateDir, 'queue.db'),
    st = fs.lstatSync(dbPath);
  if (!st.isFile() || st.uid === 0 || st.nlink !== 1 || (st.mode & 0o077) !== 0) deny();
  const db = new DatabaseSync(dbPath, { readOnly: true }),
    lock = join(base, 'pool-transition.lock');
  let fd;
  try {
    fd = fs.openSync(lock, 'wx', 0o600);
    const { privateKey, publicKey } = keys(),
      before = snapshot(db),
      prior = parsePoolMarker(before.previous);
    if (currentFile(publicKey) !== before.previous || prior.version !== before.rows.length) deny();
    if (prior.version) {
      if (before.rows.at(-1).manifest !== before.previous || before.rows.at(-1).digest !== poolSha256(before.previous))
        deny();
      let priorDigest, priorManifest;
      for (const [index, row] of before.rows.entries()) {
        const signed = verifyPoolMembership(JSON.parse(row.manifest), publicKey);
        if (
          row.version !== index + 1 ||
          signed.record.version !== row.version ||
          poolSha256(row.manifest) !== row.digest ||
          dynamicPoolValue(archived(row.version, publicKey)) !== row.manifest ||
          row.previous_digest !== signed.record.previousSha256 ||
          poolSha256(row.previous_value ?? '') !== row.previous_digest ||
          (index > 0 && (signed.record.previousSha256 !== priorDigest || row.previous_value !== priorManifest))
        )
          deny();
        priorDigest = row.digest;
        priorManifest = row.manifest;
      }
    }
    const retiredEver = before.rows.flatMap((row) => JSON.parse(row.manifest).record.retired.map((s) => s.id));
    if (ids.some((x) => retiredEver.includes(x)) || before.localRunning.some((x) => !ids.includes(x))) deny();
    rootDirectory(receiptDir);
    rootDirectory(historyDir);
    const pending = archived(prior.version + 1, publicKey);
    const retired = prior.ids
      .filter((x) => !ids.includes(x))
      .sort()
      .map(rootRetirement);
    const slots = ids
      .map((scope) => {
        if (!prior.ids.includes(scope) && fs.existsSync(join(receiptDir, scope + '.json'))) deny();
        const { root, enrollment: e } = loadDispatchEnrollment(scope);
        if (e.controllerUid !== st.uid) deny();
        const slot = {
          id: scope,
          executorId: e.request.executorId,
          scopeHash: dispatchScopeHash(e),
          profileSha256: readRegistrationFile(join(root, 'ordinaryEngineering.json'), 0, 65536).hash,
        };
        const current = readDynamicSlotScope(slot, config, currentCandidatePolicy);
        if (
          !pending &&
          !prior.ids.includes(scope) &&
          (!current.modelPolicyFresh() || e.admission.expiresAt <= Date.now())
        )
          deny();
        return slot;
      })
      .sort((a, b) => a.executorId.localeCompare(b.executorId, 'en'));
    if (prior.version && same(prior.slots, slots) && !retired.length && !pending)
      return { state: 'unchanged', version: prior.version, slots };
    const record = {
      schema: 2,
      version: prior.version + 1,
      previousSha256: poolSha256(before.previous ?? ''),
      issuedAt: Date.now(),
      slots,
      retired: retired.map((r) => ({ id: r.id, scopeHash: r.scopeHash, closureSha256: r.sha256 })),
    };
    if (pending && !same({ ...pending.record, issuedAt: record.issuedAt }, record)) deny();
    const envelope = pending ?? signPoolMembership(record, privateKey);
    verifyPoolTransition({
      previous: before.previous,
      next: envelope,
      retiredEver,
      scopeOf: (s) => dispatchScopeHash(loadDispatchEnrollment(s).enrollment),
      readRetirement: (s) => retired.find((r) => r.id === s),
      localRunning: before.localRunning,
    });
    if (!same(before, snapshot(db))) deny();
    const value = dynamicPoolValue(envelope);
    if (!pending) writeOnce(historyDir, String(record.version) + '.json', envelope);
    if (dynamicPoolValue(archived(record.version, publicKey)) !== value) deny();
    publishFile(value, before.previous, publicKey);
    return {
      state: 'published-awaiting-controller-cas',
      version: record.version,
      sha256: poolSha256(value),
      slots,
      retired: record.retired,
    };
  } finally {
    db.close();
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  }
}
// Proof-only retirement of a registered native scope not yet admitted into
// membership. Match the root candidate, registration, native documents and
// exclusive local incarnation; never add/remove a slot in this branch.
export function exactWithdrawnLocalIntent(intents, e, scope, row) {
  if (intents.length === 0) return true;
  if (intents.length !== 1 || !row) return false;
  const i = intents[0],
    t = JSON.parse(row.data),
    r = e.request;
  return (
    i.id === scope &&
    i.scope_hash === dispatchScopeHash(e) &&
    i.queue === r.queueId &&
    i.generation === r.generation &&
    i.claim === r.claimIdentity &&
    i.invocation === r.invocation &&
    i.phase === 'withdrawn' &&
    i.stop === 1 &&
    i.receipt === null &&
    row.status === 'pending' &&
    t.trackerQueueHold === true &&
    t.attempts.length === 0
  );
}
function registeredNeverReserved(db, config, scope, uid) {
  const { root, enrollment: e } = loadDispatchEnrollment(scope);
  if (
    e.controllerUid !== uid ||
    e.taskServiceOrigin !== config.ordinaryTaskService.url ||
    e.request.profileId !== 'bounded-engineering-v1' ||
    !config.projects[e.request.project]
  )
    deny();
  const candidate = readRegistrationFile(join(root, 'candidate.json'), 0, 1048576).data;
  const reg = readRegistrationFile(join(root, 'provisioner-registration.json'), 0, 16384).data;
  const profile = readRegistrationFile(join(root, 'ordinaryEngineering.json'), 0, 65536).data;
  const spec = readRegistrationFile(join(root, 'documents.json'), 0, ENGINEERING_DOCUMENT_BYTES).data;
  if (
    !candidate ||
    !['registered', 'ready'].includes(verifyRegistrationReceipt(reg, candidate, reg.profileSha256).state) ||
    !same(candidate.admission, e.admission) ||
    !same(candidate.request, e.request) ||
    !same(candidate.profile, profile) ||
    candidate.input.taskRef !== e.ref ||
    candidate.input.queueId !== e.request.queueId ||
    candidate.input.devId !== e.devId ||
    candidate.input.generation !== e.request.generation ||
    candidate.input.attempt !== e.request.attempt ||
    candidate.input.expectedRev !== e.request.expectedRev ||
    candidate.input.project !== e.request.project ||
    candidate.input.executorId !== e.request.executorId ||
    candidate.input.expiresAt !== e.admission.expiresAt ||
    spec.scopeHash !== dispatchScopeHash(e) ||
    !same(
      profile.files,
      spec.documents.files.map((f) => f.path),
    ) ||
    engineeringOrdinaryScopeDigest(e.request.project, validateCandidateOrdinaryProfile(profile, candidate.input)) !==
      spec.scopeDigest
  )
    deny();
  validateSupervisedDocuments(spec, e);
  const localRows = db
    .prepare(
      "select id,project,dev_id,status,data from tasks where id=? or (project=? and dev_id=? and status in ('pending','blocked','running'))",
    )
    .all(e.request.queueId, e.request.project, e.devId);
  if (localRows.length > 1) deny();
  const row = localRows[0];
  if (row) {
    const t = JSON.parse(row.data);
    if (
      row.id !== e.request.queueId ||
      row.project !== e.request.project ||
      row.dev_id !== e.devId ||
      row.status !== 'pending' ||
      t.id !== e.request.queueId ||
      t.project !== e.request.project ||
      t.devId !== e.devId ||
      t.queueGeneration !== e.request.generation ||
      t.status !== 'pending' ||
      !Array.isArray(t.attempts) ||
      t.attempts.length !== 0
    )
      deny();
  }
  const intents = db.prepare("select 1 from sqlite_master where type='table' and name='supervised_intent'").get()
    ? db
        .prepare('select * from supervised_intent where id=? or claim=? or invocation=? or (queue=? and generation=?)')
        .all(scope, e.request.claimIdentity, e.request.invocation, e.request.queueId, e.request.generation)
    : [];
  if (!exactWithdrawnLocalIntent(intents, e, scope, row)) deny();
  const permit = readRegistrationFile(join(root, 'supervisor/release-permit.json'), 0, 65536).data;
  if (permit.purpose !== 'never-reserved-withdrawal') deny();
  return { local: row ?? null, intent: intents[0] ?? null, withdrawal: readWithdrawnReservation(scope) };
}
export function collectPoolRetirement(configFile, scope) {
  if (
    process.platform !== 'linux' ||
    process.getuid() !== 0 ||
    configFile !== '/etc/ocw-direct/config.json' ||
    !id(scope)
  )
    deny();
  rootMigrationDirectory(base);
  readRootMigrationFile(configFile, 1048576);
  const config = loadConfig(configFile);
  if (!config.strictDirectPanel || config.ordinaryTaskService?.engineering !== true) deny();
  const dbPath = join(config.stateDir, 'queue.db'),
    st = fs.lstatSync(dbPath);
  if (!st.isFile() || st.uid === 0 || st.nlink !== 1 || (st.mode & 0o077) !== 0) deny();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const lock = join(base, 'pool-transition.lock');
  let fd;
  try {
    fd = fs.openSync(lock, 'wx', 0o600);
    const { publicKey } = keys(),
      before = snapshot(db),
      prior = parsePoolMarker(before.previous);
    if (currentFile(publicKey) !== before.previous || before.localRunning.includes(scope)) deny();
    const enrolled = loadDispatchEnrollment(scope);
    const permit = readRegistrationFile(join(enrolled.root, 'supervisor/release-permit.json'), 0, 65536).data;
    const proofOnly = permit.purpose === 'never-reserved-withdrawal';
    if (!prior.ids.includes(scope) && !proofOnly) deny();
    // A pending signed transition must not publish the same never-reserved
    // scope while we establish proof-only retirement.
    if (proofOnly && archived(prior.version + 1, publicKey)?.record.slots.some((s) => s.id === scope)) deny();
    const local = proofOnly ? registeredNeverReserved(db, config, scope, st.uid) : null;
    rootDirectory(receiptDir);
    const proof = rootRetirement(scope);
    if (!same(before, snapshot(db)) || (proofOnly && !same(local, registeredNeverReserved(db, config, scope, st.uid))))
      deny();
    return { ...proof, receipt: readRegistrationFile(join(receiptDir, scope + '.json'), 0, 65536).data };
  } finally {
    db.close();
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [op, config, flag, ...ids] = process.argv.slice(2);
    if (op === 'retirement' && id(flag) && !ids.length)
      console.log(JSON.stringify(collectPoolRetirement(config, flag)));
    else {
      if (op !== 'publish' || !((flag === '--slots' && ids.length >= 1) || (flag === '--empty' && ids.length === 0)))
        deny();
      console.log(JSON.stringify(publishProtectedPool(config, ids)));
    }
  } catch {
    console.error('Root protected pool publication held');
    process.exitCode = 78;
  }
}
