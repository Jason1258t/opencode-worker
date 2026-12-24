// Root read-only absence recheck + explicit one-time tombstone producer.
// A pre-registration candidate is NOT a registered/never-admitted native scope.
import { createPublicKey, createPrivateKey, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { loadOriginSpec, originContext, privateOriginFile } from './origin-policy-io.mjs';
import { writeOnce } from '../supervised-broker.mjs';
import { verifyNoNativeNow } from './queue-registered-successor.mjs';
import { readOwned, decode } from '../supervised-authority-transport.mjs';
import { readRootMigrationFile, rootMigrationDirectory } from '../src/common/engineering-migration.mjs';
import { readPostAuditOrigins, originDigest, originMatches } from '../src/common/post-audit-origin.mjs';
import { validatePreRegistrationRetirement } from '../src/common/registered-origin-retirement.mjs';
import { priorOriginBudget } from '../src/common/origin-budget.mjs';
import { canonicalEngineeringJson } from '../src/common/engineering-scope.mjs';
import { verifyPoolMembership, dynamicPoolValue } from '../src/common/pool-membership.mjs';
import { ordinarySourceMarker } from '../ordinary-task-service.mjs';
import { engineeringRegistrationClient } from '../src/app/engineering-registration.mjs';
import { createTaskServiceQueueReader } from '../task-service-client.mjs';
const ROOT = '/var/lib/ocw-supervised',
  DIR = join(ROOT, 'pre-registration-retirements'),
  poolKeyPath = '/etc/ocw-supervised/pool-signing.pub';
const serverEvidenceDir = join(ROOT, 'pre-registration-abort-evidence');
const serverEvidence = (id) => join(serverEvidenceDir, id + '.server.json');
const check = (x) => {
  if (!x) throw Error('Pre-registration retirement held');
};
const poolKey = () => readOwned(poolKeyPath, 0o444, 8192).toString('utf8');
const json = (p, mode = 0o444, max = 1048576) => decode(readOwned(p, mode, max));
const tomb = (id) => join(DIR, id + '.signed.json');
const rootCandidate = (c) => {
  check(/^[a-f0-9]{64}$/.test(c.input?.key));
  return join(ROOT, 'candidates', c.input.key + '.json');
};
export function preRegistrationRetirementCandidates() {
  if (!lstatSync(DIR, { throwIfNoEntry: false })) return [];
  rootMigrationDirectory(DIR);
  return readdirSync(DIR)
    .filter((n) => /^[a-f0-9]{32}\.signed\.json$/.test(n))
    .map((n) => {
      const r = json(join(DIR, n), 0o400).record;
      check(r.kind === 'pre-registration-cancelled-v1' && n === r.id + '.signed.json');
      const q = r.candidate.request;
      return {
        schema: 1,
        registeredOnly: true,
        preRegistration: true,
        id: r.id,
        kind: 'never-admitted',
        queueId: q.queueId,
        devId: r.candidate.input.devId,
        generation: q.generation,
        attempt: q.attempt,
      };
    });
}
function verifyPreRegistrationPhysical(c, key) {
  const id = c.admission.id;
  for (const path of [
    join(ROOT, 'native-plans', id + '.json'),
    join(ROOT, 'server-profiles', id + '.json'),
    join(ROOT, 'native-staging', id),
    join(ROOT, 'pool-retirements', id + '.json'),
  ])
    check(!lstatSync(path, { throwIfNoEntry: false }));
  verifyNoNativeNow(id, c.request.claimIdentity, c.request.invocation, key);
}
async function registryAbsence(c, controlId) {
  const cfg = json('/etc/ocw/engineering-provisioner.json');
  let ca;
  if (cfg.registrationCaSha256 !== null) {
    ca = readRootMigrationFile('/etc/ocw/provisioner/registration-ca.pem', 65536);
    check(originDigest(ca) === cfg.registrationCaSha256);
  }
  const client = engineeringRegistrationClient({
    origin: cfg.registrationOrigin,
    token: readOwned('/etc/ocw/provisioner/registration-token', 0o400, 8192).toString('utf8').trim(),
    privateKey: readOwned('/etc/ocw/provisioner/registration-key', 0o400, 8192),
    serverSpkiSha256: cfg.registrationServerSpkiSha256,
    ca,
  });
  const control = join(ROOT, controlId),
    candidate = json(join(control, 'candidate.json')),
    profile = json(join(control, 'provisioner-registration.json')),
    released = json(join(control, 'provisioner-released.json'));
  const healthy = await client.read(candidate, profile.profileSha256);
  check(
    healthy?.state === 'released' &&
      same({ ...released, replayed: healthy.replayed }, healthy) &&
      (await client.read(c, '0'.repeat(64))) === null &&
      (await client.read(c, '0'.repeat(64))) === null,
  );
  return {
    schema: 1,
    admissionId: c.admission.id,
    state: 'absent',
    positiveControlAdmissionId: controlId,
    positiveControlReceiptSha256: originDigest(JSON.stringify(released)),
  };
}
export async function readPreRegistrationEvidence(old, descriptor, { origin, refPrefix, priorRecords = [] }) {
  check(
    process.platform === 'linux' &&
      process.getuid() === 0 &&
      descriptor.preRegistration &&
      descriptor.queueId === old.queueId,
  );
  rootMigrationDirectory(DIR);
  const evidence = {
    schema: 1,
    kind: 'pre-registration-cancelled-v1',
    priorTaskSha256: old.taskSha256,
    finalEnvelope: json(tomb(descriptor.id), 0o400),
    poolPublicKey: poolKey(),
  };
  const r = validatePreRegistrationRetirement(evidence, old, refPrefix);
  const raw = readOwned(rootCandidate(r.candidate), 0o444, 1048576);
  check(
    originDigest(raw) === r.candidateJournalSha256 &&
      same(decode(raw), r.candidate) &&
      json('/etc/ocw/engineering-provisioner.json').source.url === origin,
  );
  rootMigrationDirectory(serverEvidenceDir);
  check(same(json(serverEvidence(r.id), 0o400, 32768), r.serverAbsence));
  verifyPreRegistrationPhysical(r.candidate, evidence.poolPublicKey);
  check(same(await registryAbsence(r.candidate, r.registryAbsent.positiveControlAdmissionId), r.registryAbsent));
  verifyPreRegistrationPhysical(r.candidate, evidence.poolPublicKey);
  check(!priorOriginBudget(old, priorRecords).carried);
  return { seedSha256: originDigest(JSON.stringify(old)), registrationOnly: evidence };
}
async function localProof(spec, gate, digest, old, c, key) {
  const cfg = json('/etc/ocw/engineering-provisioner.json'),
    dc = json('/etc/ocw-direct/config.json', 0o640);
  check(cfg.stateDir === gate.stateDir && cfg.migrationPath === spec.gatePath);
  const l = JSON.parse(
    execFileSync(
      '/usr/bin/setpriv',
      [
        '--reuid=' + cfg.controllerUid,
        '--regid=' + cfg.controllerGid,
        '--clear-groups',
        '--no-new-privs',
        '--',
        '/usr/bin/node',
        '/opt/opencode-worker/src/app/engineering-provisioner.mjs',
        'read-local',
        JSON.stringify({
          stateDir: cfg.stateDir,
          uid: cfg.controllerUid,
          migrationDigest: digest,
          sourceMarker: ordinarySourceMarker(cfg.source),
        }),
      ],
      { encoding: 'utf8', timeout: 8000 },
    ),
  );
  const p = verifyPoolMembership(json(join(ROOT, 'pool.json')), createPublicKey(key)),
    marker = dynamicPoolValue(p),
    t = l.tasks.find((t) => t.id === old.queueId);
  check(
    l.paused === true &&
      l.controlVersion > 0 &&
      l.poolMarker === marker &&
      l.poolHistory?.version === p.record.version &&
      l.poolHistory.digest === originDigest(marker) &&
      p.record.slots.length === 0 &&
      !l.intentIds.includes(c.admission.id) &&
      t?.status === 'pending' &&
      t.attempts.length === 0 &&
      originDigest(JSON.stringify(t)) === old.taskSha256,
  );
  const status = await (
    await fetch('http://' + dc.host + ':' + (dc.port ?? 8790) + '/status', {
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: { authorization: 'Bearer ' + dc.token },
    })
  ).json();
  check(
    status.paused === true &&
      status.running === null &&
      Number.isSafeInteger(status.updatePauseEpoch) &&
      Object.values(status.activeByProvider ?? {}).every((x) => x === null),
  );
  for (const unit of ['ocw-engineering-provisioner.timer', 'ocw-engineering-provisioner.service']) {
    const state = execFileSync('/usr/bin/systemctl', ['show', '--value', '-p', 'ActiveState', unit], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    check(['inactive', 'failed'].includes(state));
  }
  return {
    schema: 1,
    poolSha256: originDigest(marker),
    controlStateVersion: l.controlVersion,
    controlEpoch: status.updatePauseEpoch,
    localTaskSha256: old.taskSha256,
    localTaskStatus: 'pending',
    attempts: 0,
    nativePathsAbsent: true,
    brokerAbsent: true,
    poolAbsent: true,
  };
}
async function seal(specPath, devId, id, controlId, absencePath, nextCommit) {
  check(
    process.platform === 'linux' &&
      process.getuid() === 0 &&
      /^[a-f0-9]{32}$/.test(id) &&
      /^[a-f0-9]{32}$/.test(controlId) &&
      /^[a-f0-9]{40}$/.test(nextCommit) &&
      readFileSync('/opt/opencode-worker/REVISION', 'utf8').trim() === nextCommit,
  );
  const spec = loadOriginSpec(specPath),
    { gate, dir, digest, history } = originContext(spec),
    records = readPostAuditOrigins(dir, gate, digest, { readRootMigrationFile, rootMigrationDirectory }),
    p = records
      .filter((p) => p.seed.devId === devId)
      .sort((a, b) => a.seed.generation - b.seed.generation)
      .at(-1),
    old = p.seed;
  check(
    !gate.heldDevIds.includes(devId) &&
      history.active.allowSuccessors === true &&
      old.project === 'opencode-worker' &&
      !priorOriginBudget(old, records).carried,
  );
  const matches = readdirSync(join(ROOT, 'candidates'))
    .filter((n) => /^[a-f0-9]{64}\.json$/.test(n))
    .map((n) => json(join(ROOT, 'candidates', n)))
    .filter((c) => c.admission.id === id);
  check(matches.length === 1);
  const c = matches[0],
    raw = readOwned(rootCandidate(c), 0o444, 1048576),
    key = poolKey(),
    reader = createTaskServiceQueueReader({
      url: history.active.origin,
      token: privateOriginFile(spec.readerTokenFile).toString().trim(),
      readRetries: 2,
    }),
    ref = history.active.refPrefix + devId;
  const canonicalQueued = await reader.get(ref);
  check(originMatches({ ...canonicalQueued, id: devId, status: canonicalQueued.state }, p));
  rootMigrationDirectory(serverEvidenceDir);
  check(absencePath === serverEvidence(id));
  const serverAbsence = json(absencePath, 0o400, 32768);
  check(Date.now() - serverAbsence.verifiedAt < 30 * 60 * 1000);
  verifyPreRegistrationPhysical(c, key);
  const physical = await localProof(spec, gate, digest, old, c, key),
    registryAbsent = await registryAbsence(c, controlId);
  check(
    same(physical, await localProof(spec, gate, digest, old, c, key)) && same(canonicalQueued, await reader.get(ref)),
  );
  verifyPreRegistrationPhysical(c, key);
  const record = {
    schema: 1,
    kind: 'pre-registration-cancelled-v1',
    id,
    candidate: c,
    candidateJournalSha256: originDigest(raw),
    canonicalQueued,
    registryAbsent,
    physical,
    serverAbsence,
    nextSourceCommit: nextCommit,
    verifiedAt: Date.now(),
  };
  const privateKey = createPrivateKey(readOwned('/etc/ocw-supervised/pool-signing.key', 0o400, 8192));
  check(createPublicKey(privateKey).equals(createPublicKey(key)));
  const envelope = {
    record,
    signature: sign(null, Buffer.from(canonicalEngineeringJson(record)), privateKey).toString('base64'),
  };
  validatePreRegistrationRetirement(
    { schema: 1, kind: record.kind, priorTaskSha256: old.taskSha256, finalEnvelope: envelope, poolPublicKey: key },
    old,
    history.active.refPrefix,
  );
  if (!lstatSync(DIR, { throwIfNoEntry: false })) mkdirSync(DIR, { mode: 0o700 });
  rootMigrationDirectory(DIR);
  writeOnce(DIR, id + '.signed.json', envelope, 0o400);
  console.log(
    JSON.stringify({
      ok: true,
      id,
      devId,
      kind: record.kind,
      sha256: originDigest(readOwned(tomb(id), 0o400, 1048576)),
      nextSourceCommit: nextCommit,
    }),
  );
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [op, spec, devId, id, control, absence, next, ...rest] = process.argv.slice(2);
    check(op === 'seal' && rest.length === 0 && /^[1-9]\d*$/.test(devId));
    await seal(spec, Number(devId), id, control, absence, next);
  } catch {
    console.error(JSON.stringify({ ok: false, reason: 'pre-registration-retirement-held' }));
    process.exitCode = 1;
  }
}
