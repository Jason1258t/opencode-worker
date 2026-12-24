// Root read-only re-verification of registered-only closure. Never enrolls a
// native scope, inserts a broker record, fabricates an attempt or writes tracker state.
import { createPublicKey } from 'node:crypto';
import { readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { readOwned, decode } from '../supervised-authority-transport.mjs';
import { readRootMigrationFile, rootMigrationDirectory } from '../src/common/engineering-migration.mjs';
import { priorOriginBudget, makeOriginBudget } from '../src/common/origin-budget.mjs';
import { originDigest } from '../src/common/post-audit-origin.mjs';
import { validateRegisteredOriginRetirement } from '../src/common/registered-origin-retirement.mjs';
import { engineeringRegistrationClient } from '../src/app/engineering-registration.mjs';
import { preRegistrationRetirementCandidates, readPreRegistrationEvidence } from './queue-pre-registration-retire.mjs';
import { verifyPoolMembership } from '../src/common/pool-membership.mjs';
const ROOT = '/var/lib/ocw-supervised',
  ABORT = join(ROOT, 'native-abort-receipts');
const check = (x) => {
  if (!x) throw Error('registered-successor-held');
};
const rootJSON = (path, limit = 1048576) => JSON.parse(readRootMigrationFile(path, limit));
const finalPath = (id) => join(ABORT, id + '.released.signed.json');
export function registeredRetirementCandidates() {
  if (!lstatSync(ABORT, { throwIfNoEntry: false })) return preRegistrationRetirementCandidates();
  rootMigrationDirectory(ABORT);
  return [
    ...preRegistrationRetirementCandidates(),
    ...readdirSync(ABORT)
      .filter((n) => /^[a-f0-9]{32}\.released\.signed\.json$/.test(n))
      .map((name) => {
        const envelope = decode(readOwned(join(ABORT, name), 0o400, 1024 * 1024)),
          r = envelope?.record;
        check(
          r?.schema === 1 &&
            ['registered-never-native-released-v1', 'registered-native-withdrawn-released-v1'].includes(r.kind) &&
            name === r.id + '.released.signed.json',
        );
        return {
          schema: 1,
          registeredOnly: true,
          withdrawn: r.kind === 'registered-native-withdrawn-released-v1',
          id: r.id,
          kind: 'never-admitted',
          queueId: r.readback.queueId,
          devId: r.canonicalClosure.taskId,
          generation: r.readback.generation,
          attempt: r.readback.attempt,
        };
      }),
  ];
}
export function verifyNoNativeNow(id, claim, invocation, poolKey) {
  for (const path of [
    join(ROOT, id),
    join(ROOT, 'native-staging', id),
    join('/etc/ocw-supervised', id),
    join('/etc/ocw-supervised', '.candidate-' + id),
    join('/run/ocw-supervised', id),
  ])
    check(!lstatSync(path, { throwIfNoEntry: false }));
  for (const dir of ['/run/systemd/system', '/etc/systemd/system'])
    check(!readdirSync(dir).some((name) => name.endsWith('-' + id + '.service')));
  const unit = 'ocw-supervised-' + id + '.service';
  const lines = execFileSync(
    '/usr/bin/systemctl',
    ['show', unit, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'ControlGroup'],
    { encoding: 'utf8', timeout: 5000 },
  );
  const state = Object.fromEntries(
    lines
      .trimEnd()
      .split('\n')
      .map((l) => {
        const i = l.indexOf('=');
        return [l.slice(0, i), l.slice(i + 1)];
      }),
  );
  check(
    same(state, { LoadState: 'not-found', ActiveState: 'inactive', SubState: 'dead', MainPID: '0', ControlGroup: '' }),
  );
  const path = join(ROOT, 'supervisor.db'),
    before = lstatSync(path);
  check(before.isFile() && before.uid === 0 && before.nlink === 1 && (before.mode & 0o7777) === 0o600);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    for (const table of ['broker_profile', 'broker_dispatch', 'broker_lane', 'broker_journal'])
      check(db.prepare('select count(*) n from ' + table + ' where id=?').get(id).n === 0);
    check(
      db
        .prepare('select count(*) n from broker_grant where owner=? or claim=? or invocation=?')
        .get(id, claim, invocation).n === 0,
    );
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  const after = lstatSync(path);
  check(before.dev === after.dev && before.ino === after.ino);
  const pool = verifyPoolMembership(rootJSON(join(ROOT, 'pool.json')), createPublicKey(poolKey));
  check(!pool.record.slots.some((s) => s.id === id));
}
async function verifyWithdrawnNow(p, r, poolKey) {
  const { readWithdrawnReservation, loadDispatchEnrollment, dispatchScopeHash } =
    await import('../supervised-broker.mjs');
  check(typeof readWithdrawnReservation === 'function');
  const { root, enrollment } = loadDispatchEnrollment(p.id);
  check(dispatchScopeHash(enrollment) === p.scopeHash && same(enrollment.request, r.candidate.request));
  const physical = readWithdrawnReservation(p.id);
  check(same({ ...physical, currentBoot: p.withdrawal.currentBoot }, p.withdrawal));
  const retirement = decode(readOwned(join(ROOT, 'pool-retirements', p.id + '.json'), 0o444, 16384));
  check(same(retirement, p.retirement));
  const permit = decode(readOwned(join(root, 'supervisor', 'release-permit.json'), 0o444, 16384));
  const authority = decode(readOwned(join(root, 'authority', 'verified-closure-receipt.json'), 0o600, 32768));
  check(
    permit.schema === 1 &&
      permit.scopeHash === p.scopeHash &&
      permit.source === 'taskservice-authority' &&
      permit.purpose === 'never-reserved-withdrawal' &&
      permit.receiptSha256 === r.canonicalClosure.canonicalClosureReceiptSha256 &&
      permit.managerInvocation === null &&
      permit.boot === physical.boot &&
      authority.scopeHash === p.scopeHash &&
      authority.boot === permit.boot &&
      same(authority.receipt, r.canonicalClosure),
  );
  const pool = verifyPoolMembership(rootJSON(join(ROOT, 'pool.json')), createPublicKey(poolKey));
  check(!pool.record.slots.some((s) => s.id === p.id));
}
export async function readRegisteredSuccessorEvidence(seed, descriptor, { origin, refPrefix, priorRecords = [] }) {
  if (descriptor.preRegistration)
    return readPreRegistrationEvidence(seed, descriptor, { origin, refPrefix, priorRecords });
  check(
    process.platform === 'linux' &&
      process.getuid() === 0 &&
      descriptor.registeredOnly === true &&
      descriptor.queueId === seed.queueId &&
      descriptor.devId === seed.devId &&
      descriptor.generation === seed.generation &&
      descriptor.attempt === 1,
  );
  const id = descriptor.id;
  check(/^[a-f0-9]{32}$/.test(id));
  rootMigrationDirectory(ABORT);
  for (const path of ['/etc/ocw-supervised', '/etc/ocw/provisioner', '/var/lib/ocw-registration-bootstrap'])
    rootMigrationDirectory(path);
  const finalEnvelope = decode(readOwned(finalPath(id), 0o400, 1024 * 1024));
  const physicalBytes = readOwned(join(ABORT, id + '.signed.json'), 0o400, 65536);
  const poolPublicKey = readOwned('/etc/ocw-supervised/pool-signing.pub', 0o444, 8192).toString('utf8');
  const registrationPublicKey = decode(
    readOwned('/var/lib/ocw-registration-bootstrap/registration-public.json', 0o444, 8192),
  ).publicKey;
  const evidence = {
    schema: 1,
    kind: descriptor.withdrawn ? 'registered-native-withdrawn-v1' : 'registered-never-native-v1',
    priorTaskSha256: seed.taskSha256,
    finalEnvelope,
    physicalBytesBase64: physicalBytes.toString('base64'),
    poolPublicKey,
    registrationPublicKey,
  };
  const r = validateRegisteredOriginRetirement(evidence, seed, refPrefix),
    p = r.physicalEnvelope.record;
  const retirementDir = join(ROOT, 'registration-retirements', id);
  rootMigrationDirectory(retirementDir);
  for (const [name, value] of [
    ['canonical-no-start.json', r.canonicalClosure],
    ['registry-release-request.json', r.releaseRequest],
    ['registry-release-receipt.json', r.releaseReceipt],
    ['registry-release-readback.json', r.readback],
  ])
    check(same(decode(readOwned(join(retirementDir, name), 0o600, 65536)), value));
  // The actual root-private native plan can contain credentials. Read it only
  // here and retain only compared public identity fields, never its raw bytes.
  const planBytes = readRootMigrationFile(join(ROOT, 'native-plans', id + '.json'), 2 * 1024 * 1024),
    plan = JSON.parse(planBytes);
  check(
    originDigest(planBytes) === p.planSha256 &&
      same(plan.candidate, r.candidate) &&
      plan.publicScope.bridge.rootScopeHash === p.scopeHash &&
      plan.publicScope.scope.stateVersion === p.controlStateVersion,
  );
  const controllerKey = createPublicKey(plan.sealed.dispatchEnrollment.supervisorControlPublicKey).export({
    format: 'der',
    type: 'spki',
  });
  check(controllerKey.toString('base64') === r.canonicalClosure.controllerSpkiDerBase64);
  const profile = rootJSON(join(ROOT, 'server-profiles', id + '.json'));
  check(
    profile.profileSha256 === r.registration.profileSha256 &&
      profile.pins.target.admissionId === id &&
      profile.pins.target.rootScopeHash === p.scopeHash &&
      same(profile.pins.request, r.candidate.request) &&
      profile.pins.stateVersion === p.controlStateVersion,
  );
  if (descriptor.withdrawn) await verifyWithdrawnNow(p, r, poolPublicKey);
  else verifyNoNativeNow(id, p.claimIdentity, p.invocation, poolPublicKey);
  const cfg = rootJSON('/etc/ocw/engineering-provisioner.json'),
    key = readOwned('/etc/ocw/provisioner/registration-key', 0o400, 8192);
  check(cfg.source.url === origin && createPublicKey(key).equals(createPublicKey(registrationPublicKey)));
  let ca;
  if (cfg.registrationCaSha256 !== null) {
    ca = readRootMigrationFile('/etc/ocw/provisioner/registration-ca.pem', 65536);
    check(originDigest(ca) === cfg.registrationCaSha256);
  }
  const client = engineeringRegistrationClient({
    origin: cfg.registrationOrigin,
    token: readOwned('/etc/ocw/provisioner/registration-token', 0o400, 8192).toString('utf8').trim(),
    privateKey: key,
    serverSpkiSha256: cfg.registrationServerSpkiSha256,
    ca,
  });
  const readback = await client.read(r.candidate, r.registration.profileSha256);
  check(same(readback, r.readback));
  if (descriptor.withdrawn) await verifyWithdrawnNow(p, r, poolPublicKey);
  else verifyNoNativeNow(id, p.claimIdentity, p.invocation, poolPublicKey);
  const prior = priorOriginBudget(seed, priorRecords);
  return {
    seedSha256: originDigest(JSON.stringify(seed)),
    registrationOnly: evidence,
    ...(prior.carried && { budget: makeOriginBudget(seed, priorRecords, null) }),
  };
}
