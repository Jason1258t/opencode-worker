import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import {
  constants,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import {
  ENGINEERING_PROFILE,
  engineeringArtifactHash,
  engineeringDescriptor,
  validateEngineeringEffect,
} from '../common/index.mjs';

// Trusted controller/effect-authority code. Run in separate identities. The runner
// supplies only artifact data; never expose these adapters or credentials to it.
const protocol = 'ordinary-engineering-check-v1';
const receiptProtocol = 'ocw-engineering-effect-v1';
const sha = (v) => createHash('sha256').update(v).digest('hex');
const bytes = (v) => Buffer.from(JSON.stringify(v));
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), keys.split(',').sort());
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const commitId = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const deny = () => {
  throw Error('Engineering effect held');
};
const check = (v) => {
  if (!v) deny();
};
const keyAt = (p, index) => createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(p[index], 'base64') });
const keyPin = (key) => key.export({ type: 'spki', format: 'der' }).toString('base64');
const signRecord = (record, key) => sign(null, bytes(record), key).toString('base64');
function verified(message, signature, key) {
  check(typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(signature));
  const decoded = Buffer.from(signature, 'base64');
  check(
    decoded.length === 64 && decoded.toString('base64') === signature && verify(null, bytes(message), key, decoded),
  );
}
function requireKey(privateKey, p, index) {
  check(
    privateKey?.type === 'private' &&
      privateKey.asymmetricKeyType === 'ed25519' &&
      createPublicKey(privateKey).equals(keyAt(p, index)),
  );
}

function pinned(context, artifact) {
  const { request, devId, taskRef, files, scopeHash, pairScope: p, reportId, requiredChecks } = context;
  const descriptor = engineeringDescriptor({ taskRef, devId, request, files });
  const artifactSha256 = engineeringArtifactHash(descriptor, artifact);
  const scope = request.engineeringScope;
  check(
    request.profileId === ENGINEERING_PROFILE &&
      hex(scopeHash) &&
      pos(reportId) &&
      Array.isArray(p) &&
      p.length === 19 &&
      p.slice(0, 3).every((v) => typeof v === 'string' && v.length > 0) &&
      new Set(p.slice(0, 3)).size === 3 &&
      same(p.slice(3, 13), [
        devId,
        request.project,
        request.branch,
        request.queueId,
        request.generation,
        request.attempt,
        request.expectedRev,
        request.invocation,
        descriptor.sourceCommit,
        null,
      ]) &&
      typeof p[13] === 'string' &&
      p[13].length > 0 &&
      same(p[18], scope) &&
      Array.isArray(requiredChecks) &&
      requiredChecks.length > 0 &&
      requiredChecks.length <= 16 &&
      requiredChecks.every(
        (v, i) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,60}$/.test(v) && (i === 0 || requiredChecks[i - 1] < v),
      ),
  );
  const roleKeys = p.slice(14, 18).map((_, i) => keyAt(p, i + 14));
  check(roleKeys.every((k) => k.asymmetricKeyType === 'ed25519') && new Set(roleKeys.map(keyPin)).size === 4);
  return { descriptor, artifactSha256, scope, p };
}
function proposed(context, artifact, resultCommit) {
  const { descriptor, artifactSha256, scope, p } = pinned(context, artifact);
  const effect = validateEngineeringEffect(context.request, context.devId, descriptor, artifact, {
    kind: 'git-branch-created-v1',
    repository: descriptor.repository,
    destinationRef: descriptor.destinationRef,
    sourceCommit: descriptor.sourceCommit,
    resultCommit,
    artifactSha256,
    scopeSha256: scope.scopeSha256,
  });
  const r = context.request;
  return {
    effect,
    checkScope: {
      protocol,
      receipt: {
        schema: 1,
        state: 'current',
        holder: 'ocworker',
        devId: context.devId,
        project: r.project,
        queueId: r.queueId,
        generation: r.generation,
        attempt: r.attempt,
        claimIdentity: r.claimIdentity,
        committedRev: r.expectedRev + 1,
      },
      invocation: r.invocation,
      reportId: context.reportId,
      commit: descriptor.sourceCommit,
      artifact: artifactSha256,
      num: 1,
      criterion: p[13],
      engineeringScope: scope,
      effect,
    },
  };
}
function ticket(context, artifact, prepared, approval, now = Date.now(), historical = false) {
  const expected = proposed(context, artifact, prepared.effect.resultCommit);
  check(same(expected.effect, prepared.effect) && exact(approval, 'scope,operatorSignature'));
  const { scope, operatorSignature } = approval;
  const { issuedAt, validUntil, ...binding } = scope;
  check(
    same(binding, expected.checkScope) &&
      pos(issuedAt) &&
      pos(validUntil) &&
      validUntil > issuedAt &&
      validUntil - issuedAt <= 90000 &&
      (historical || (issuedAt <= now && now < validUntil)),
  );
  const p = context.pairScope;
  verified(['ordinary-operator-v1', p[2], p[1], p[5], scope], operatorSignature, keyAt(p, 14));
  return expected;
}
function repository(descriptor, observed, tip) {
  check(
    exact(observed, 'repository,originRepository,baseCommit,destinationRef,destinationTip') &&
      observed.repository === descriptor.repository &&
      observed.originRepository === descriptor.repository &&
      observed.baseCommit === descriptor.sourceCommit &&
      observed.destinationRef === descriptor.destinationRef &&
      observed.destinationTip === tip,
  );
}
function exactCommit(descriptor, artifact, resultCommit, observed) {
  check(
    exact(observed, 'commit,parents,changes') &&
      observed.commit === resultCommit &&
      commitId(resultCommit) &&
      same(observed.parents, [descriptor.sourceCommit]) &&
      resultCommit !== descriptor.sourceCommit &&
      Array.isArray(observed.changes) &&
      observed.changes.length === artifact.changes.length,
  );
  const expected = artifact.changes
    .map(({ file, before, after }) => ({ file, before, after, beforeMode: '100644', afterMode: '100644' }))
    .sort((a, b) => (a.file < b.file ? -1 : 1));
  check(same(observed.changes, expected));
}

function semanticBinding(context, effect) {
  return {
    profileId: ENGINEERING_PROFILE,
    scopeSha256: effect.scopeSha256,
    artifactSha256: effect.artifactSha256,
    resultCommit: effect.resultCommit,
    checks: context.requiredChecks.map((id) => ({ id, result: 'passed' })),
  };
}
async function verifiedSemantic(context, effect, semanticReceipt, semanticCheck) {
  check(
    exact(semanticReceipt, 'binding,proof') &&
      same(semanticReceipt.binding, semanticBinding(context, effect)) &&
      (await semanticCheck.verify(structuredClone(semanticReceipt))) === true,
  );
}
async function currentScope(current, context) {
  // Root registration + fresh exclusive consumed/release observation adapter;
  // no cached Boolean or runner-authored claims in production.
  check(typeof current === 'function' && (await current(structuredClone(context))) === true);
}

/** Prepare local commit only, never push. Obtain actual operator countersign on checkScope afterwards. */
export async function prepareTrustedEngineering({ context, artifact, writer, semanticCheck, current }) {
  context = structuredClone(context);
  artifact = structuredClone(artifact);
  const { descriptor } = pinned(context, artifact);
  await currentScope(current, context);
  repository(descriptor, await writer.inspectRepository(descriptor), null);
  const resultCommit = await writer.stageCommit(descriptor, artifact);
  const prepared = proposed(context, artifact, resultCommit);
  exactCommit(descriptor, artifact, resultCommit, await writer.inspectCommit(descriptor, resultCommit));
  const semanticReceipt = await semanticCheck.run({
    descriptor,
    artifact,
    expected: semanticBinding(context, prepared.effect),
  });
  await verifiedSemantic(context, prepared.effect, semanticReceipt, semanticCheck);
  return { ...prepared, semanticReceipt };
}

function intentPath(directory, context) {
  check(
    typeof directory === 'string' &&
      isAbsolute(directory) &&
      normalize(directory) === directory &&
      realpathSync(directory) === directory,
  );
  const st = lstatSync(directory);
  check(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o7777) === 0o700);
  return join(directory, context.request.invocation + '.json');
}
function writeIntent(directory, context, record, controllerKey) {
  requireKey(controllerKey, context.pairScope, 15);
  const path = intentPath(directory, context);
  const intent = { record, signature: signRecord(record, controllerKey) };
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, bytes(intent));
    fchmodSync(fd, 0o400);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
  return intent;
}
const hold = (reason) => ({ state: 'held', reason });

/** Fixed create-only delivery. A prior durable intent or unknown reply is never retried. */
export async function executeTrustedEngineering({
  context,
  artifact,
  prepared,
  approval,
  writer,
  semanticCheck,
  current,
  intentDirectory,
  controllerKey,
  readAndAttest,
}) {
  context = structuredClone(context);
  artifact = structuredClone(artifact);
  prepared = structuredClone(prepared);
  approval = structuredClone(approval);
  try {
    const { descriptor } = pinned(context, artifact);
    const expected = ticket(context, artifact, prepared, approval);
    check(same(expected.checkScope, prepared.checkScope));
    if (existsSync(intentPath(intentDirectory, context))) return hold('prior-intent');
    requireKey(controllerKey, context.pairScope, 15);
    await currentScope(current, context);
    repository(descriptor, await writer.inspectRepository(descriptor), null);
    exactCommit(
      descriptor,
      artifact,
      prepared.effect.resultCommit,
      await writer.inspectCommit(descriptor, prepared.effect.resultCommit),
    );
    await verifiedSemantic(context, prepared.effect, prepared.semanticReceipt, semanticCheck);
    ticket(context, artifact, prepared, approval);
    const record = intentRecord(context, prepared, approval, sha(bytes(prepared.semanticReceipt)));
    const intent = writeIntent(intentDirectory, context, record, controllerKey);
    await currentScope(current, context);
    ticket(context, artifact, prepared, approval);
    // Adapter accepts only the pinned repository/ref and absent-ref lease;
    // no generic Git command, no force push, no retry.
    let ack;
    try {
      ack = await writer.createOnly({
        repository: descriptor.repository,
        destinationRef: descriptor.destinationRef,
        resultCommit: prepared.effect.resultCommit,
        expectedOld: null,
      });
    } catch {
      return hold('push-outcome-unknown');
    }
    if (
      !same(ack, {
        state: 'created',
        repository: descriptor.repository,
        destinationRef: descriptor.destinationRef,
        resultCommit: prepared.effect.resultCommit,
      })
    )
      return hold('push-outcome-unknown');
    try {
      const receipt = await readAndAttest({ context, artifact, prepared, approval, intent });
      verifyTrustedEngineeringReceipt({ context, artifact, prepared, approval, receipt });
      check(same(receipt.intent, intent));
      return { state: 'verified', receipt };
    } catch {
      return hold('independent-readback-unverified');
    }
  } catch {
    return hold('authorization-or-preflight-unverified');
  }
}

function intentRecord(context, prepared, approval, semanticReceiptSha256) {
  check(hex(semanticReceiptSha256));
  return {
    protocol: 'ocw-engineering-create-intent-v1',
    scopeHash: context.scopeHash,
    approvedScopeSha256: sha(bytes(approval.scope)),
    operatorSignatureSha256: sha(approval.operatorSignature),
    semanticReceiptSha256,
    effect: prepared.effect,
  };
}
function verifyIntent(context, prepared, approval, intent) {
  check(
    exact(intent, 'record,signature') &&
      same(intent.record, intentRecord(context, prepared, approval, intent.record?.semanticReceiptSha256)),
  );
  if (prepared.semanticReceipt !== undefined)
    check(intent.record.semanticReceiptSha256 === sha(bytes(prepared.semanticReceipt)));
  verified(intent.record, intent.signature, keyAt(context.pairScope, 15));
}
function receiptRecord(context, prepared, approval, intent) {
  return {
    protocol: receiptProtocol,
    scopeHash: context.scopeHash,
    engineeringScope: context.request.engineeringScope,
    effect: prepared.effect,
    approvedScopeSha256: sha(bytes(approval.scope)),
    operatorSignatureSha256: sha(approval.operatorSignature),
    intentSha256: sha(bytes(intent)),
  };
}

/** Run under independent read-only identity; no writer or controller key accepted. */
export async function attestTrustedEngineeringEffect({
  context,
  artifact,
  prepared,
  approval,
  readOnly,
  authorityKey,
  intent,
}) {
  context = structuredClone(context);
  artifact = structuredClone(artifact);
  prepared = structuredClone(prepared);
  approval = structuredClone(approval);
  const { descriptor } = pinned(context, artifact);
  ticket(context, artifact, prepared, approval);
  requireKey(authorityKey, context.pairScope, 16);
  verifyIntent(context, prepared, approval, intent);
  check(
    typeof readOnly?.inspectRepository === 'function' &&
      typeof readOnly?.inspectCommit === 'function' &&
      !('createOnly' in readOnly) &&
      !('stageCommit' in readOnly),
  );
  repository(descriptor, await readOnly.inspectRepository(descriptor), prepared.effect.resultCommit);
  exactCommit(
    descriptor,
    artifact,
    prepared.effect.resultCommit,
    await readOnly.inspectCommit(descriptor, prepared.effect.resultCommit),
  );
  repository(descriptor, await readOnly.inspectRepository(descriptor), prepared.effect.resultCommit);
  ticket(context, artifact, prepared, approval);
  const record = receiptRecord(context, prepared, approval, intent);
  return {
    record,
    intent,
    signature: signRecord(record, authorityKey),
    checkSignature: signRecord(approval.scope, authorityKey),
  };
}

/** Verify the historical original signatures, then independently read the exact existing remote effect.
 * This contains no writer operation, and does not renew or reuse old push authority. */
export async function readHistoricalEngineeringEffect({ context, artifact, prepared, approval, receipt, readOnly }) {
  const effect = verifyTrustedEngineeringReceipt({ context, artifact, prepared, approval, receipt });
  const { descriptor } = pinned(context, artifact);
  check(
    typeof readOnly?.inspectRepository === 'function' &&
      typeof readOnly?.inspectCommit === 'function' &&
      !('createOnly' in readOnly) &&
      !('stageCommit' in readOnly),
  );
  repository(descriptor, await readOnly.inspectRepository(descriptor), effect.resultCommit);
  exactCommit(descriptor, artifact, effect.resultCommit, await readOnly.inspectCommit(descriptor, effect.resultCommit));
  repository(descriptor, await readOnly.inspectRepository(descriptor), effect.resultCommit);
  return effect;
}

/** Historical verification for supervised terminal path; not fresh authorization to push. */
export function verifyTrustedEngineeringReceipt({ context, artifact, prepared, approval, receipt }) {
  ticket(context, artifact, prepared, approval, Date.now(), true);
  check(
    exact(receipt, 'record,intent,signature,checkSignature') &&
      same(receipt.record, receiptRecord(context, prepared, approval, receipt.intent)),
  );
  verifyIntent(context, prepared, approval, receipt.intent);
  const key = keyAt(context.pairScope, 16);
  verified(receipt.record, receipt.signature, key);
  verified(approval.scope, receipt.checkSignature, key);
  return prepared.effect;
}
