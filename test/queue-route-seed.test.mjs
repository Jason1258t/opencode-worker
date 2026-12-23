import test from 'node:test';
import assert from 'node:assert/strict';
import {
  utimesSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Store } from '../store.mjs';
import { readAuditManifest } from '../tools/queue-route-audit.mjs';
import { engineeringMigrationGate, migrationMarker } from '../src/common/index.mjs';
import { ordinarySourceMarker } from '../ordinary-task-service.mjs';
if (process.env.OCW_MIGRATION_ROOT_FIXTURE === 'networkless-oci')
  assert.equal(process.getuid(), 0, 'root fixture must not silently skip');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const digest = (p) => sha(readFileSync(p));
const source = {
  engineering: true,
  projects: ['repo-a', 'repo-b'],
  url: 'https://fixture.invalid',
  refPrefix: 'tfc:pack/pack:',
};
const sourceMarker = ordinarySourceMarker(source);
const row = (devId, project, generation, queuedAt) => ({ devId, project, generation, queuedAt });
const live = (r) => ({
  id: r.devId,
  project: r.project,
  queueGeneration: r.generation,
  queuedAt: r.queuedAt,
  status: 'queued',
  workerMayTake: true,
});
test('migration gate never authorizes held or unassigned task, stale or changed queue, wrong UUID or generation', () => {
  let now = 1000;
  const seed = { source: 'old', queueId: randomUUID(), ...row(1080, 'repo-a', 1, 20), rowSha256: 'a'.repeat(64) };
  const canonical = [row(944, 'repo-a', 3, 10), row(1078, null, 1, 11), row(1080, 'repo-a', 1, 20)];
  const base = {
    schema: 1,
    mode: 'release',
    stateDir: '/state',
    uid: 1000,
    sourceMarker,
    auditManifestSha256: 'b'.repeat(64),
    auditReportSha256: 'c'.repeat(64),
    canonicalSha256: 'd'.repeat(64),
    createdAt: 1000,
    releaseUntil: 5000,
    globalHold: false,
    priorAudit: null,
    archives: [
      { id: 'old', role: 'source', sha256: 'e'.repeat(64) },
      { id: 'dest', role: 'destination', sha256: 'f'.repeat(64) },
    ],
    archivedRecords: 3,
    canonical,
    lineage: [
      { devId: 944, class: 'local-history-hold' },
      { devId: 1078, class: 'no-local-record' },
      { devId: 1080, class: 'individually-verified-seed' },
    ],
    seed: [seed],
    heldDevIds: [944, 1078],
    release: [seed.queueId],
  };
  const binding = { stateDir: '/state', uid: 1000, sourceMarker };
  const task = {
    id: seed.queueId,
    devId: 1080,
    project: 'repo-a',
    queueGeneration: 1,
    status: 'pending',
    attempts: [],
  };
  seed.taskSha256 = sha(JSON.stringify(task));
  Object.assign(seed, { origin: 'legacy', proofSha256: null, createdAt: null, rev: null });
  const gate = engineeringMigrationGate(base, binding, { now: () => now, queueTtlMs: 100 });
  assert.equal(gate.allows(task), false);
  assert.equal(gate.observe(canonical.map(live)), true);
  assert.equal(gate.allows(task, live(canonical[2])), true);
  assert.equal(gate.allows({ ...task, devId: 944, queueGeneration: 3 }), false);
  assert.equal(gate.allows({ ...task, id: randomUUID() }), false);
  assert.equal(gate.allows({ ...task, queueGeneration: 2 }), false);
  assert.equal(gate.allows({ ...task, attempts: [{}] }), false);
  assert.equal(gate.observe(canonical.slice(1).map(live)), false);
  assert.equal(gate.allows(task), false);
  assert.equal(gate.observe(canonical.map(live)), true);
  const reserved = {
    ...task,
    status: 'running',
    attempts: [
      {
        supervisedId: 'scope',
        ordinaryAdmission: {
          profileId: 'bounded-engineering-v1',
          queueId: task.id,
          devId: task.devId,
          project: task.project,
          generation: task.queueGeneration,
        },
      },
    ],
  };
  assert.equal(gate.observe(canonical.slice(0, 2).map(live), [reserved]), true);
  assert.equal(gate.allows(task), false);
  assert.equal(gate.observe(canonical.slice(1, 2).map(live), [reserved]), false);
  assert.equal(gate.observe(canonical.map(live)), true);
  now += 101;
  assert.equal(gate.allows(task), false);
  assert.throws(() => engineeringMigrationGate({ ...base, globalHold: true }, binding));
  const held = engineeringMigrationGate(
    { ...base, globalHold: true, mode: 'hold', release: [], heldDevIds: [944, 1078, 1080] },
    binding,
  );
  assert.equal(held.observe(canonical.map(live)), false);
  const view = held.inspect();
  assert.equal(view.canonical.length, 3);
  assert.equal(view.canonical[1].disposition, 'held-unassigned');
  assert.equal(view.canonical[1].lineage, 'no-local-record');
  assert.equal(view.canonical[0].lineage, 'local-history-hold');
  assert.equal(view.canonical[2].queueId, seed.queueId);
  assert.equal(view.archivedRecords, 3);
  assert.equal(held.allows(task), false);
});
function fixture(t, collision) {
  const root = mkdtempSync('/run/ocw-migration-test-');
  chmodSync(root, 0o755);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = join(root, 'archives');
  mkdirSync(archive, { mode: 0o700 });
  const old = join(archive, 'old.db'),
    pair = join(archive, 'pair.db'),
    dest = join(archive, 'dest.db');
  const st = new Store(old);
  const a = st.add('repo-a', 'Dev-задача #1080 SECRET-TASK-TEXT', 20, 1),
    b = st.add('repo-b', 'Dev-задача #1133 SECRET-TASK-TEXT', 30, 1);
  const unknown = st.add('repo-a', 'Dev-задача #944', 10, 3);
  st.update(unknown.id, { status: 'failed', attempts: [{ number: 1 }], trackerQueueHold: true });
  const done = st.add('repo-a', 'Dev-задача #1024', 11, 2);
  st.update(done.id, { status: 'failed', attempts: [{ number: 1 }] });
  if (collision) st.add('repo-a', 'Dev-задача #12', 5, 1);
  st.db.close();
  const other = new Store(pair);
  if (collision) other.add('repo-b', 'Dev-задача #12', 5, 1);
  other.db.close();
  new Store(dest).db.close();
  for (const f of [old, pair, dest]) chmodSync(f, 0o600);
  const canonical = join(archive, 'canonical.json'),
    manifest = join(archive, 'manifest.json');
  const tuples = [
    row(944, 'repo-a', 3, 10),
    row(1078, null, 1, 15),
    row(1080, 'repo-a', 1, 20),
    row(1133, 'repo-b', 1, 30),
  ];
  writeFileSync(
    canonical,
    JSON.stringify({
      schema: 1,
      refPrefix: source.refPrefix,
      completeQueued: true,
      rows: tuples.map((r, i) => ({
        id: r.devId,
        ref: source.refPrefix + r.devId,
        project: r.project,
        queueGeneration: r.generation,
        queuedAt: r.queuedAt,
        queueOrder: i,
        status: 'queued',
        workerMayTake: true,
      })),
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    manifest,
    JSON.stringify({
      schema: 1,
      registry: source.projects,
      canonical: { path: canonical, sha256: digest(canonical) },
      sources: [
        ['old', 'source', old],
        ['pair', 'source', pair],
        ['dest', 'destination', dest],
      ].map(([id, role, path]) => ({ id, role, path, sha256: digest(path) })),
    }),
    { mode: 0o600 },
  );
  const { report } = readAuditManifest(manifest);
  const seed = report.inventory
    .filter((r) => [a.id, b.id].includes(r.queueId))
    .map(({ source, queueId, devId, generation, project, queuedAt, rowSha256 }) => ({
      source,
      queueId,
      devId,
      generation,
      project,
      queuedAt,
      rowSha256,
    }));
  const stateDir = join(root, 'state'),
    gatePath = join(root, 'gate.json'),
    specPath = join(archive, 'activation.json');
  const spec = {
    schema: 1,
    mode: 'hold',
    stateDir,
    uid: 1000,
    gid: 1000,
    gatePath,
    source,
    capturedAt: Date.now(),
    auditPath: manifest,
    auditManifestSha256: report.manifestSha256,
    auditReportSha256: report.reportSha256,
    seed,
    release: [],
  };
  function init(overrides = {}) {
    writeFileSync(specPath, JSON.stringify({ ...spec, ...overrides }), { mode: 0o600 });
    const result = spawnSync(process.execPath, ['tools/queue-route-seed.mjs', specPath], { encoding: 'utf8' });
    assert.ok(!result.stdout.includes('SECRET-TASK-TEXT') && !result.stderr.includes('SECRET-TASK-TEXT'));
    return result;
  }
  return { root, archive, old, pair, dest, canonical, manifest, report, seed, stateDir, gatePath, spec, init, tuples };
}
test(
  'root initializer preserves actual SQLite rows and source pins, global HOLD, no unsafe release or re-init',
  { skip: process.getuid() !== 0 },
  (t) => {
    const f = fixture(t, true);
    const prior = [f.old, f.pair, f.dest, f.canonical, f.manifest].map(digest);
    assert.equal(f.init({ mode: 'release', release: [f.seed[0].queueId] }).status, 2);
    assert.equal(existsSync(f.stateDir), false);
    const terminal = f.report.inventory.find((r) => r.devId === 944);
    const { source: terminalSource, queueId, devId, generation, project, queuedAt, rowSha256 } = terminal;
    assert.equal(
      f.init({ seed: [{ source: terminalSource, queueId, devId, generation, project, queuedAt, rowSha256 }] }).status,
      2,
    );
    assert.equal(existsSync(f.stateDir), false);
    const result = f.init();
    assert.equal(result.status, 0, result.stderr);
    const gate = JSON.parse(readFileSync(f.gatePath));
    assert.equal(gate.globalHold, true);
    const view = engineeringMigrationGate(gate, { stateDir: f.stateDir, uid: 1000, sourceMarker }).inspect();
    assert.deepEqual(
      view.canonical.map((r) => r.devId),
      [944, 1078, 1080, 1133],
    );
    assert.equal(view.canonical[1].disposition, 'held-unassigned');
    assert.equal(view.canonical[1].lineage, 'no-local-record');
    assert.equal(view.canonical[0].lineage, 'local-history-hold');
    assert.equal(view.archivedRecords, f.report.inventory.length);
    assert.equal(gate.release.length, 0);
    assert.ok([944, 1024, 1078, 1080, 1133].every((id) => gate.heldDevIds.includes(id)));
    const old = new Store(f.old),
      dest = new Store(join(f.stateDir, 'queue.db'));
    try {
      assert.equal(dest.paused(), true);
      assert.deepEqual(
        dest.list().map((r) => r.id),
        f.seed.map((r) => r.queueId),
      );
      for (const s of f.seed)
        assert.deepEqual(
          dest.db.prepare('select * from tasks where id=?').get(s.queueId),
          old.db.prepare('select * from tasks where id=?').get(s.queueId),
        );
      assert.equal(
        dest.db.prepare('select value from settings where key=?').get(migrationMarker).value,
        digest(f.gatePath),
      );
    } finally {
      old.db.close();
      dest.db.close();
    }
    // Even the actual worker UID cannot bypass the root activation gate.
    const program = `import {preflightOrdinaryObservation as pre} from './ordinary-task-service.mjs';const c=JSON.parse(process.argv[1]);const gate=pre(c,process.argv[2]);console.log(JSON.stringify({exists:!!gate,canResume:gate?.canResume(),mode:gate?.gate?.mode}));if(!gate||gate.canResume())process.exit(3);`;
    const c = { stateDir: f.stateDir, ordinaryTaskService: source, queueOrderTtlMs: 1000 };
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', program, JSON.stringify(c), f.gatePath], {
      encoding: 'utf8',
      uid: 1000,
      gid: 1000,
    });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(f.init().status, 2);
    assert.deepEqual([f.old, f.pair, f.dest, f.canonical, f.manifest].map(digest), prior);
  },
);
test(
  'clean root cut explicitly releases only selected unchanged seed and still starts paused',
  { skip: process.getuid() !== 0 },
  (t) => {
    const f = fixture(t, false);
    const result = f.init({ mode: 'release', release: [f.seed[0].queueId] });
    assert.equal(result.status, 0, result.stderr);
    const gate = JSON.parse(readFileSync(f.gatePath));
    assert.equal(gate.globalHold, false);
    assert.equal(gate.heldDevIds.includes(944), true);
    const g = engineeringMigrationGate(gate, { stateDir: f.stateDir, uid: 1000, sourceMarker });
    assert.equal(g.observe(f.tuples.map(live)), true);
    const task = (s) => ({
      id: s.queueId,
      devId: s.devId,
      project: s.project,
      queueGeneration: s.generation,
      status: 'pending',
      attempts: [],
    });
    const store = new Store(join(f.stateDir, 'queue.db'));
    try {
      assert.equal(g.allows(store.get(f.seed[0].queueId)), true);
      assert.equal(g.allows(store.get(f.seed[1].queueId)), false);
    } finally {
      store.db.close();
    }
    assert.equal(g.allows(task(f.seed[1])), false);
  },
);

test(
  'new-origin canaries are independently created and one-shot reserved despite global legacy HOLD',
  { skip: process.getuid() !== 0 },
  (t) => {
    const f = fixture(t, true);
    const oldManifest = JSON.parse(readFileSync(f.manifest));
    const direct = join(f.archive, 'direct.db');
    new Store(direct).db.close();
    chmodSync(direct, 0o600);
    oldManifest.sources[0].id = 'control';
    oldManifest.sources[1].id = 'control-pair';
    oldManifest.sources[2].id = 'control-1173';
    oldManifest.sources.push({ id: 'control-direct', role: 'source', path: direct, sha256: digest(direct) });
    const historicalCutAt = Date.now() - 10000;
    for (const entry of oldManifest.sources)
      utimesSync(entry.path, (historicalCutAt - 1000) / 1000, (historicalCutAt - 1000) / 1000);
    writeFileSync(f.manifest, JSON.stringify(oldManifest));
    const priorReport = readAuditManifest(f.manifest).report;
    const priorReceiptPath = join(f.archive, 'prior.json');
    writeFileSync(
      priorReceiptPath,
      JSON.stringify({
        schema: 1,
        reportSha256: priorReport.reportSha256,
        sources: priorReport.sources,
        queued: priorReport.queued,
        relevantLocal: priorReport.inventory.filter((r) => [1080, 1133, 944, 1024].includes(r.devId)),
        counts: { archived: priorReport.inventory.length },
      }),
      { mode: 0o600 },
    );
    const historicalFence = {
      receiptPath: priorReceiptPath,
      receiptSha256: digest(priorReceiptPath),
      reportSha256: priorReport.reportSha256,
      sourceCounts: priorReport.sources.map((r) => ({
        id: r.id,
        count: priorReport.inventory.filter((x) => x.source === r.id).length,
      })),
    };
    const canonical = JSON.parse(readFileSync(f.canonical));
    const specs = [];
    for (const [i, [devId, project]] of [
      [1141, 'repo-a'],
      [1142, 'repo-b'],
    ].entries()) {
      const createdAt = historicalCutAt + 1000 + i,
        queuedAt = historicalCutAt + 2000 + i;
      const common = {
        apiVersion: 'task-service/v1',
        id: source.refPrefix + devId,
        _externalDevId: devId,
        project,
        workerMayTake: true,
        claimId: null,
        claimHolder: null,
        claimTtl: null,
        claimExpiresAt: null,
        doneAt: null,
        result: null,
        createdAt,
        title: 'new canary ' + devId,
        body: 'bounded test',
        kind: 'feature',
        area: null,
      };
      const open = { ...common, workerMayTake: false, state: 'open', rev: 1, queueGeneration: null, queuedAt: null };
      const queued = { ...common, state: 'queued', rev: 2, queueGeneration: 1, queuedAt };
      const proof = {
        schema: 1,
        kind: 'task-service-direct-new-origin-v1',
        origin: new URL(source.url).origin,
        openObservedAt: createdAt + 100,
        queuedObservedAt: queuedAt + 100,
        open,
        queued,
      };
      const receiptPath = join(f.archive, 'origin-' + devId + '.json');
      writeFileSync(receiptPath, JSON.stringify(proof), { mode: 0o600 });
      specs.push({
        devId,
        project,
        generation: 1,
        queuedAt,
        receiptPath,
        receiptSha256: digest(receiptPath),
        titleSha256: sha(common.title),
        bodySha256: sha(common.body),
      });
      canonical.rows.push({
        id: devId,
        ref: source.refPrefix + devId,
        project,
        queueGeneration: 1,
        queuedAt,
        queueOrder: canonical.rows.length,
        status: 'queued',
        workerMayTake: true,
      });
    }
    writeFileSync(f.canonical, JSON.stringify(canonical));
    oldManifest.canonical.sha256 = digest(f.canonical);
    writeFileSync(f.manifest, JSON.stringify(oldManifest));
    const { report } = readAuditManifest(f.manifest);
    const seed = report.inventory
      .filter((r) => [1080, 1133].includes(r.devId))
      .map(({ source, queueId, devId, generation, project, queuedAt, rowSha256 }) => ({
        source,
        queueId,
        devId,
        generation,
        project,
        queuedAt,
        rowSha256,
      }));
    const overrides = {
      mode: 'new-origin',
      historicalCutAt,
      historicalFence,
      newOrigin: specs,
      trackerSiteUrl: 'https://fixture.invalid/dev',
      capturedAt: Date.now(),
      auditManifestSha256: report.manifestSha256,
      auditReportSha256: report.reportSha256,
      seed,
    };
    for (const bad of [
      { ...overrides, newOrigin: [{ ...specs[0], devId: 1080 }] },
      { ...overrides, newOrigin: [{ ...specs[0], project: 'repo-b' }] },
      { ...overrides, newOrigin: [{ ...specs[0], generation: 2 }] },
      { ...overrides, newOrigin: [specs[0], specs[0]] },
      { ...overrides, newOrigin: [{ ...specs[0], receiptSha256: '0'.repeat(64) }] },
      { ...overrides, historicalCutAt: Date.now() - 1 },
      {
        ...overrides,
        historicalFence: {
          ...historicalFence,
          sourceCounts: historicalFence.sourceCounts.map((r) => ({ ...r, count: r.count + 1 })),
        },
      },
      { ...overrides, newOrigin: [{ ...specs[0], bodySha256: '0'.repeat(64) }] },
      { ...overrides, release: [seed[0].queueId] },
    ]) {
      assert.equal(f.init(bad).status, 2);
      assert.equal(existsSync(f.stateDir), false);
    }
    const result = f.init(overrides);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout),
      gate = JSON.parse(readFileSync(f.gatePath));
    assert.equal(gate.globalHold, true);
    assert.equal(gate.mode, 'new-origin');
    assert.equal(gate.release.length, 2);
    assert.ok(seed.every((s) => gate.heldDevIds.includes(s.devId) && !gate.release.includes(s.queueId)));
    assert.equal(output.newOrigin.length, 2);
    const ledger = join(f.root, 'new-origin-ledger');
    for (const x of output.newOrigin) {
      const record = JSON.parse(readFileSync(join(ledger, sha(source.refPrefix + x.devId) + '.json')));
      assert.equal(record.queueId, x.queueId);
    }
    const g = engineeringMigrationGate(gate, { stateDir: f.stateDir, uid: 1000, sourceMarker });
    const rows = canonical.rows
      .map((r) => ({ ...r, id: r.id, status: 'queued' }))
      .map((r) => {
        const x = specs.find((s) => s.devId === r.id);
        if (!x) return r;
        const q = JSON.parse(readFileSync(x.receiptPath)).queued;
        return { ...q, id: r.id, status: 'queued' };
      });
    assert.equal(g.observe(rows), true);
    const store = new Store(join(f.stateDir, 'queue.db'));
    try {
      assert.equal(store.paused(), true);
      for (const s of seed) assert.equal(g.allows(store.get(s.queueId)), false);
      for (const x of output.newOrigin) {
        assert.equal(
          g.allows(
            store.get(x.queueId),
            rows.find((r) => r.id === x.devId),
          ),
          true,
        );
        assert.equal(g.allows(store.get(x.queueId), { ...rows.find((r) => r.id === x.devId), rev: 9 }), false);
      }
      assert.equal(g.observe(rows.slice(0, -1)), false);
    } finally {
      store.db.close();
    }
    assert.deepEqual(
      g
        .inspect()
        .canonical.filter((r) => r.lineage === 'new-origin-verified')
        .map((r) => r.devId),
      [1141, 1142],
    );
    assert.equal(
      f.init({ ...overrides, stateDir: join(f.root, 'other-state'), gatePath: join(f.root, 'other-gate.json') }).status,
      2,
    );
  },
);
