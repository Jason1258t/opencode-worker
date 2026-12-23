// Одноразовый Linux runner. Входы и ключи создаются только для этой проверки.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Scheduler } from '../scheduler.mjs';
import { Store } from '../store.mjs';
import { createWorktreeQuarantine } from '../workspace-quarantine.mjs';
import { openWorkspaceTools } from '../workspace-tools.mjs';
import { workspaceTelemetry } from '../workspace-telemetry.mjs';
import { weeklySnapshotJob } from '../weekly-workspace-audit.mjs';

const [role, root] = process.argv.slice(2);
assert.ok(process.getuid() > 0 && root && fs.realpathSync(root) === root);
const hash = (data) => createHash('sha256').update(data).digest('hex');
const print = (value) => console.log(JSON.stringify({ role, uid: process.getuid(), value }));

async function archive() {
  const vault = root + '/vault',
    repo = root + '/demo',
    origin = root + '/origin.git';
  fs.mkdirSync(vault, { mode: 0o700 });
  const git = (cwd, ...args) =>
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
    }).trim();
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'init', '-b', 'main', repo);
  const store = new Store(root + '/queue.db');
  const grants = new DatabaseSync(root + '/grants.db');
  grants.exec('CREATE TABLE grants (id TEXT PRIMARY KEY, payload TEXT NOT NULL, expires INTEGER NOT NULL)');
  const { id } = store.add('demo', 'Dev-задача #1083', null, 7);
  const short = id.replaceAll('-', ''),
    branch = 'feat/ocw-1083-' + short.slice(0, 8) + '-1';
  const source = repo + '/.claude/worktrees/ocw-' + short + '-1';
  fs.writeFileSync(repo + '/tracked', 'delivered');
  git(repo, 'add', 'tracked');
  git(repo, 'commit', '-m', 'Готовая копия');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', 'origin', 'main');
  git(repo, 'worktree', 'add', '-b', branch, source);
  const head = git(repo, 'rev-parse', 'HEAD');
  assert.equal(git(origin, 'rev-parse', 'main'), head);
  const refs = git(repo, 'show-ref');
  store.update(id, { status: 'completed', attempts: [{ number: 1, worktree: source, branch, outcome: 'completed' }] });
  store.finalizeAttempt(id, 1, {
    outcome: 'completed',
    result: { ok: true, branch, commits: [head], provenance: { queueId: id, queueGeneration: 7, attemptNumber: 1 } },
  });
  store.recordAttemptReleaseIntent(id, 1, {
    project: 'demo',
    commit: head,
    ref: 'refs/heads/main',
    siteDeployRequested: false,
    originFingerprint: hash(repo + '\0' + origin),
  });
  store.recordAttemptRelease(id, 1, {
    ready: true,
    delivery: 'pushed',
    checks: 'passed',
    commit: head,
    ref: 'refs/heads/main',
  });
  const api = createWorktreeQuarantine({
    projects: { demo: { repo } },
    store,
    vault,
    consumeGrant: (r) =>
      grants
        .prepare('DELETE FROM grants WHERE id=? AND payload=? AND expires>?')
        .run(r.grantId, JSON.stringify(r), Date.now()).changes === 1,
  });
  const plan = await api.plan(id);
  const move = async (action, archiveId) => {
    const grantId = randomUUID().replaceAll('-', '');
    grants
      .prepare('INSERT INTO grants VALUES(?,?,?)')
      .run(grantId, JSON.stringify({ action, grantId, plan, archiveId }), Date.now() + 60000);
    const request = { id, action, expected: plan, grantId, archiveId };
    const result = await api.apply(request);
    await assert.rejects(api.apply(request));
    const receipt = await api.publishArchive(plan, action, hash(grantId));
    assert.equal(receipt.sha256, result.sha256);
    print(receipt);
    return result;
  };
  const held = await move('quarantine');
  assert.equal((await api.status(plan)).state, 'quarantined');
  assert.equal(fs.existsSync(source), false);
  assert.equal(git(vault + '/' + held.archiveId + '/verified.git', 'show', 'HEAD:tracked'), 'delivered');
  const restored = await move('restore', held.archiveId);
  assert.equal(restored.sha256, held.sha256);
  assert.equal((await api.status(plan)).state, 'original');
  assert.equal(git(repo, 'show-ref'), refs);
  assert.equal(git(source, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(source + '/tracked', 'utf8'), 'delivered');
  const row = store.get(id);
  fs.writeFileSync(
    root + '/identity.json',
    JSON.stringify({
      id,
      project: row.project,
      queueGeneration: row.queueGeneration,
      attempts: row.attempts.map(({ number, outcome }) => ({ number, outcome })),
    }),
    { flag: 'wx' },
  );
  store.close();
  grants.close();
}

async function repair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const bytes = (version) => fs.readFileSync(root + '/fixture-' + version);
  const catalog = ['1.0', '2.0'].map((version) => ({
    name: 'fixture',
    version,
    url: 'https://fixture.invalid/' + version,
    sha256: hash(bytes(version)),
    size: bytes(version).length,
    dependencies: [],
  }));
  // Вместо внешнего реестра используем два локально собранных ELF. Проверка образа и bwrap штатные.
  const api = openWorkspaceTools(
    root,
    { publicKey: publicKey.export({ type: 'spki', format: 'pem' }), catalog },
    { fetchBytes: async (item) => bytes(item.version) },
  );
  const run = async (action, version) => {
    const p = api.propose(action, 'fixture', version);
    const signature = sign(null, Buffer.from(JSON.stringify(p)), privateKey).toString('base64');
    const job = await api.run(api.submit(p, signature));
    assert.equal(job.state, 'applied', JSON.stringify(job));
    print({ action, version, events: job.events.map((e) => e.state), sha256: job.sha256 });
    return job;
  };
  await run('install', '1.0');
  const first = api.resolve('fixture');
  await run('install', '1.0');
  assert.equal(api.resolve('fixture'), first);
  await run('install', '2.0');
  const broken = api.resolve('fixture');
  fs.chmodSync(broken, 0o600);
  fs.writeFileSync(broken, 'corrupt');
  fs.chmodSync(broken, 0o500);
  assert.throws(() => api.resolve('fixture'));
  const fixed = await run('repair', '2.0');
  assert.equal(hash(fs.readFileSync(api.resolve('fixture'))), catalog[1].sha256);
  print(api.publishRepair(fixed.id));
  await run('rollback', '1.0');
  assert.equal(api.resolve('fixture'), first);
  api.close();
}

async function read() {
  const registry = JSON.parse(fs.readFileSync('/etc/ocw-direct/weekly.json'));
  for (const { repo } of Object.values(registry.projects)) {
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', [
      '-C',
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'Чистая копия',
    ]);
  }
  const scheduler = new Scheduler(registry, () => []);
  const task = scheduler.add({
    command: 'node',
    cwd: registry.projects.demo0.repo,
    args: ['scripts/workspaces.mjs', '--json'],
    everyMs: 604800000,
  });
  task.id = registry.weeklyWorkspaceAuditJobId;
  await scheduler.runDue();
  assert.equal(task.lastResult.code, 0, task.lastError);
  const file = registry.stateDir + '/schedule.json',
    before = hash(fs.readFileSync(file));

  const row = JSON.parse(fs.readFileSync(root + '/identity.json'));
  const config = { strictDirectPanel: true, weeklyWorkspaceAuditJobId: 'sch-fixture', stateDir: root };
  const job = weeklySnapshotJob(config);
  const view = workspaceTelemetry({ tasks: [row], result: () => null, jobId: config.weeklyWorkspaceAuditJobId, job });
  assert.equal(view.weekly?.lastAudit.projectCount, 19);
  assert.equal(view.weekly.lastRunStatus, 'succeeded');
  assert.equal(hash(fs.readFileSync(file)), before);
  assert.equal(task.runs, 1);
  assert.equal(view.archive.status, 'restored');
  assert.equal(view.repair.status, 'applied');
  print(view);
}
await { archive, repair, read }[role]();
