#!/usr/bin/env node
// Run as a root-owned periodic oneshot with the pinned config. Read-only canonical
// GETs; only root-private observation files and signed immutable ledger are written.
import { createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { publishOrigin } from './origin-publish.mjs';
import { isDeepStrictEqual as same } from 'node:util';
import { createTaskServiceQueueReader } from '../task-service-client.mjs';
import { TrackerClient } from '../tracker-client.mjs';
import { readAuditManifest } from './queue-route-audit.mjs';
import { retirementCandidates, readSuccessorEvidence } from './queue-successor-evidence.mjs';
import {
  validateMigrationGate,
  readRootMigrationFile,
  rootMigrationDirectory,
} from '../src/common/engineering-migration.mjs';
import {
  readPostAuditOrigins,
  originDigest,
  originFilename,
  validateOriginPolicy,
  validateOriginProof,
  validateSuccessorProof,
  readSuccessorPolicy,
  validateOriginRecord,
} from '../src/common/post-audit-origin.mjs';
const require = (ok) => {
  if (!ok) throw Error('origin-policy-held');
};
const privateFile = (p) => {
  const b = readRootMigrationFile(p);
  require((lstatSync(p).mode & 0o077) === 0);
  return b;
};
function archived(report, id, queueId = null) {
  return (
    report.conflicts.includes(id) ||
    report.queued.some((r) => r.devId === id) ||
    report.inventory.some(
      (r) => r.devId === id || r.jsonDevId === id || (queueId && (r.queueId === queueId || r.jsonQueueId === queueId)),
    ) ||
    report.diagnostics.some((d) =>
      [
        originDigest(JSON.stringify([String(id)])),
        originDigest(JSON.stringify([id])),
        ...(queueId ? [originDigest(JSON.stringify([queueId]))] : []),
      ].includes(d.evidenceIdSha256),
    )
  );
}
async function scan(spec) {
  require(
    process.getuid() === 0 &&
      Object.keys(spec).sort().join(',') === 'auditPath,gatePath,gid,observationDir,readerTokenFile,signingKeyFile',
  );
  const bytes = readRootMigrationFile(spec.gatePath),
    gate = JSON.parse(bytes),
    digest = originDigest(bytes);
  validateMigrationGate(gate, { stateDir: gate.stateDir, uid: gate.uid, sourceMarker: gate.sourceMarker });
  const dir = spec.gatePath + '.origins';
  rootMigrationDirectory(dir);
  rootMigrationDirectory(spec.observationDir);
  require((lstatSync(spec.observationDir).mode & 0o077) === 0 && Number.isSafeInteger(spec.gid) && spec.gid > 0);
  const policy = JSON.parse(readRootMigrationFile(join(dir, 'policy.json'), 65536));
  const parsed = readSuccessorPolicy(dir, validateOriginPolicy(policy, gate, digest), digest, readRootMigrationFile);
  const key = createPrivateKey(privateFile(spec.signingKeyFile));
  require(
    key.asymmetricKeyType === 'ed25519' &&
      createPublicKey(key)
        .export({ format: 'der', type: 'spki' })
        .equals(parsed.key.export({ format: 'der', type: 'spki' })),
  );
  const auditBytes = privateFile(spec.auditPath);
  require(originDigest(auditBytes) === gate.auditManifestSha256);
  const audit = readAuditManifest(spec.auditPath);
  require(
    audit.report.manifestSha256 === gate.auditManifestSha256 &&
      audit.report.reportSha256 === gate.auditReportSha256 &&
      same(audit.report.sources, gate.archives),
  );
  const token = privateFile(spec.readerTokenFile).toString().trim();
  const reader = createTaskServiceQueueReader({ url: parsed.origin, token, readRetries: 2 });
  const records = readPostAuditOrigins(dir, gate, digest, { readRootMigrationFile, rootMigrationDirectory });
  const excluded = (id) =>
    !Number.isSafeInteger(id) ||
    id < 1 ||
    gate.heldDevIds.includes(id) ||
    gate.canonical.some((r) => r.devId === id) ||
    gate.seed.some((r) => r.devId === id) ||
    records.some((r) => r.seed.devId === id) ||
    archived(audit.report, id);
  const cleanOpen = (q) =>
    q?.apiVersion === 'task-service/v1' &&
    q.id === parsed.refPrefix + q._externalDevId &&
    q.state === 'open' &&
    q.executor === null &&
    q.rev === 1 &&
    (q.queueGeneration === 0 || q.queueGeneration === null) &&
    q.queuedAt === null &&
    policy.projects.includes(q.project) &&
    q.workerMayTake === true &&
    q.createdAt > gate.createdAt &&
    ['claimId', 'claimHolder', 'claimTtl', 'claimExpiresAt', 'doneAt', 'result'].every((k) => q[k] === null);
  let observations = 0,
    issued = 0;
  // Newest-first, bounded. A candidate is always independently reread by exact ref;
  // a mutable list page alone is never permission. An immediate create+enqueue
  // between polls stays held if there is no witnessed open incarnation.
  for (let offset = 0; offset < 10000; offset += 200) {
    const page = await reader.openPage(offset);
    for (const entry of page) {
      if (!cleanOpen(entry) || excluded(entry._externalDevId)) continue;
      const path = join(spec.observationDir, originFilename(entry.id));
      if (lstatSync(path, { throwIfNoEntry: false })) continue;
      const open = await reader.get(entry.id);
      if (!cleanOpen(open) || excluded(open._externalDevId)) continue;
      publishOrigin(path, { origin: parsed.origin, openObservedAt: Date.now(), open });
      observations++;
    }
    if (page.length < 200 || page.at(-1)?.createdAt <= gate.createdAt) break;
  }
  for (const entry of await reader.queued()) {
    if (entry.queueGeneration !== 1 || !policy.projects.includes(entry.project) || excluded(entry._externalDevId))
      continue;
    const filename = originFilename(entry.id),
      path = join(spec.observationDir, filename);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    const saved = JSON.parse(privateFile(path));
    const queued = await reader.get(entry.id),
      queuedObservedAt = Date.now();
    const proof = {
      schema: 1,
      kind: 'task-service-direct-new-origin-v1',
      origin: saved.origin,
      openObservedAt: saved.openObservedAt,
      queuedObservedAt,
      open: saved.open,
      queued,
    };
    try {
      validateOriginProof(proof, gate, parsed);
    } catch {
      continue;
    }
    issue(proof);
  }
  // Read only exact retirement identities; do not walk unknown archived rows.
  if (parsed.allowSuccessors === true) {
    const retirements = retirementCandidates();
    const seeds = [...gate.seed.filter((s) => s.origin === 'new-origin'), ...records.map((r) => r.seed)];
    for (const old of seeds) {
      if (
        gate.heldDevIds.includes(old.devId) ||
        !policy.projects.includes(old.project) ||
        seeds.some((s) => s.devId === old.devId && s.generation > old.generation)
      )
        continue;
      const matches = retirements.filter(
        (r) => r.queueId === old.queueId && r.devId === old.devId && r.generation === old.generation,
      );
      if (matches.length !== 1) continue;
      const ref = parsed.refPrefix + old.devId,
        filename = originFilename(ref, old.generation + 1);
      const path = join(spec.observationDir, filename);
      const current = await reader.get(ref);
      if (current.project !== old.project || current.createdAt !== old.createdAt) continue;
      if (
        current.state === 'open' &&
        current.queueGeneration === old.generation &&
        !lstatSync(path, { throwIfNoEntry: false })
      ) {
        try {
          const predecessor = await readSuccessorEvidence(old, matches[0], parsed);
          const open = await reader.get(ref);
          if (
            open.state !== 'open' ||
            open.executor !== null ||
            open.queueGeneration !== old.generation ||
            open.project !== old.project ||
            open.createdAt !== old.createdAt ||
            open.queuedAt !== null ||
            open.rev < old.rev + (matches[0].kind === 'stopped' ? 2 : 1) ||
            !['claimId', 'claimHolder', 'claimTtl', 'claimExpiresAt', 'doneAt', 'result'].every((k) => open[k] === null)
          )
            continue;
          publishOrigin(path, { origin: parsed.origin, openObservedAt: Date.now(), open, predecessor });
          observations++;
        } catch {
          /* Unknown closure/physical state is a hold, not a fresh origin. */
        }
      } else if (
        current.state === 'queued' &&
        current.queueGeneration === old.generation + 1 &&
        lstatSync(path, { throwIfNoEntry: false })
      ) {
        try {
          const saved = JSON.parse(privateFile(path));
          const predecessor = await readSuccessorEvidence(old, matches[0], parsed);
          require(
            same(saved.predecessor.retirement, predecessor.retirement) &&
              same(saved.predecessor.receipt, predecessor.receipt),
          );
          const queued = await reader.get(ref);
          const proof = {
            schema: 1,
            kind: 'task-service-direct-successor-v1',
            origin: saved.origin,
            openObservedAt: saved.openObservedAt,
            queuedObservedAt: Date.now(),
            open: saved.open,
            queued,
            predecessor,
          };
          validateSuccessorProof(proof, gate, parsed, seeds);
          issue(proof);
        } catch {
          /* Missing or changed proof stays held, no automatic requeue. */
        }
      }
    }
  }
  function issue(proof) {
    const queued = proof.queued,
      successor = proof.kind === 'task-service-direct-successor-v1';
    const generation = queued.queueGeneration,
      origin = successor ? 'post-audit-successor' : 'post-audit-new-origin';
    const filename = originFilename(queued.id, generation),
      queueId = randomUUID();
    require(
      !audit.report.inventory.some((r) => r.queueId === queueId || r.jsonQueueId === queueId) &&
        !audit.report.diagnostics.some((d) => d.evidenceIdSha256 === originDigest(JSON.stringify([queueId]))) &&
        !gate.seed.some((r) => r.queueId === queueId) &&
        !records.some((r) => r.seed.queueId === queueId),
    );
    const proofSha256 = originDigest(JSON.stringify(proof));
    const task = {
      id: queueId,
      project: queued.project,
      devId: queued._externalDevId,
      text: TrackerClient.taskText({ id: queued._externalDevId, title: queued.title }, policy.trackerSiteUrl),
      status: 'pending',
      createdAt: queued.createdAt,
      attempts: [],
      queueGeneration: generation,
      trackerKind: queued.kind ?? null,
      trackerArea: queued.area ?? null,
      migrationOrigin: { kind: origin, proofSha256 },
    };
    const seed = {
      source: 'post-audit',
      queueId,
      devId: task.devId,
      generation,
      project: task.project,
      queuedAt: queued.queuedAt,
      rowSha256: originDigest(
        JSON.stringify([
          task.id,
          task.project,
          task.devId,
          task.status,
          task.createdAt,
          JSON.stringify(task),
          queued.queuedAt,
        ]),
      ),
      taskSha256: originDigest(JSON.stringify(task)),
      origin,
      proofSha256,
      createdAt: task.createdAt,
      rev: queued.rev,
    };
    const issuedAt = Date.now(),
      payload = {
        schema: 1,
        kind: successor ? 'post-audit-successor-v1' : 'post-audit-origin-v1',
        gateSha256: digest,
        policySha256: originDigest(JSON.stringify(policy)),
        issuedAt,
        releaseUntil: issuedAt + policy.grantMs,
        proof,
        seed,
        task,
      };
    const record = { payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), key).toString('base64url') };
    validateOriginRecord(record, gate, digest, parsed, [...gate.seed, ...records.map((r) => r.seed)]);
    // Exclusive root publication is the durable identity burn. Never overwrite.
    publishOrigin(join(dir, filename), record, spec.gid);
    records.push(payload);
    issued++;
  }
  return { ok: true, observations, issued };
}
try {
  require(process.argv.length === 3);
  console.log(JSON.stringify(await scan(JSON.parse(privateFile(process.argv[2])))));
} catch {
  console.error(JSON.stringify({ ok: false, reason: 'origin-policy-held' }));
  process.exitCode = 1;
}
