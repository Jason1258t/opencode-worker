#!/usr/bin/env node
// Root-only offline initializer. Never starts/resumes a worker or mutates a source.
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { Store } from '../store.mjs';
import { randomUUID } from 'node:crypto';
import { TrackerClient } from '../tracker-client.mjs';
import { ordinarySourceMarker } from '../ordinary-task-service.mjs';
import { verifiedSeedRows } from './queue-route-audit.mjs';
import {
  migrationDigest,
  migrationMarker,
  readRootMigrationFile,
  rootMigrationDirectory,
  validateMigrationGate,
} from '../src/common/index.mjs';
import { isDeepStrictEqual as same } from 'node:util';
const check = (v) => {
  if (!v) throw Error('migration-held');
};
const exact = (v, k) =>
  v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), k.split(',').sort());
const pos = (v) => Number.isSafeInteger(v) && v > 0;
const hash = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function syncFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function archiveFile(path) {
  rootMigrationDirectory(dirname(path));
  check(isAbsolute(path) && normalize(path) === path && realpathSync(path) === path);
  const st = lstatSync(path);
  check(st.isFile() && st.uid === 0 && st.nlink === 1 && (st.mode & 0o077) === 0);
}
function reserveOrigin(path, record) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
  try {
    writeFileSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dirname(path));
}
function publish(path, bytes, gid) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o440);
  try {
    writeFileSync(fd, bytes);
    chownSync(path, 0, gid);
    chmodSync(path, 0o440);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(dirname(path));
}
try {
  check(process.getuid() === 0 && process.argv.length === 3);
  const spec = JSON.parse(readRootMigrationFile(process.argv[2]));
  const specKeys =
    'schema,mode,stateDir,uid,gid,gatePath,source,capturedAt,auditPath,auditManifestSha256,auditReportSha256,seed,release';
  const freshMode = spec?.mode === 'new-origin';
  check(
    exact(spec, specKeys + (freshMode ? ',historicalCutAt,historicalFence,newOrigin,trackerSiteUrl' : '')) &&
      spec.schema === 1 &&
      ['hold', 'release', 'new-origin'].includes(spec.mode) &&
      pos(spec.uid) &&
      pos(spec.gid) &&
      pos(spec.capturedAt) &&
      hash(spec.auditManifestSha256) &&
      hash(spec.auditReportSha256) &&
      spec.source?.engineering === true &&
      Array.isArray(spec.release) &&
      Array.isArray(spec.seed),
  );
  const endpoint = new URL(spec.source.url);
  check(
    endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash,
  );
  const now = Date.now();
  check(spec.capturedAt <= now && now - spec.capturedAt < 15 * 60 * 1000);
  rootMigrationDirectory(dirname(spec.stateDir));
  rootMigrationDirectory(dirname(spec.gatePath));
  check(
    isAbsolute(spec.stateDir) &&
      normalize(spec.stateDir) === spec.stateDir &&
      isAbsolute(spec.gatePath) &&
      normalize(spec.gatePath) === spec.gatePath &&
      !lstatSync(spec.stateDir, { throwIfNoEntry: false }) &&
      !lstatSync(spec.gatePath, { throwIfNoEntry: false }) &&
      !spec.gatePath.startsWith(spec.stateDir + '/') &&
      spec.stateDir !== spec.gatePath,
  );
  archiveFile(spec.auditPath);
  const auditInput = readRootMigrationFile(spec.auditPath);
  check(migrationDigest(auditInput) === spec.auditManifestSha256);
  const inventorySpec = JSON.parse(auditInput);
  archiveFile(inventorySpec.canonical.path);
  for (const s of inventorySpec.sources) archiveFile(s.path);
  const { report, rows } = verifiedSeedRows(spec.auditPath, spec.seed);
  check(
    report.manifestSha256 === spec.auditManifestSha256 &&
      report.reportSha256 === spec.auditReportSha256 &&
      same(report.registry, [...spec.source.projects].sort()),
  );
  const globalHold = report.conflicts.length > 0 || report.diagnostics.length > 0;
  check(
    (spec.mode === 'hold' && spec.release.length === 0) ||
      (!globalHold && spec.mode === 'release' && spec.release.length > 0) ||
      (freshMode && spec.release.length === 0),
  );
  const fresh = [];
  let priorAudit = null;
  if (freshMode) {
    check(
      pos(spec.historicalCutAt) &&
        spec.historicalCutAt < spec.capturedAt &&
        Array.isArray(spec.newOrigin) &&
        spec.newOrigin.length >= 1 &&
        spec.newOrigin.length <= 2 &&
        ['control', 'control-direct', 'control-pair', 'control-1173'].every((id) =>
          inventorySpec.sources.some((x) => x.id === id),
        ) &&
        true,
    );
    const fence = spec.historicalFence;
    check(
      exact(fence, 'receiptPath,receiptSha256,reportSha256,sourceCounts') &&
        hash(fence.receiptSha256) &&
        hash(fence.reportSha256) &&
        Array.isArray(fence.sourceCounts),
    );
    archiveFile(fence.receiptPath);
    const priorBytes = readRootMigrationFile(fence.receiptPath);
    check(migrationDigest(priorBytes) === fence.receiptSha256);
    const prior = JSON.parse(priorBytes);
    check(
      prior.schema === 1 &&
        prior.reportSha256 === fence.reportSha256 &&
        Array.isArray(prior.sources) &&
        Array.isArray(prior.queued) &&
        Array.isArray(prior.relevantLocal) &&
        prior.counts &&
        Object.values(prior.counts).every((n) => Number.isSafeInteger(n) && n >= 0) &&
        Object.values(prior.counts).reduce((a, b) => a + b, 0) === report.inventory.length &&
        fence.sourceCounts.length === report.sources.length &&
        new Set(fence.sourceCounts.map((r) => r.id)).size === report.sources.length &&
        prior.sources.length === report.sources.length &&
        new Set(prior.sources.map((r) => r.id)).size === report.sources.length,
    );
    const comparisons = report.sources.map((s) => {
      const prev = prior.sources.find((p) => p.id === s.id),
        n = fence.sourceCounts.find((p) => p.id === s.id);
      const count = report.inventory.filter((r) => r.source === s.id).length;
      check(prev?.role === s.role && hash(prev.sha256) && exact(n, 'id,count') && n.count === count);
      return {
        id: s.id,
        previousSha256: prev.sha256,
        currentSha256: s.sha256,
        count,
        sameDigest: prev.sha256 === s.sha256,
      };
    });
    // Prior exact relevant identities/attempt evidence are independently pinned.
    for (const old of prior.relevantLocal)
      check(
        report.inventory.some((r) =>
          ['source', 'project', 'devId', 'queueId', 'generation', 'status', 'attempts', 'evidence'].every((k) =>
            same(r[k], old[k]),
          ),
        ),
      );
    priorAudit = {
      cutAt: spec.historicalCutAt,
      reportSha256: fence.reportSha256,
      receiptSha256: fence.receiptSha256,
      sources: comparisons,
    };
    const site = new URL(spec.trackerSiteUrl);
    check(site.protocol === 'https:' && !site.username && !site.password && !site.search && !site.hash);
    const usedIds = new Set(),
      usedProjects = new Set();
    const ledger = join(dirname(spec.stateDir), 'new-origin-ledger');
    for (const f of spec.newOrigin) {
      check(
        exact(f, 'devId,project,generation,queuedAt,receiptPath,receiptSha256,titleSha256,bodySha256') &&
          pos(f.devId) &&
          spec.source.projects.includes(f.project) &&
          f.generation === 1 &&
          pos(f.queuedAt) &&
          hash(f.receiptSha256) &&
          hash(f.titleSha256) &&
          hash(f.bodySha256) &&
          !usedIds.has(f.devId) &&
          !usedProjects.has(f.project),
      );
      usedIds.add(f.devId);
      usedProjects.add(f.project);
      const ref = spec.source.refPrefix + f.devId;
      check(
        !prior.queued.some((r) => r.devId === f.devId) &&
          !prior.relevantLocal.some((r) => r.devId === f.devId) &&
          !report.conflicts.includes(f.devId) &&
          !report.inventory.some((r) => r.devId === f.devId || r.jsonDevId === f.devId) &&
          !report.diagnostics.some((d) =>
            [migrationDigest(JSON.stringify([String(f.devId)])), migrationDigest(JSON.stringify([f.devId]))].includes(
              d.evidenceIdSha256,
            ),
          ) &&
          report.queued.some(
            (c) =>
              c.devId === f.devId &&
              c.project === f.project &&
              c.generation === 1 &&
              c.queuedAt === f.queuedAt &&
              c.verdict === 'hold-no-local-match',
          ),
      );
      archiveFile(f.receiptPath);
      const receiptBytes = readRootMigrationFile(f.receiptPath);
      check(migrationDigest(receiptBytes) === f.receiptSha256);
      const proof = JSON.parse(receiptBytes);
      check(
        exact(proof, 'schema,kind,origin,openObservedAt,queuedObservedAt,open,queued') &&
          proof.schema === 1 &&
          proof.kind === 'task-service-direct-new-origin-v1' &&
          proof.origin === endpoint.origin &&
          pos(proof.openObservedAt) &&
          pos(proof.queuedObservedAt) &&
          proof.openObservedAt <= f.queuedAt &&
          proof.queuedObservedAt >= f.queuedAt &&
          proof.queuedObservedAt <= spec.capturedAt,
      );
      const { open, queued } = proof;
      const clean = (r) =>
        r?.apiVersion === 'task-service/v1' &&
        r.id === ref &&
        r._externalDevId === f.devId &&
        r.project === f.project &&
        typeof r.workerMayTake === 'boolean' &&
        r.claimId === null &&
        r.claimHolder === null &&
        r.claimTtl === null &&
        r.claimExpiresAt === null &&
        r.doneAt === null &&
        r.result === null;
      check(
        clean(open) &&
          clean(queued) &&
          open.state === 'open' &&
          open.rev === 1 &&
          (open.queueGeneration === null || open.queueGeneration === 0) &&
          open.queuedAt === null &&
          pos(open.createdAt) &&
          open.createdAt > spec.historicalCutAt &&
          open.createdAt <= proof.openObservedAt &&
          queued.state === 'queued' &&
          queued.workerMayTake === true &&
          queued.createdAt === open.createdAt &&
          pos(queued.rev) &&
          queued.rev > open.rev &&
          queued.queueGeneration === 1 &&
          queued.queuedAt === f.queuedAt &&
          typeof queued.title === 'string' &&
          queued.title.length > 0 &&
          queued.title.length <= 1000 &&
          queued.title === open.title &&
          typeof queued.body === 'string' &&
          queued.body === open.body &&
          migrationDigest(queued.title) === f.titleSha256 &&
          migrationDigest(queued.body) === f.bodySha256 &&
          queued.kind === open.kind &&
          same(queued.area, open.area) &&
          !queued.blockedReason,
      );
      const queueId = randomUUID();
      check(
        !report.inventory.some((r) => r.queueId === queueId || r.jsonQueueId === queueId) &&
          !report.diagnostics.some((d) => d.evidenceIdSha256 === migrationDigest(JSON.stringify([queueId]))),
      );
      const ledgerPath = join(ledger, migrationDigest(ref) + '.json');
      check(!lstatSync(ledgerPath, { throwIfNoEntry: false }));
      const task = {
        id: queueId,
        project: f.project,
        devId: f.devId,
        text: TrackerClient.taskText({ id: f.devId, title: queued.title }, spec.trackerSiteUrl),
        status: 'pending',
        createdAt: queued.createdAt,
        attempts: [],
        queueGeneration: 1,
        trackerKind: queued.kind ?? null,
        trackerArea: queued.area ?? null,
        migrationOrigin: { kind: 'new-origin', proofSha256: f.receiptSha256 },
      };
      const row = {
        id: queueId,
        project: f.project,
        dev_id: f.devId,
        status: 'pending',
        created: queued.createdAt,
        data: JSON.stringify(task),
        queue_at: f.queuedAt,
      };
      const rowSha256 = migrationDigest(
        JSON.stringify([row.id, row.project, row.dev_id, row.status, row.created, row.data, row.queue_at]),
      );
      fresh.push({
        seed: {
          source: 'new-origin',
          queueId,
          devId: f.devId,
          project: f.project,
          generation: 1,
          queuedAt: f.queuedAt,
          rowSha256,
          origin: 'new-origin',
          proofSha256: f.receiptSha256,
          createdAt: queued.createdAt,
          rev: queued.rev,
        },
        row,
        ledgerPath,
        ledger,
      });
    }
  }
  const release = freshMode ? fresh.map((r) => r.seed.queueId) : spec.release;
  const releaseIds = new Set(release);
  const releasedDevIds = new Set(
    [...spec.seed, ...fresh.map((r) => r.seed)].filter((s) => releaseIds.has(s.queueId)).map((s) => s.devId),
  );
  rows.forEach((r) => Object.assign(r.seed, { origin: 'legacy', proofSha256: null, createdAt: null, rev: null }));
  rows.push(...fresh);
  rows.sort((a, b) => a.seed.queuedAt - b.seed.queuedAt || a.seed.devId - b.seed.devId);
  const canonical = report.queued.map(({ devId, project, generation, queuedAt }) => ({
    devId,
    project,
    generation,
    queuedAt,
  }));
  const heldDevIds = [
    ...new Set(
      [...report.inventory.flatMap((r) => [r.devId, r.jsonDevId]), ...canonical.map((r) => r.devId)].filter(
        (id) => pos(id) && !releasedDevIds.has(id),
      ),
    ),
  ].sort((a, b) => a - b);
  const sourceMarker = ordinarySourceMarker(spec.source);
  const lineage = report.queued.map((c) => ({
    devId: c.devId,
    class: rows.some((r) => r.seed.devId === c.devId)
      ? fresh.some((r) => r.seed.devId === c.devId)
        ? 'new-origin-verified'
        : 'individually-verified-seed'
      : c.verdict === 'hold-no-local-match' &&
          !report.conflicts.includes(c.devId) &&
          !report.inventory.some((r) => r.jsonDevId === c.devId)
        ? 'no-local-record'
        : report.inventory.some(
              (r) =>
                r.devId === c.devId &&
                ['safe-never-started', 'already-present-exact', 'hold-global-collision'].includes(r.verdict),
            )
          ? 'unselected-local-candidate'
          : 'local-history-hold',
  }));
  const gate = {
    schema: 1,
    mode: spec.mode,
    stateDir: spec.stateDir,
    uid: spec.uid,
    sourceMarker,
    auditManifestSha256: report.manifestSha256,
    auditReportSha256: report.reportSha256,
    canonicalSha256: report.canonicalSha256,
    createdAt: now,
    releaseUntil: spec.capturedAt + (freshMode ? 60 : 15) * 60 * 1000,
    globalHold,
    priorAudit,
    canonical,
    lineage,
    seed: rows.map(({ seed, row }) => ({ ...seed, taskSha256: migrationDigest(JSON.stringify(JSON.parse(row.data))) })),
    archives: report.sources,
    archivedRecords: report.inventory.length,
    heldDevIds,
    release,
  };
  validateMigrationGate(gate, { stateDir: spec.stateDir, uid: spec.uid, sourceMarker });
  const gateBytes = Buffer.from(JSON.stringify(gate));
  // Exclusive creation under a root-owned parent. On any failure leave the
  // partial root-owned directory for inspection; never overwrite/retry in it.
  if (fresh.length) {
    const ledger = fresh[0].ledger;
    if (!lstatSync(ledger, { throwIfNoEntry: false })) mkdirSync(ledger, { mode: 0o700 });
    rootMigrationDirectory(ledger);
    check((lstatSync(ledger).mode & 0o7777) === 0o700);
    // Burn the identity reservation durably BEFORE any DB initialization.
    // Reusing a creation receipt even with a different stateDir is refused.
    for (const f of fresh)
      reserveOrigin(f.ledgerPath, {
        schema: 1,
        kind: 'new-origin',
        sourceMarker,
        stateDir: spec.stateDir,
        devId: f.seed.devId,
        queueId: f.seed.queueId,
        generation: 1,
        proofSha256: f.seed.proofSha256,
        priorAuditReportSha256: priorAudit.reportSha256,
        priorCutAt: priorAudit.cutAt,
        auditReportSha256: report.reportSha256,
      });
  }
  mkdirSync(spec.stateDir, { mode: 0o700 });
  const filename = join(spec.stateDir, 'queue.db'),
    store = new Store(filename, { observeOnly: true });
  try {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const insert = store.db.prepare(
        'INSERT INTO tasks(id,project,dev_id,status,created,data,queue_at) VALUES(?,?,?,?,?,?,?)',
      );
      for (const { row } of rows)
        insert.run(row.id, row.project, row.dev_id, row.status, row.created, row.data, row.queue_at);
      store.db.prepare('INSERT INTO settings VALUES (?,?)').run('ordinary-task-service', sourceMarker);
      store.db.prepare('INSERT INTO settings VALUES (?,?)').run(migrationMarker, migrationDigest(gateBytes));
      store.pause(true);
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    store.db.exec('PRAGMA journal_mode=DELETE');
  } finally {
    store.db.close();
  }
  chmodSync(filename, 0o600);
  syncFile(filename);
  publish(spec.gatePath, gateBytes, spec.gid);
  chownSync(filename, spec.uid, spec.gid);
  chownSync(spec.stateDir, spec.uid, spec.gid);
  syncDirectory(spec.stateDir);
  syncDirectory(dirname(spec.stateDir));
  console.log(
    JSON.stringify({
      schema: 1,
      initialized: true,
      paused: true,
      globalHold,
      seeded: rows.length,
      heldDevIds: heldDevIds.length,
      releaseCount: release.length,
      newOrigin: fresh.map((r) => ({
        devId: r.seed.devId,
        queueId: r.seed.queueId,
        project: r.seed.project,
        generation: 1,
        queuedAt: r.seed.queuedAt,
        rev: r.seed.rev,
      })),
      gateSha256: migrationDigest(gateBytes),
      auditReportSha256: report.reportSha256,
    }),
  );
} catch {
  console.error(JSON.stringify({ schema: 1, initialized: false, reason: 'migration-held' }));
  process.exitCode = 2;
}
