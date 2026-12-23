import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  linkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Store } from '../store.mjs';

const cli = fileURLToPath(new URL('../tools/queue-route-audit.mjs', import.meta.url));
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const taskText = (id) => 'Dev-задача #' + id + ' do not leak SECRET-TASK-TEXT';
const makeRow = (id, project, generation, queuedAt, queueOrder, status = 'queued', workerMayTake = true) => ({
  id,
  ref: 'tfc:pack/pack:' + id,
  project,
  queueGeneration: generation,
  queuedAt,
  queueOrder,
  status,
  workerMayTake,
});
function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'queue-route-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'old.db'),
    target = join(root, 'new.db'),
    other = join(root, 'other.db');
  const canonicalPath = join(root, 'canonical.json'),
    manifestPath = join(root, 'manifest.json');
  for (const file of [source, target, other]) new Store(file).db.close();
  const registry = ['repo-a', 'repo-b'];
  function alter(file, f) {
    const store = new Store(file);
    try {
      return f(store);
    } finally {
      store.db.close();
    }
  }
  function finish(
    rows,
    {
      files = [
        ['old', 'source', source],
        ['pair', 'source', other],
        ['destination', 'destination', target],
      ],
      manifestTransform = (v) => v,
    } = {},
  ) {
    writeFileSync(
      canonicalPath,
      JSON.stringify({ schema: 1, refPrefix: 'tfc:pack/pack:', completeQueued: true, rows }),
    );
    writeFileSync(
      manifestPath,
      JSON.stringify(
        manifestTransform({
          schema: 1,
          registry,
          canonical: { path: canonicalPath, sha256: sha(canonicalPath) },
          sources: files.map(([id, role, path]) => ({ id, role, path, sha256: sha(path) })),
        }),
      ),
    );
  }
  function audit() {
    const before = readdirSync(root)
      .sort()
      .map((p) => [p, sha(join(root, p))]);
    const r = spawnSync(process.execPath, [cli, manifestPath], { encoding: 'utf8' });
    assert.deepEqual(
      readdirSync(root)
        .sort()
        .map((p) => [p, sha(join(root, p))]),
      before,
    );
    assert.ok(!r.stdout.includes('SECRET-TASK-TEXT') && !r.stderr.includes('SECRET-TASK-TEXT'));
    assert.ok(!r.stdout.includes(root) && !r.stderr.includes(root));
    return { ...r, report: r.stdout ? JSON.parse(r.stdout) : null };
  }
  return { root, source, target, other, canonicalPath, manifestPath, alter, finish, audit };
}

test('actual Store copies: exact two-project queue order, migration candidate and already present; deterministic and unchanged', (t) => {
  const f = fixture(t);
  const a = f.alter(f.source, (s) => s.add('repo-a', taskText(11), 50, 4));
  const b = f.alter(f.source, (s) => {
    const row = s.add('repo-b', taskText(10), 50, 2);
    s.update(row.id, { status: 'blocked', blockedReason: 'SECRET-TASK-TEXT', readyAt: null, readyGeneration: 2 });
    return row;
  });
  const sqlRow = f.alter(f.source, (s) => s.db.prepare('select * from tasks where id=?').get(a.id));
  f.alter(f.target, (s) =>
    s.db
      .prepare('insert into tasks(id,project,dev_id,status,created,data,queue_at) values(?,?,?,?,?,?,?)')
      .run(sqlRow.id, sqlRow.project, sqlRow.dev_id, sqlRow.status, sqlRow.created, sqlRow.data, sqlRow.queue_at),
  );
  f.finish([makeRow(11, 'repo-a', 4, 50, 1), makeRow(10, 'repo-b', 2, 50, 0)]);
  const one = f.audit(),
    two = f.audit();
  assert.equal(one.status, 0, one.stderr);
  assert.equal(one.stdout, two.stdout);
  assert.equal(one.report.reportSha256, two.report.reportSha256);
  assert.deepEqual(
    one.report.queued.map((r) => [r.devId, r.queueId, r.verdict]),
    [
      [10, b.id, 'safe-never-started'],
      [11, a.id, 'already-present-exact'],
    ],
  );
  assert.equal(one.report.inventory.find((r) => r.devId === 10).status, 'blocked');
  assert.match(one.report.reportSha256, /^[a-f0-9]{64}$/);
});

test('wrong project, unknown/unassigned, stale/future generation, changed order, denied and missing local all HOLD', (t) => {
  const f = fixture(t);
  f.alter(f.source, (s) => {
    for (const [id, project, gen, at] of [
      [1, 'repo-a', 1, 10],
      [2, 'unassigned', 1, 20],
      [3, 'repo-a', 1, 30],
      [4, 'repo-b', 3, 40],
      [5, 'repo-a', 1, 49],
      [6, 'repo-a', 1, 60],
      [7, 'repo-a', null, 70],
      [8, 'repo-a', 1, 80],
    ])
      s.add(project, taskText(id), at, gen);
  });
  f.finish([
    makeRow(1, 'repo-b', 1, 10, 0),
    makeRow(2, null, 1, 20, 1),
    makeRow(3, 'repo-a', 2, 30, 2),
    makeRow(4, 'repo-b', 2, 40, 3),
    makeRow(5, 'repo-a', 1, 50, 4),
    makeRow(6, 'repo-a', 1, 60, 5, 'queued', false),
    makeRow(7, 'repo-a', 1, 70, 6),
    makeRow(8, 'repo-a', 1, 80, null, 'doing'),
    makeRow(9, 'repo-a', 1, 90, 7),
  ]);
  const r = f.audit();
  assert.equal(r.status, 0, r.stderr);
  const v = Object.fromEntries(r.report.inventory.map((x) => [x.devId, x.verdict]));
  assert.deepEqual(v, {
    1: 'hold-project-mismatch',
    2: 'hold-unregistered',
    3: 'hold-superseded',
    4: 'hold-canonical-generation-stale',
    5: 'hold-order-mismatch',
    6: 'hold-canonical-denied',
    7: 'hold-malformed-local-record',
    8: 'hold-canonical-not-queued',
  });
  assert.equal(r.report.queued.at(-1).verdict, 'hold-no-local-match');
});

test('terminal pre-agent claim unknown / failed effect (#944/#1024 analog), running and prior attempt never replay', (t) => {
  const f = fixture(t);
  f.alter(f.source, (s) => {
    let row = s.add('repo-a', taskText(944), 10, 3);
    s.update(row.id, { status: 'failed', attempts: [{ number: 1 }], trackerQueueHold: true });
    s.db
      .prepare('INSERT INTO attempt_results(task_id,number,outcome,reason,result,finalized_at) VALUES(?,?,?,?,?,?)')
      .run(
        row.id,
        1,
        'failed',
        'SECRET-TASK-TEXT',
        JSON.stringify({ stageEvidence: { claimOutcomeUncertain: true } }),
        10,
      );
    row = s.add('repo-b', taskText(1024), 20, 2);
    s.update(row.id, { status: 'failed', attempts: [{ number: 1 }] });
    row = s.add('repo-a', taskText(2000), 30, 2);
    s.update(row.id, { status: 'running', attempts: [] });
    row = s.add('repo-b', taskText(3000), 1, 1);
    s.update(row.id, { status: 'completed', attempts: [{ number: 1 }] });
    s.add('repo-b', taskText(3000), 40, 2);
    row = s.add('repo-b', taskText(4000), 50, 1);
    s.db
      .prepare('INSERT INTO attempt_results(task_id,number,outcome,result,finalized_at) VALUES(?,?,?,?,?)')
      .run(row.id, 1, 'failed', '{}', 1);
  });
  f.finish([
    makeRow(944, 'repo-a', 3, 10, 0),
    makeRow(1024, 'repo-b', 2, 20, null, 'doing'),
    makeRow(2000, 'repo-a', 2, 30, null, 'doing'),
    makeRow(3000, 'repo-b', 2, 40, 1),
    makeRow(4000, 'repo-b', 1, 50, 2),
  ]);
  const r = f.audit();
  assert.equal(r.status, 0, r.stderr);
  for (const id of [944, 1024]) assert.equal(r.report.inventory.find((x) => x.devId === id).verdict, 'hold-terminal');
  assert.equal(r.report.inventory.find((x) => x.devId === 2000).verdict, 'hold-running');
  assert.equal(r.report.inventory.find((x) => x.devId === 3000 && x.generation === 2).verdict, 'hold-prior-execution');
  assert.equal(r.report.inventory.find((x) => x.devId === 4000).verdict, 'hold-execution-evidence');
  assert.ok(r.report.queued.every((x) => x.queueId === null));
});

test('different UUIDs for same dev generation and conflicting reused UUID fail closed globally', (t) => {
  const f = fixture(t);
  const a = f.alter(f.source, (s) => {
    s.add('repo-a', taskText(1), 10, 1);
    return s.add('repo-a', taskText(3), 30, 1);
  });
  f.alter(f.other, (s) => {
    s.add('repo-b', taskText(2), 20, 1);
    s.add('repo-b', taskText(1), 10, 1);
    const row = s.add('repo-a', taskText(4), 40, 1),
      data = { ...row, id: a.id };
    s.db.prepare('update tasks set id=?,data=? where id=?').run(a.id, JSON.stringify(data), row.id);
  });
  f.finish([
    makeRow(1, 'repo-a', 1, 10, 0),
    makeRow(2, 'repo-b', 1, 20, 1),
    makeRow(3, 'repo-a', 1, 30, 2),
    makeRow(4, 'repo-a', 1, 40, 3),
  ]);
  const r = f.audit();
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(r.report.conflicts, [1, 3, 4]);
  assert.equal(r.report.inventory.find((x) => x.devId === 2).verdict, 'hold-global-collision');
  assert.ok(r.report.queued.every((x) => x.queueId === null));
});

test('duplicate canonical id, bad canonical order, wrong ref, false completeness and pin mismatch fail with redacted errors', (t) => {
  const f = fixture(t);
  const row = makeRow(1, 'repo-a', 1, 10, 0);
  for (const rows of [[row, row], [{ ...row, queueOrder: 1 }], [{ ...row, ref: 'tfc:other/other:1' }]]) {
    f.finish(rows);
    const r = f.audit();
    assert.equal(r.status, 2);
    assert.equal(r.report, null);
  }
  f.finish([row]);
  writeFileSync(
    f.canonicalPath,
    JSON.stringify({ schema: 1, refPrefix: 'tfc:pack/pack:', completeQueued: false, rows: [row] }),
  );
  let r = f.audit();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /file-digest-mismatch/);
  const m = JSON.parse(readFileSync(f.manifestPath));
  m.canonical.sha256 = sha(f.canonicalPath);
  writeFileSync(f.manifestPath, JSON.stringify(m));
  r = f.audit();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /invalid-canonical-snapshot/);
});

test('symlink, hardlink, same file alias, sidecar or tampered identity refused without writes', (t) => {
  const f = fixture(t);
  const link = join(f.root, 'symlink.db');
  symlinkSync(f.source, link);
  f.finish([], {
    files: [
      ['old', 'source', link],
      ['destination', 'destination', f.target],
    ],
  });
  let r = f.audit();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /symlink-path/);
  const hard = join(f.root, 'hard.db');
  linkSync(f.source, hard);
  f.finish([], {
    files: [
      ['old', 'source', hard],
      ['destination', 'destination', f.target],
    ],
  });
  r = f.audit();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not-private-regular-copy/);
  rmSync(hard);
  f.finish([], {
    files: [
      ['old', 'source', f.source],
      ['destination', 'destination', f.source],
    ],
  });
  r = f.audit();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /duplicate-file-identity/);
  const sidecar = f.source + '-wal';
  writeFileSync(sidecar, 'not a real WAL');
  f.finish([]);
  r = f.audit();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /sqlite-sidecar-present/);
  rmSync(sidecar);
  f.alter(f.source, (s) => {
    const a = s.add('repo-a', taskText(1), 10, 1);
    s.db.prepare('update tasks set dev_id=2 where id=?').run(a.id);
  });
  f.finish([]);
  r = f.audit();
  assert.equal(r.status, 2);
  assert.equal(r.report.diagnostics[0].reason, 'identity-mismatch-dev-id');
  assert.deepEqual(r.report.conflicts, [1, 2]);
});

test('unexplained pending error and orphan attempt evidence cannot become migratable', (t) => {
  const f = fixture(t);
  f.alter(f.source, (s) => {
    const row = s.add('repo-a', taskText(1), 10, 1);
    s.update(row.id, { error: 'unknown result before claim' });
    const other = s.add('repo-b', taskText(2), 20, 1);
    s.update(other.id, { effectConfirmed: false });
  });
  f.finish([makeRow(1, 'repo-a', 1, 10, 0)]);
  let r = f.audit();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.report.inventory[0].verdict, 'hold-execution-evidence');
  assert.equal(r.report.inventory[1].verdict, 'hold-execution-evidence');
  f.alter(f.source, (s) => {
    s.db
      .prepare('INSERT INTO attempt_results(task_id,number,outcome,result,finalized_at) VALUES(?,?,?,?,?)')
      .run('33333333-3333-3333-3333-333333333333', 1, 'failed', '{}', 1);
  });
  f.finish([makeRow(1, 'repo-a', 1, 10, 0)]);
  r = f.audit();
  assert.equal(r.status, 2);
  assert.equal(r.report.diagnostics[0].reason, 'orphan-task-evidence');
});

test('legacy malformed cancelled row is diagnosed, valid unrelated pending remains eligible, same dev held', (t) => {
  const f = fixture(t);
  f.alter(f.source, (s) => {
    const old = s.add('repo-a', taskText(1), 10, 1);
    s.update(old.id, { status: 'cancelled' });
    s.db
      .prepare('UPDATE tasks SET created=0, queue_at=NULL, data=? WHERE id=?')
      .run(JSON.stringify({ id: old.id, devId: 1, status: 'cancelled', text: taskText(1) }), old.id);
    s.add('repo-a', taskText(1), 20, 2);
    s.add('repo-b', taskText(2), 30, 2);
  });
  f.finish([makeRow(1, 'repo-a', 2, 20, 0), makeRow(2, 'repo-b', 2, 30, 1)]);
  const r = f.audit();
  assert.equal(r.status, 0, r.stderr);
  const old = r.report.inventory.find((x) => x.status === 'cancelled');
  assert.equal(old.verdict, 'hold-malformed-local-record');
  assert.deepEqual(old.validationFailures, [
    'json-project',
    'sql-created-at',
    'json-created-at',
    'sql-queue-at',
    'json-generation',
    'json-attempts',
  ]);
  assert.equal(
    r.report.inventory.find((x) => x.devId === 1 && x.status === 'pending').verdict,
    'hold-malformed-related-record',
  );
  assert.equal(r.report.queued[0].queueId, null);
  assert.equal(r.report.queued[1].verdict, 'safe-never-started');
  assert.equal(r.stdout, f.audit().stdout);
});

test('invalid SQL dev identity is redacted global hold; corrupt JSON with known SQL identity is a scoped hold', (t) => {
  const f = fixture(t);
  f.alter(f.source, (s) => {
    const bad = s.add('repo-a', taskText(1), 10, 1);
    s.update(bad.id, { status: 'cancelled' });
    s.db.prepare('UPDATE tasks SET data=? WHERE id=?').run('SECRET-TASK-TEXT corrupt JSON', bad.id);
    s.add('repo-b', taskText(2), 20, 1);
  });
  const queued = [makeRow(2, 'repo-b', 1, 20, 0)];
  f.finish(queued);
  let r = f.audit();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.report.queued[0].verdict, 'safe-never-started');
  f.alter(f.source, (s) => {
    s.db.prepare("UPDATE tasks SET id=?, dev_id=? WHERE status='cancelled'").run('SECRET-TASK-TEXT malformed id', 0);
  });
  f.finish(queued);
  r = f.audit();
  assert.equal(r.status, 2, r.stderr);
  const malformed = r.report.inventory.find((x) => x.status === 'cancelled');
  assert.equal(malformed.queueId, null);
  assert.match(malformed.invalidQueueIdSha256, /^[a-f0-9]{64}$/);
  assert.equal(malformed.devId, null);
  assert.match(malformed.invalidDevIdSha256, /^[a-f0-9]{64}$/);
  assert.equal(r.report.diagnostics[0].reason, 'unknown-local-dev-id');
  assert.equal(r.report.inventory.find((x) => x.devId === 2).verdict, 'hold-global-collision');
  assert.equal(r.report.queued[0].queueId, null);
});
