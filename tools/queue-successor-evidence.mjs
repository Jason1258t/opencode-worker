// Root-only, read-only composition of existing physical and canonical authority.
// Requires Stage2C's independent released-reservation observer.
import { readdirSync, lstatSync } from 'node:fs';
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
export async function readSuccessorEvidence(seed, retirement, { origin, refPrefix }) {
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
      permit.purpose === 'unused-revocation' &&
      permit.managerInvocation === null,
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
      physical.pid === null &&
      same(loadDispatchEnrollment(retirement.id).enrollment, e),
  );
  // The retired physical record remains root-authenticated; fresh supervisor
  // inspection rechecks it even if current boot has changed.
  return { seedSha256: originDigest(JSON.stringify(seed)), retirement, receipt, physical };
}
