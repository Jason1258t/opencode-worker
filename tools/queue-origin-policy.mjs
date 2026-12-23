#!/usr/bin/env node
// Root-only active issuance pointer. Does not mutate tracker tasks or any prior grant.
import { join } from 'node:path';
import {
  originDigest,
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
