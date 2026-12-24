import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { registeredPreviousReady } from './registered-origin-retirement.mjs';
import { readPostAuditOrigins, originMatches } from './post-audit-origin.mjs';
const deny = () => {
  throw Error('Инженерная очередь удержана: нет подтверждённой миграции');
};
const check = (v) => {
  if (!v) deny();
};
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const project = (v) => v === null || (typeof v === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(v));
const exact = (v, k) =>
  v && typeof v === 'object' && !Array.isArray(v) && same(Object.keys(v).sort(), k.split(',').sort());
export const migrationMarker = 'engineering-migration-gate-v1';
export const migrationDigest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function rootMigrationDirectory(path) {
  check(typeof path === 'string' && isAbsolute(path) && normalize(path) === path && realpathSync(path) === path);
  for (let at = path; ; at = dirname(at)) {
    const st = lstatSync(at);
    check(st.isDirectory() && st.uid === 0 && (st.mode & 0o022) === 0);
    if (dirname(at) === at) break;
  }
}
export function readRootMigrationFile(path, limit = 8 * 1024 * 1024) {
  rootMigrationDirectory(dirname(path));
  check(typeof path === 'string' && isAbsolute(path) && normalize(path) === path && realpathSync(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    check(st.isFile() && st.uid === 0 && st.nlink === 1 && (st.mode & 0o022) === 0 && st.size <= limit);
    const bytes = readFileSync(fd);
    const after = fstatSync(fd);
    check(
      bytes.length === st.size &&
        after.size === st.size &&
        after.mtimeMs === st.mtimeMs &&
        after.ctimeMs === st.ctimeMs,
    );
    return bytes;
  } finally {
    closeSync(fd);
  }
}
function canonicalTuple(r) {
  return { devId: r.id, project: r.project, generation: r.queueGeneration, queuedAt: r.queuedAt };
}
const tupleValid = (r) =>
  exact(r, 'devId,project,generation,queuedAt') &&
  positive(r.devId) &&
  project(r.project) &&
  positive(r.generation) &&
  positive(r.queuedAt);
export function validateMigrationGate(gate, { stateDir, uid, sourceMarker }) {
  check(
    exact(
      gate,
      'schema,mode,stateDir,uid,sourceMarker,auditManifestSha256,auditReportSha256,canonicalSha256,createdAt,releaseUntil,globalHold,canonical,seed,heldDevIds,release,archives,archivedRecords,lineage,priorAudit',
    ) &&
      gate.schema === 1 &&
      ['hold', 'release', 'new-origin'].includes(gate.mode) &&
      gate.stateDir === stateDir &&
      gate.uid === uid &&
      gate.sourceMarker === sourceMarker &&
      [gate.auditManifestSha256, gate.auditReportSha256, gate.canonicalSha256].every(hex) &&
      positive(gate.createdAt) &&
      positive(gate.releaseUntil) &&
      gate.releaseUntil >= gate.createdAt &&
      gate.releaseUntil - gate.createdAt <= (gate.mode === 'new-origin' ? 60 : 15) * 60 * 1000 &&
      typeof gate.globalHold === 'boolean' &&
      (gate.mode === 'new-origin'
        ? exact(gate.priorAudit, 'cutAt,reportSha256,receiptSha256,sources') &&
          positive(gate.priorAudit.cutAt) &&
          gate.priorAudit.cutAt < gate.createdAt &&
          hex(gate.priorAudit.reportSha256) &&
          hex(gate.priorAudit.receiptSha256) &&
          Array.isArray(gate.priorAudit.sources) &&
          gate.priorAudit.sources.length >= 4 &&
          gate.priorAudit.sources.length === gate.archives?.length &&
          new Set(gate.priorAudit.sources.map((s) => s.id)).size === gate.priorAudit.sources.length &&
          gate.priorAudit.sources.reduce((n, s) => n + s.count, 0) === gate.archivedRecords &&
          gate.priorAudit.sources.every(
            (s) =>
              exact(s, 'id,previousSha256,currentSha256,count,sameDigest') &&
              hex(s.previousSha256) &&
              hex(s.currentSha256) &&
              Number.isSafeInteger(s.count) &&
              s.count >= 0 &&
              s.sameDigest === (s.previousSha256 === s.currentSha256) &&
              gate.archives.some((a) => a.id === s.id && a.sha256 === s.currentSha256),
          )
        : gate.priorAudit === null) &&
      Number.isSafeInteger(gate.archivedRecords) &&
      gate.archivedRecords >= 0 &&
      Array.isArray(gate.archives) &&
      gate.archives.length >= 2 &&
      gate.archives.every(
        (a) =>
          exact(a, 'id,role,sha256') &&
          typeof a.id === 'string' &&
          ['source', 'destination'].includes(a.role) &&
          hex(a.sha256),
      ) &&
      new Set(gate.archives.map((a) => a.id)).size === gate.archives.length &&
      Array.isArray(gate.canonical) &&
      gate.canonical.length < 1000 &&
      gate.canonical.every(tupleValid) &&
      new Set(gate.canonical.map((r) => r.devId)).size === gate.canonical.length &&
      Array.isArray(gate.lineage) &&
      gate.lineage.length === gate.canonical.length &&
      gate.lineage.every(
        (r, i) =>
          exact(r, 'devId,class') &&
          r.devId === gate.canonical[i].devId &&
          [
            'no-local-record',
            'local-history-hold',
            'individually-verified-seed',
            'unselected-local-candidate',
            'new-origin-verified',
          ].includes(r.class),
      ) &&
      gate.canonical.every(
        (r, i) =>
          !i ||
          gate.canonical[i - 1].queuedAt < r.queuedAt ||
          (gate.canonical[i - 1].queuedAt === r.queuedAt && gate.canonical[i - 1].devId < r.devId),
      ) &&
      Array.isArray(gate.seed) &&
      gate.seed.every(
        (r) =>
          exact(
            r,
            'source,queueId,devId,generation,project,queuedAt,rowSha256,taskSha256,origin,proofSha256,createdAt,rev',
          ) &&
          typeof r.source === 'string' &&
          uuid(r.queueId) &&
          hex(r.rowSha256) &&
          hex(r.taskSha256) &&
          ((r.origin === 'legacy' &&
            r.proofSha256 === null &&
            r.createdAt === null &&
            r.rev === null &&
            gate.archives.some((a) => a.id === r.source)) ||
            (r.origin === 'new-origin' &&
              r.source === 'new-origin' &&
              r.generation === 1 &&
              hex(r.proofSha256) &&
              positive(r.createdAt) &&
              positive(r.rev) &&
              r.createdAt <= r.queuedAt)) &&
          typeof r.project === 'string' &&
          gate.canonical.some((c) =>
            same(c, { devId: r.devId, generation: r.generation, project: r.project, queuedAt: r.queuedAt }),
          ),
      ) &&
      new Set(gate.seed.map((r) => r.queueId)).size === gate.seed.length &&
      new Set(gate.seed.map((r) => r.devId)).size === gate.seed.length &&
      Array.isArray(gate.heldDevIds) &&
      gate.heldDevIds.every((id, i) => positive(id) && (!i || gate.heldDevIds[i - 1] < id)) &&
      Array.isArray(gate.release) &&
      new Set(gate.release).size === gate.release.length &&
      gate.release.every((id) =>
        gate.seed.some(
          (r) =>
            r.queueId === id &&
            !gate.heldDevIds.includes(r.devId) &&
            (gate.mode === 'new-origin' ? r.origin === 'new-origin' : r.origin === 'legacy'),
        ),
      ) &&
      ((gate.mode === 'hold' && gate.release.length === 0) ||
        (!gate.globalHold && gate.mode === 'release' && gate.release.length > 0) ||
        (gate.mode === 'new-origin' &&
          gate.release.length > 0 &&
          gate.release.length <= 2 &&
          gate.seed.filter((r) => r.origin === 'new-origin').length === gate.release.length)),
  );
  return gate;
}
export function engineeringMigrationGate(
  gate,
  binding,
  { now = Date.now, queueTtlMs = 15000, readOrigins = () => [] } = {},
) {
  gate = structuredClone(validateMigrationGate(gate, binding));
  const usable = () =>
    (gate.mode === 'new-origin' || (gate.mode === 'release' && !gate.globalHold)) &&
    now() >= gate.createdAt &&
    now() < gate.releaseUntil;
  const freshRow = (row, seed) =>
    seed?.origin !== 'new-origin' ||
    (row.rev === seed.rev &&
      row.createdAt === seed.createdAt &&
      row.claimId === null &&
      row.claimHolder === null &&
      row.doneAt === null &&
      row.result === null);
  let dynamic = [],
    dynamicRows = new Set(),
    dynamicObservedAt = 0;
  const activeDynamic = () =>
    dynamic.filter(
      (p) =>
        dynamicRows.has(p.seed.queueId) &&
        now() >= p.issuedAt &&
        now() < p.releaseUntil &&
        now() >= dynamicObservedAt &&
        now() - dynamicObservedAt <= Math.min(queueTtlMs, 60000),
    );
  let observed = false,
    observedAt = 0,
    observedIds = new Set();
  const ready = () => observed && usable() && now() - observedAt <= Math.min(queueTtlMs, 60000) && now() >= observedAt;
  return Object.freeze({
    gate: structuredClone(gate),
    canResume: () => ready() || activeDynamic().length > 0,
    records() {
      return readOrigins();
    },
    // Only a currently allowed signed successor can retire an exact historical
    // attempt for the bounded-review guard. Walk every independently signed
    // predecessor link, never accept a bare generation increment or stale row.
    retiredAttemptAllows(task, row, attempt) {
      if (
        !this.allows(task) ||
        row.devId !== task.devId ||
        row.project !== task.project ||
        row.status !== 'cancelled' ||
        row.trackerQueueHold !== true ||
        row.attempts?.length !== 1 ||
        !same(row.attempts[0], attempt)
      )
        return false;
      const records = readOrigins();
      let next = records.find((p) => p.seed.queueId === task.id);
      if (!next || next.seed.taskSha256 !== migrationDigest(JSON.stringify(task))) return false;
      const seen = new Set();
      while (next?.proof.predecessor && !seen.has(next.seed.queueId)) {
        seen.add(next.seed.queueId);
        const predecessor = next.proof.predecessor;
        const old = [...gate.seed, ...records.map((p) => p.seed)].find(
          (seed) => migrationDigest(JSON.stringify(seed)) === predecessor.seedSha256,
        );
        if (
          !old ||
          old.devId !== task.devId ||
          old.project !== task.project ||
          old.generation + 1 !== next.seed.generation
        )
          return false;
        if (old.queueId === row.id) {
          const r = predecessor.retirement,
            q = predecessor.receipt?.verifiedRequest,
            a = attempt.ordinaryAdmission;
          return Boolean(
            r &&
            q &&
            ['never-admitted', 'stopped'].includes(r.kind) &&
            r.queueId === row.id &&
            row.queueGeneration === old.generation &&
            attempt.number === 1 &&
            attempt.supervisedId === r.id &&
            a?.profileId === 'bounded-engineering-v1' &&
            a.queueId === row.id &&
            a.devId === row.devId &&
            a.project === row.project &&
            a.generation === old.generation &&
            a.trackerRev === q.expectedRev &&
            a.claimIdentity === r.claimIdentity,
          );
        }
        next = records.find((p) => p.seed.queueId === old.queueId);
      }
      return false;
    },
    adoptable() {
      return structuredClone(activeDynamic());
    },
    inspect() {
      return {
        schema: 1,
        mode: gate.mode,
        globalHold: gate.globalHold,
        ready: ready() || activeDynamic().length > 0,
        postAudit: dynamic.map((p) => ({
          ...p.seed,
          releaseUntil: p.releaseUntil,
          ready: activeDynamic().includes(p),
        })),
        cutCreatedAt: gate.createdAt,
        releaseUntil: gate.releaseUntil,
        auditReportSha256: gate.auditReportSha256,
        auditManifestSha256: gate.auditManifestSha256,
        canonicalSha256: gate.canonicalSha256,
        archivedRecords: gate.archivedRecords,
        priorAudit: structuredClone(gate.priorAudit),
        heldHistoricalDevIds: [...gate.heldDevIds],
        archives: structuredClone(gate.archives),
        canonical: gate.canonical.map((c, queueOrder) => {
          const seed = gate.seed.find((s) => s.devId === c.devId);
          return {
            ...c,
            lineage: gate.lineage[queueOrder].class,
            queueOrder,
            queueId: seed?.queueId ?? null,
            disposition:
              c.project === null
                ? 'held-unassigned'
                : seed?.origin === 'new-origin'
                  ? ready()
                    ? 'new-origin-awaiting-supervisor'
                    : 'new-origin-held-stale-cut'
                  : gate.globalHold
                    ? 'held-global-audit'
                    : !seed
                      ? 'held-no-seed'
                      : !gate.release.includes(seed.queueId)
                        ? 'held-not-released'
                        : ready()
                          ? 'scoped-awaiting-supervisor'
                          : 'held-stale-cut',
            ...(seed && {
              source: seed.source,
              origin: seed.origin,
              rowSha256: seed.rowSha256,
              ...(seed.proofSha256 && { proofSha256: seed.proofSha256 }),
            }),
          };
        }),
      };
    },
    invalidate() {
      observed = false;
      observedAt = 0;
      observedIds = new Set();
      dynamicRows = new Set();
      dynamicObservedAt = 0;
    },
    observe(rows, localTasks = []) {
      dynamicRows = new Set();
      dynamicObservedAt = 0;
      observed = false;
      dynamic = readOrigins();
      const full =
        Array.isArray(rows) &&
        rows.every(
          (r, i) =>
            positive(r.id) &&
            positive(r.queuedAt) &&
            r.status === 'queued' &&
            r.workerMayTake === true &&
            (!i || rows[i - 1].queuedAt < r.queuedAt || (rows[i - 1].queuedAt === r.queuedAt && rows[i - 1].id < r.id)),
        ) &&
        new Set(rows.map((r) => r.id)).size === rows.length;
      if (full) {
        for (const p of dynamic) {
          const row = rows.find((r) => r.id === p.seed.devId);
          if (dynamic.some((n) => n.seed.devId === p.seed.devId && n.seed.generation > p.seed.generation)) continue;
          const locals = localTasks.filter(
            (t) => t.id === p.seed.queueId || (t.devId === p.seed.devId && t.queueGeneration === p.seed.generation),
          );
          const registered = p.proof.predecessor?.registrationOnly;
          let registeredOldId = null;
          if (registered) {
            registeredOldId = registered.finalEnvelope.record.candidate.request.queueId;
            const old = localTasks.find((t) => t.id === registeredOldId);
            if (!registeredPreviousReady(old, registered)) continue;
          }
          const predecessor = p.proof.predecessor?.retirement;
          if (predecessor) {
            const old = localTasks.find(
              (t) =>
                t.id === predecessor.queueId &&
                t.devId === p.seed.devId &&
                t.queueGeneration === predecessor.generation &&
                t.project === p.seed.project,
            );
            const a = old?.attempts?.[0];
            if (
              old?.status !== 'cancelled' ||
              !old.trackerQueueHold ||
              old.attempts.length !== 1 ||
              a?.number !== 1 ||
              a.supervisedId !== predecessor.id ||
              a.ordinaryAdmission?.claimIdentity !== predecessor.claimIdentity ||
              a.ordinaryAdmission?.queueId !== predecessor.queueId ||
              a.ordinaryAdmission?.devId !== p.seed.devId ||
              a.ordinaryAdmission?.project !== p.seed.project ||
              a.ordinaryAdmission?.generation !== predecessor.generation ||
              a.ordinaryAdmission?.trackerRev !== p.proof.predecessor.receipt.verifiedRequest.expectedRev ||
              a.ordinaryAdmission?.profileId !== 'bounded-engineering-v1'
            )
              continue;
          }
          if (
            localTasks.some(
              (t) =>
                t.devId === p.seed.devId &&
                t.id !== registeredOldId &&
                t.queueGeneration !== p.seed.generation &&
                ['pending', 'blocked', 'running'].includes(t.status),
            )
          )
            continue;
          if (
            row &&
            originMatches(row, p) &&
            locals.length <= 1 &&
            (!locals.length || migrationDigest(JSON.stringify(locals[0])) === p.seed.taskSha256)
          )
            dynamicRows.add(p.seed.queueId);
        }
        dynamicObservedAt = now();
      }
      // Only signed dynamic identities may be removed from legacy exact-cut comparison.
      const legacyRows = Array.isArray(rows) ? rows.filter((r) => !dynamic.some((p) => p.seed.devId === r.id)) : rows;
      observedIds = new Set(Array.isArray(legacyRows) ? legacyRows.map((r) => r.id) : []);
      // The exact approved incarnation may leave the queue after its own
      // supervised reservation. That is not evidence that dispatch is safe:
      // the independent consumed/permit guard remains mandatory.
      const expected = gate.canonical.filter((c) => {
        if (observedIds.has(c.devId)) return true;
        const seed = gate.seed.find((s) => s.devId === c.devId && gate.release.includes(s.queueId));
        if (!seed) return true;
        const t = localTasks.find(
          (x) =>
            x.id === seed.queueId &&
            x.devId === seed.devId &&
            x.project === seed.project &&
            x.queueGeneration === seed.generation,
        );
        const a = t?.attempts?.at(-1),
          admission = a?.ordinaryAdmission;
        return !(
          ['running', 'completed', 'failed', 'cancelled'].includes(t?.status) &&
          a?.supervisedId &&
          admission?.profileId === 'bounded-engineering-v1' &&
          admission.queueId === seed.queueId &&
          admission.devId === seed.devId &&
          admission.project === seed.project &&
          admission.generation === seed.generation
        );
      });
      observed =
        usable() &&
        Array.isArray(legacyRows) &&
        legacyRows.every(
          (r) =>
            r.workerMayTake === true &&
            r.status === 'queued' &&
            freshRow(
              r,
              gate.seed.find((s) => s.devId === r.id),
            ),
        ) &&
        same(legacyRows.map(canonicalTuple), expected);
      observedAt = observed ? now() : 0;
      return observed || activeDynamic().length > 0;
    },
    allows(task, row = null) {
      if (
        !['pending', 'blocked'].includes(task?.status) ||
        !Array.isArray(task.attempts) ||
        task.attempts.length ||
        task.trackerQueueHold
      )
        return false;
      const post = activeDynamic().find(
        (p) =>
          p.seed.queueId === task.id &&
          p.seed.devId === task.devId &&
          p.seed.project === task.project &&
          p.seed.generation === task.queueGeneration,
      );
      if (post)
        return migrationDigest(JSON.stringify(task)) === post.seed.taskSha256 && (!row || originMatches(row, post));
      if (!ready()) return false;
      const seed = gate.seed.find(
        (r) =>
          r.queueId === task.id &&
          r.devId === task.devId &&
          r.generation === task.queueGeneration &&
          r.project === task.project,
      );
      return Boolean(
        seed &&
        gate.release.includes(seed.queueId) &&
        observedIds.has(seed.devId) &&
        migrationDigest(JSON.stringify(task)) === seed.taskSha256 &&
        !gate.heldDevIds.includes(seed.devId) &&
        (!row ||
          (row.workerMayTake === true &&
            row.status === 'queued' &&
            freshRow(row, seed) &&
            same(
              canonicalTuple(row),
              gate.canonical.find((r) => r.devId === seed.devId),
            ))),
      );
    },
  });
}
export function loadEngineeringMigration(path, binding) {
  const bytes = readRootMigrationFile(path);
  const gate = validateMigrationGate(JSON.parse(bytes), binding);
  const digest = migrationDigest(bytes);
  return {
    digest,
    ...engineeringMigrationGate(gate, binding, {
      queueTtlMs: binding.queueTtlMs ?? 15000,
      readOrigins: () =>
        readPostAuditOrigins(path + '.origins', gate, digest, { readRootMigrationFile, rootMigrationDirectory }),
    }),
  };
}
