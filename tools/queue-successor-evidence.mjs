// Root-only, read-only composition of existing physical and canonical authority.
// Requires Stage2C's independent released-reservation observer.
import { readdirSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { registrationArchive, readRegistrationFile } from '../supervised-registration.mjs';
import { checkLaunchRoles } from '../supervised-launcher.mjs';
import * as engineering from '../src/common/index.mjs';
import { verifyRegistrationReceipt } from '../src/app/engineering-registration.mjs';
import { priorOriginBudget, makeOriginBudget } from '../src/common/origin-budget.mjs';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { loadDispatchEnrollment, dispatchScopeHash } from '../supervised-broker.mjs';
import { validateVerifiedClosureReceipt } from '../supervised-release-permit.mjs';
import {
  readOwned,
  decode,
  queryAuthority,
  validateAuthorityClientConfig,
} from '../supervised-authority-transport.mjs';
import { originDigest } from '../src/common/post-audit-origin.mjs';
import { rootMigrationDirectory } from '../src/common/engineering-migration.mjs';
const ROOT = '/var/lib/ocw-supervised';
const check = (x) => {
  if (!x) throw Error('successor-held');
};
export function retirementCandidates() {
  const dir = join(ROOT, 'pool-retirements');
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  rootMigrationDirectory(dir);
  return readdirSync(dir)
    .filter((n) => /^[a-f0-9]{32}\.json$/.test(n))
    .map((n) => {
      const value = decode(readOwned(join(dir, n), 0o444, 16384));
      check(n === value.id + '.json');
      return value;
    });
}
// Preserve reservations even if the request never got a response or usage.
// This ledger belongs to the released native gate, not to the candidate runner.
function readReleasedLedger(ctx, prior) {
  const { root, e, spec, scopeHash } = ctx;
  const dir = join(root, 'model-private'),
    path = join(dir, 'calls.db');
  const pinned = readRegistrationFile(join(root, 'ledger-identity.json'), 0, 4096);
  function custody() {
    const d = lstatSync(dir),
      f = lstatSync(path);
    check(
      d.isDirectory() &&
        d.uid === spec.gateUid &&
        (d.mode & 0o7777) === 0o700 &&
        f.isFile() &&
        f.nlink === 1 &&
        f.uid === spec.gateUid &&
        (f.mode & 0o7777) === 0o600 &&
        same(pinned.data, { scopeHash, directory: [d.dev, d.ino], file: [f.dev, f.ino] }),
    );
    return [d.dev, d.ino, f.dev, f.ino, f.size, f.mtimeMs, f.ctimeMs];
  }
  const before = custody(),
    db = new DatabaseSync(path, { readOnly: true });
  function read() {
    const gate = db.prepare('select identity from model_gate where id=1').get(),
      row = db
        .prepare('select model,limits_json,expires_at,calls,output_reserved from bounded_call_budget where id=1')
        .get();
    const identity = JSON.parse(gate.identity),
      slash = spec.descriptor.model.indexOf('/'),
      provider = spec.descriptor.model.slice(0, slash),
      model = spec.descriptor.model.slice(slash + 1),
      limits = JSON.parse(row.limits_json);
    check(
      slash > 0 &&
        same(identity.slice(0, 5), [scopeHash, e.request.executorId, provider, model, spec.descriptor.transport]) &&
        row.model === model &&
        limits.calls === 12 - prior.calls &&
        limits.outputTokens === 15000 - prior.outputReserved &&
        Number.isSafeInteger(row.expires_at) &&
        row.expires_at >= 0 &&
        [row.calls, row.output_reserved].every((v) => Number.isSafeInteger(v) && v >= 0) &&
        row.calls <= limits.calls &&
        row.output_reserved <= limits.outputTokens &&
        (row.calls === 0 || row.expires_at > 0),
    );
    const counts = db
      .prepare(
        'select count(*) as physicalCalls,coalesce(sum(case when ended is null then 1 else 0 end),0) as unresolvedCalls from quota_http_calls',
      )
      .get();
    // Free gateway's real provider/model may differ from its profile; exact
    // private pinned gate identity remains the authority for its budget.
    check(counts.physicalCalls <= row.calls);
    return {
      calls: row.calls,
      outputReserved: row.output_reserved,
      ...counts,
      ledgerIdentitySha256: pinned.hash,
      modelIdentitySha256: originDigest(gate.identity),
    };
  }
  try {
    db.exec('BEGIN');
    const value = read();
    db.exec('COMMIT');
    db.exec('BEGIN');
    check(
      same(value, read()) &&
        same(before, custody()) &&
        same(pinned, readRegistrationFile(join(root, 'ledger-identity.json'), 0, 4096)),
    );
    db.exec('COMMIT');
    return value;
  } finally {
    db.close();
  }
}
function readDispatchedStop(ctx, physical) {
  const { root, e, spec, scopeHash } = ctx;
  const read = (name, max = 65536) => readRegistrationFile(join(root, name + '.json'), 0, max);
  const stop = read('operator/stop-artifact', engineering.ENGINEERING_EVIDENCE_BYTES),
    c = stop.data;
  const pins = read('execution-pins').data,
    roles = checkLaunchRoles(read('launch-roles').data, ctx);
  const manifest = read('engineering-route', 16384),
    ready = read('engineering-ready', 8192).data;
  engineering.verifyEngineeringRouteManifest({
    manifest: manifest.data,
    ready,
    manifestSha256: manifest.hash,
    scopeHash,
    e,
    roles: { ...roles, gateUid: spec.gateUid, runnerGid: spec.documents.runnerGid },
    pins,
    fresh: false,
  });
  engineering.engineeringRecoveryPin({
    scopeHash,
    manifestSha256: manifest.hash,
    release: { adapterSha256: c.recovery?.adapterSha256, workerRevision: c.recovery?.workerRevision },
    recovery: c.recovery,
  });
  check(
    c.action === 'collect-stop' &&
      c.scopeHash === scopeHash &&
      c.boot === physical.boot &&
      c.invocation === physical.managerInvocation &&
      c.pid === physical.pid &&
      c.dispatchedNoEffect === true &&
      lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false }),
  );
  const absent = (name) => !lstatSync(join(root, name), { throwIfNoEntry: false });
  check(
    ['engineering-prepared', 'engineering-receipt', 'effect', 'approval', 'check'].every((n) =>
      absent('operator/' + n + '.json'),
    ),
  );
  const intents = join(root, 'engineering-writer', 'intents'),
    dir = lstatSync(intents);
  check(
    dir.isDirectory() &&
      dir.uid === e.controllerUid &&
      (dir.mode & 0o7777) === 0o700 &&
      readdirSync(intents).length === 0,
  );
  const failed = c.dispatchedFailureNoResult === true;
  if (failed) {
    check(
      typeof engineering.validDispatchedEngineeringFailure === 'function' &&
        engineering.validDispatchedEngineeringFailure(c, e) &&
        absent('runner/ordinary-review.json') &&
        absent('operator/dispatched-stop-request.json') &&
        absent('operator/artifact.json'),
    );
    const req = read('operator/dispatched-failure-stop-request').data;
    check(
      req.id === e.admission.id &&
        req.scopeHash === scopeHash &&
        req.claimIdentity === e.request.claimIdentity &&
        req.invocation === e.request.invocation &&
        req.managerInvocation === c.invocation &&
        req.pid === c.pid &&
        req.boot === c.boot &&
        same(req.failureEvidence, c.failureEvidence) &&
        req.artifactSha256 === originDigest(JSON.stringify(c.artifact)),
    );
  } else {
    const original = read('operator/artifact', engineering.ENGINEERING_EVIDENCE_BYTES).data,
      req = read('operator/dispatched-stop-request').data;
    const descriptor = engineering.engineeringDescriptor({
      taskRef: e.ref,
      devId: e.devId,
      request: e.request,
      files: spec.documents.files.map((f) => f.path),
    });
    check(
      original.action === 'collect' &&
        original.scopeHash === scopeHash &&
        original.boot === c.boot &&
        original.invocation === c.invocation &&
        original.pid === c.pid &&
        same(original.artifact, c.artifact) &&
        req.scopeHash === scopeHash &&
        req.managerInvocation === c.invocation &&
        req.pid === c.pid &&
        req.artifactSha256 === engineering.engineeringArtifactHash(descriptor, c.artifact),
    );
  }
  return {
    schema: 1,
    kind: failed ? 'dispatched-failure-no-result' : 'dispatched-no-effect',
    scopeHash,
    stopArtifactSha256: stop.hash,
    recoverySha256: originDigest(JSON.stringify(c.recovery)),
    failureEvidenceSha256: failed ? originDigest(JSON.stringify(c.failureEvidence)) : null,
  };
}
export async function readSuccessorEvidence(seed, retirement, { origin, refPrefix, priorRecords = [] }) {
  check(
    process.platform === 'linux' &&
      process.getuid() === 0 &&
      retirement?.schema === 1 &&
      retirement.queueId === seed.queueId &&
      retirement.devId === seed.devId &&
      retirement.generation === seed.generation &&
      retirement.attempt === 1 &&
      ['never-admitted', 'stopped'].includes(retirement.kind) &&
      retirement.physical === 'released',
  );
  const { root, enrollment: e } = loadDispatchEnrollment(retirement.id);
  check(
    dispatchScopeHash(e) === retirement.scopeHash &&
      e.ref === refPrefix + seed.devId &&
      e.taskServiceOrigin === origin &&
      e.request.queueId === seed.queueId &&
      e.request.project === seed.project &&
      e.request.generation === seed.generation &&
      e.request.attempt === 1 &&
      e.request.expectedRev === seed.rev &&
      e.request.profileId === 'bounded-engineering-v1' &&
      e.request.claimIdentity === retirement.claimIdentity &&
      e.request.invocation === retirement.invocation &&
      e.request.executorId === retirement.executorId,
  );
  const authority = join(root, 'authority'),
    supervisor = join(root, 'supervisor');
  const cached = decode(readOwned(join(authority, 'verified-closure-receipt.json'), 0o600, 32768));
  const permit = decode(readOwned(join(supervisor, 'release-permit.json'), 0o444, 16384));
  check(
    cached.schema === 1 &&
      cached.scopeHash === retirement.scopeHash &&
      cached.boot === permit.boot &&
      permit.schema === 1 &&
      permit.scopeHash === retirement.scopeHash &&
      permit.source === 'taskservice-authority' &&
      permit.receiptSha256 === retirement.canonicalClosureSha256 &&
      ((permit.purpose === 'unused-revocation' && permit.managerInvocation === null) ||
        (retirement.kind === 'stopped' &&
          permit.purpose === 'terminal-or-revocation' &&
          /^[a-f0-9]{32}$/.test(permit.managerInvocation ?? ''))),
  );
  const config = validateAuthorityClientConfig(decode(readOwned(join(authority, 'client.json'), 0o600, 8192)));
  const caPath = join(authority, 'ca.pem'),
    ca = lstatSync(caPath, { throwIfNoEntry: false }) ? readOwned(caPath, 0o444, 65536) : undefined;
  const receipt = validateVerifiedClosureReceipt(
    await queryAuthority(e, config.token, ca, retirement.kind, retirement.completionId),
    e,
    retirement.kind,
    retirement.completionId,
  );
  check(same(receipt, cached.receipt) && receipt.canonicalClosureReceiptSha256 === retirement.canonicalClosureSha256);
  const { readReleasedReservation } = await import('../supervised-broker.mjs');
  check(typeof readReleasedReservation === 'function');
  const physical = readReleasedReservation(retirement.id);
  check(
    physical.released === true &&
      physical.scopeHash === retirement.scopeHash &&
      physical.boot === cached.boot &&
      physical.managerInvocation === permit.managerInvocation &&
      (physical.managerInvocation === null ? physical.pid === null : /^[1-9][0-9]*$/.test(physical.pid ?? '')) &&
      same(loadDispatchEnrollment(retirement.id).enrollment, e),
  );
  // The retired physical record remains root-authenticated; fresh supervisor
  // inspection rechecks it even if current boot has changed.
  const prior = priorOriginBudget(seed, priorRecords);
  let dispatchedStop, budget;
  if (physical.managerInvocation !== null) {
    const ctx = registrationArchive(retirement.id);
    check(same(ctx.e, e));
    const actors = decode(
      readOwned(join(ROOT, 'pool-retirements', retirement.id + '.actors-stopped.json'), 0o444, 16384),
    );
    check(
      same(actors, {
        schema: 1,
        id: retirement.id,
        scopeHash: retirement.scopeHash,
        physical: 'released',
        actors: 'stopped',
      }),
    );
    const candidate = decode(readOwned(join(root, 'candidate.json'), 0o444, 1048576));
    const registration = decode(readOwned(join(root, 'provisioner-registration.json'), 0o444, 16384));
    const release = verifyRegistrationReceipt(
      decode(readOwned(join(root, 'provisioner-released.json'), 0o444, 16384)),
      candidate,
      registration.profileSha256,
    );
    check(same(candidate.request, e.request) && same(candidate.admission, e.admission) && release.state === 'released');
    dispatchedStop = readDispatchedStop(ctx, physical);
    budget = makeOriginBudget(seed, priorRecords, physical, readReleasedLedger(ctx, prior));
    check(
      same(physical, readReleasedReservation(retirement.id)) && same(dispatchedStop, readDispatchedStop(ctx, physical)),
    );
  } else if (
    prior.carried ||
    (retirement.kind === 'stopped' && lstatSync(join(root, 'candidate.json'), { throwIfNoEntry: false }))
  )
    budget = makeOriginBudget(seed, priorRecords, physical);
  return {
    seedSha256: originDigest(JSON.stringify(seed)),
    retirement,
    receipt,
    physical,
    ...(dispatchedStop && { dispatchedStop }),
    ...(budget && { budget }),
  };
}
