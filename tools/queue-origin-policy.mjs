#!/usr/bin/env node
// Root-only active issuance pointer. Does not mutate tracker tasks or any prior grant.
import { join } from 'node:path';
import { sign } from 'node:crypto';
import { createTaskServiceQueueReader } from '../task-service-client.mjs';
import { readAuditManifest } from './queue-route-audit.mjs';
import { readRootMigrationFile, rootMigrationDirectory } from '../src/common/engineering-migration.mjs';
import {
  originDigest,
  originFilename,
  readPostAuditOrigins,
  validateExistingOpenAuthorization,
  validateOriginPolicy,
  policyEpochFilename,
  policyActivationFilename,
  nextPolicyActivation,
  successorEpochFilename,
} from '../src/common/post-audit-origin.mjs';
import {
  requireOrigin as require,
  privateOriginFile,
  loadOriginSpec,
  originContext,
  withOriginPolicyLock,
  activeOriginSigner,
  checkOriginSigner,
  publishIdempotentOrigin,
  publishOrigin,
  signerMappingPath,
} from './origin-policy-io.mjs';

function expect(history, revision, digest) {
  require(
    /^(0|[1-9][0-9]*)$/.test(revision) &&
      Number.isSafeInteger(Number(revision)) &&
      Number(revision) === history.revision &&
      digest === history.activeDigest,
  );
}
const summary = (h) => ({
  ok: true,
  activePolicySha256: h.activeDigest,
  revision: h.revision,
  activationSha256: h.activationSha256,
  projects: h.active.policy.projects,
  activated: [...h.activated.keys()],
});
async function change(spec, op, args) {
  return withOriginPolicyLock(spec, async () => {
    let { dir, gate, digest, history } = originContext(spec);
    if (op === 'expand') {
      const [policyFile, signer, expectedRevision, expectedDigest] = args;
      require(args.length === 4);
      expect(history, expectedRevision, expectedDigest);
      const policy = JSON.parse(privateOriginFile(policyFile)),
        parsed = validateOriginPolicy(policy, gate, digest);
      const target = originDigest(JSON.stringify(policy));
      require(
        !history.activated.has(target) &&
          history.active.policy.projects.every((p) => policy.projects.includes(p)) &&
          history.active.policy.trackerSiteUrl === policy.trackerSiteUrl,
      );
      checkOriginSigner(signer, parsed);
      // Immutable staging before CAS publication. A crash here leaves an inactive
      // epoch, never permission to issue. Exact retry reuses bytes, not a new identity.
      publishIdempotentOrigin(join(dir, policyEpochFilename(target)), policy, spec.observationDir, spec.gid);
      publishIdempotentOrigin(
        signerMappingPath(spec, target),
        { schema: 1, policySha256: target, signingKeyFile: signer },
        spec.observationDir,
      );
      history = originContext(spec).history;
      expect(history, expectedRevision, expectedDigest);
      activeOriginSigner(spec, history, target);
      const event = nextPolicyActivation(history, target, 'expand', digest);
      publishOrigin(join(dir, policyActivationFilename(event.revision)), event, spec.observationDir, spec.gid);
    } else if (op === 'rollback') {
      const [target, expectedRevision, expectedDigest] = args;
      require(args.length === 3);
      expect(history, expectedRevision, expectedDigest);
      require(history.activated.has(target));
      activeOriginSigner(spec, history, target);
      const event = nextPolicyActivation(history, target, 'rollback', digest);
      publishOrigin(join(dir, policyActivationFilename(event.revision)), event, spec.observationDir, spec.gid);
    } else if (op === 'authorize-existing') {
      // Explicit operator authorization of one exact pre-cut unstarted
      // canonical record. This method only reads TaskService and signs the
      // verified open incarnation; it cannot edit, enqueue, or release it.
      const [idArg, project, revArg, createdArg, profileId, expectedRevision, expectedDigest] = args;
      require(args.length === 7 && [idArg, revArg, createdArg].every((v) => /^[1-9][0-9]*$/.test(v)));
      expect(history, expectedRevision, expectedDigest);
      const devId = Number(idArg),
        rev = Number(revArg),
        createdAt = Number(createdArg);
      require([devId, rev, createdAt].every(Number.isSafeInteger) && history.active.policy.projects.includes(project));
      const audit = readAuditManifest(spec.auditPath);
      require(
        audit.report.manifestSha256 === gate.auditManifestSha256 &&
          audit.report.reportSha256 === gate.auditReportSha256 &&
          !audit.report.conflicts.includes(devId) &&
          !audit.report.queued.some((r) => r.devId === devId) &&
          !audit.report.inventory.some((r) => r.devId === devId || r.jsonDevId === devId) &&
          !audit.report.diagnostics.some((d) =>
            [String(devId), devId].some((v) => d.evidenceIdSha256 === originDigest(JSON.stringify([v]))),
          ),
      );
      const records = readPostAuditOrigins(dir, gate, digest, { readRootMigrationFile, rootMigrationDirectory });
      require(!records.some((r) => r.seed.devId === devId));
      const parsed = history.active,
        ref = parsed.refPrefix + devId;
      const reader = createTaskServiceQueueReader({
        url: parsed.origin,
        token: privateOriginFile(spec.readerTokenFile).toString().trim(),
        readRetries: 2,
      });
      const open = await reader.get(ref),
        verified = await reader.get(ref),
        authorizedAt = Date.now();
      require(JSON.stringify(open) === JSON.stringify(verified));
      const payload = {
        schema: 1,
        kind: 'existing-open-authorization-v1',
        gateSha256: digest,
        policySha256: history.activeDigest,
        devId,
        ref,
        project,
        createdAt,
        rev,
        openSha256: originDigest(JSON.stringify(open)),
        profileId,
        checklistSha256: originDigest(JSON.stringify(open.checklist)),
        authorizedAt,
        expiresAt: authorizedAt + 30 * 60 * 1000,
      };
      const key = activeOriginSigner(spec, history);
      const authorization = {
        payload,
        signature: sign(null, Buffer.from(JSON.stringify(payload)), key).toString('base64url'),
      };
      validateExistingOpenAuthorization(authorization, gate, parsed, open, authorizedAt);
      publishOrigin(
        join(spec.observationDir, originFilename(ref)),
        { origin: parsed.origin, openObservedAt: authorizedAt, open, authorization },
        spec.observationDir,
      );
      return {
        ...summary(history),
        authorized: {
          devId,
          project,
          rev,
          createdAt,
          profileId,
          authorizedAt,
          expiresAt: payload.expiresAt,
          openSha256: payload.openSha256,
          checklistSha256: payload.checklistSha256,
        },
      };
    } else if (op === 'successors') {
      const [expectedRevision, expectedDigest] = args;
      require(args.length === 2);
      expect(history, expectedRevision, expectedDigest);
      const value = { schema: 1, gateSha256: digest, policySha256: history.activeDigest, enabled: true };
      publishIdempotentOrigin(
        join(dir, successorEpochFilename(history.activeDigest, history.baseDigest)),
        value,
        spec.observationDir,
        spec.gid,
      );
    } else require(false);
    return summary(originContext(spec).history);
  });
}
try {
  const [op, specPath, ...args] = process.argv.slice(2);
  const spec = loadOriginSpec(specPath);
  if (op === 'status') {
    require(args.length === 0);
    console.log(JSON.stringify(summary(originContext(spec).history)));
  } else console.log(JSON.stringify(await change(spec, op, args)));
} catch {
  console.error(JSON.stringify({ ok: false, reason: 'origin-policy-held' }));
  process.exitCode = 1;
}
