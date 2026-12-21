import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { checkpointWorktree } from '../save-worktree.mjs';
import { run } from '../process.mjs';
import { recoverAttempt, rootSessionForAttempt } from '../recovery.mjs';
import { safeStreamRecovery } from '../interruption-recovery.mjs';
import { completionCaveat, Worker } from '../worker.mjs';
import { automaticReleaseOwnsDelivery } from '../project-profiles.mjs';

const git = (repo, ...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture(t, projectName = 'example') {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-release-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const bare = path.join(temp, 'origin.git');
  const repo = path.join(temp, 'working');
  const worktree = path.join(temp, 'attempt');
  git(temp, 'init', '--bare', '--initial-branch=main', bare);
  git(temp, 'init', '--initial-branch=main', repo);
  git(repo, 'config', 'user.email', 'fixture@example.com');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'commit', '--allow-empty', '-m', 'base');
  git(repo, 'push', 'origin', 'main');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-b', 'attempt', worktree, 'main');
  git(worktree, 'commit', '--allow-empty', '-m', 'change 1');
  git(worktree, 'commit', '--allow-empty', '-m', 'change 2');
  const commits = git(worktree, 'log', '--format=%H', 'main..HEAD').split('\n');
  const project = { repo, profile: 'preparation' };
  const ctx = Object.assign(Object.create(Worker.prototype), { config: { projects: { [projectName]: project } } });
  ctx.serialRelease = async (fn) => fn();
  const task = { id: 'fixture', project: projectName };
  const attempt = { number: 5, worktree, branch: 'attempt' };
  const release = () => ctx.releaseStage({ task, attempt, result: { ok: true, commits } });
  return { repo, bare, worktree, commits, release, base, project, ctx, task, attempt };
}

test('removed worktree: independently confirms both exact ancestor commits without claiming checks or deploy', async (t) => {
  const { repo, bare, worktree, release, project } = fixture(t);
  project.profile = 'site';
  project.autoDeploySite = true;
  git(repo, 'merge', '--no-ff', 'attempt', '-m', 'manual ship');
  git(repo, 'push', 'origin', 'main');
  const head = git(bare, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'remove', worktree);
  const receipt = await release();
  assert.equal(receipt.delivery, 'git-confirmed');
  assert.equal(receipt.checks, 'not-run');
  assert.equal(receipt.ready, false);
  assert.equal(receipt.commit, head);
  assert.equal(git(bare, 'rev-parse', 'HEAD'), head);
});

test('removed worktree: local objects without remote ancestry do not count as delivered', async (t) => {
  const { repo, bare, worktree, release, base, commits } = fixture(t);
  git(repo, 'push', 'origin', `${commits[1]}:refs/heads/main`);
  git(repo, 'worktree', 'remove', worktree);
  const receipt = await release();
  assert.equal(receipt.delivery, 'blocked');
  assert.match(receipt.reason, /не все коммиты/);
  assert.equal(git(bare, 'rev-parse', 'HEAD'), commits[1]);
  assert.notEqual(git(bare, 'rev-parse', 'HEAD'), base);
});

test('removed worktree: unreachable remote cannot imply absence or delivery', async (t) => {
  const { repo, worktree, release, base } = fixture(t);
  git(repo, 'worktree', 'remove', worktree);
  git(repo, 'remote', 'set-url', 'origin', path.join(repo, 'missing-origin'));
  const receipt = await release();
  assert.equal(receipt.delivery, 'blocked');
  assert.match(receipt.reason, /не удалось подтвердить/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), base);
});

test('existing worktree uses the ordinary pre-release path and honors push opt-out', async (t) => {
  const { bare, release, base, ctx } = fixture(t);
  ctx.observeReleaseWithoutWorktree = () => assert.fail('unexpected fallback');
  const receipt = await release();
  assert.equal(receipt.delivery, 'push-hold');
  assert.equal(git(bare, 'rev-parse', 'HEAD'), base);
});

test('automatic owner is only enabled by the matching protected profile flag; absent means manual', () => {
  for (const flags of [{}, { autoDeploySite: false }, { autoPushMain: false }])
    assert.equal(automaticReleaseOwnsDelivery('tfc-plans', flags), false);
  assert.equal(automaticReleaseOwnsDelivery('tfc-plans', { autoDeploySite: true }), true);
  assert.equal(automaticReleaseOwnsDelivery('tfc-plans', { autoPushMain: true }), true);
  assert.equal(automaticReleaseOwnsDelivery('example', { autoDeploySite: true }), false);
  assert.equal(automaticReleaseOwnsDelivery('example', { autoPushMain: true }), true);
});

test('site can merge and push without requesting or running deployment', async (t) => {
  const { repo, bare, worktree, release, project, ctx } = fixture(t, 'tfc-plans');
  project.profile = 'site';
  project.autoPushMain = true;
  const manifest = { scripts: { lint: 'node -e "process.exit(0)"', 'deploy:site': 'node -e "process.exit(99)"' } };
  fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify(manifest));
  fs.mkdirSync(path.join(worktree, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // Файлы служат только изолированной заглушкой проверок, рабочая копия для выпуска чистая.
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\npackage.json\nnode_modules/\n');
  let intent;
  ctx.store = {
    recordAttemptReleaseIntent: (_id, _number, value) => {
      intent = value;
      return true;
    },
  };
  const receipt = await release();
  assert.equal(receipt.checks, 'passed');
  assert.equal(receipt.delivery, 'pushed');
  assert.equal(receipt.ready, true);
  assert.equal(intent.siteDeployRequested, false);
  assert.equal(receipt.commit, git(bare, 'rev-parse', 'main'));
  assert.equal(git(repo, 'show', '-s', '--format=%P', 'HEAD').split(' ').length, 2);
});

test('successful model edits are saved locally even when it forgot to commit', async (t) => {
  const { worktree } = fixture(t);
  fs.writeFileSync(path.join(worktree, 'result.md'), 'готовая работа\n');
  const head = await checkpointWorktree(worktree, 'attempt', 1028);
  assert.equal(head, git(worktree, 'rev-parse', 'HEAD'));
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  assert.equal(git(worktree, 'show', 'HEAD:result.md'), 'готовая работа');
  assert.equal(await checkpointWorktree(worktree, 'attempt', 1028), null);
});

test('autosave refuses main or a different task branch without staging changes', async (t) => {
  const { repo, worktree } = fixture(t);
  fs.writeFileSync(path.join(worktree, 'result.md'), 'результат');
  await assert.rejects(checkpointWorktree(worktree, 'other-task', 1028), /ветка/);
  await assert.rejects(checkpointWorktree(repo, 'main', 1028), /ветка/);
  assert.equal(git(worktree, 'diff', '--cached', '--name-only'), '');
});

function dirtySnapshot(repo, worktree, bare) {
  const draft = path.join(worktree, 'draft.txt');
  const extra = path.join(worktree, 'extra.txt');
  fs.writeFileSync(draft, 'подготовленная версия\n');
  git(worktree, 'add', 'draft.txt');
  fs.appendFileSync(draft, 'дальнейшие правки\n');
  fs.writeFileSync(extra, 'новый файл\n');

  const index = git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  return () => ({
    refs: git(repo, 'show-ref'),
    remote: git(bare, 'show-ref'),
    trees: git(repo, 'worktree', 'list', '--porcelain'),
    branch: git(worktree, 'symbolic-ref', 'HEAD'),
    index: fs.readFileSync(index),
    draft: fs.readFileSync(draft),
    extra: fs.readFileSync(extra),
  });
}

test('автосохранение после смены ветки с тем же SHA сохраняет индекс и незакоммиченные правки (#398)', async (t) => {
  const { repo, worktree, attempt, bare } = fixture(t);
  const snapshot = dirtySnapshot(repo, worktree, bare);
  // Моделируем расхождение, не приписывая конкретной команде смену ветки в реальной попытке.
  git(worktree, 'switch', '-c', 'feat/unassigned');
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', attempt.branch));
  const before = snapshot();
  await assert.rejects(checkpointWorktree(worktree, attempt.branch, 398), /рабочая ветка не совпадает с назначенной/);
  assert.deepEqual(snapshot(), before);
  assert.equal(git(worktree, 'show', ':draft.txt'), 'подготовленная версия');
  assert.equal(git(worktree, 'ls-files', '--others', '--exclude-standard'), 'extra.txt');
});

test('изолированный контракт checkpoint и продолжения прежней попытки без внешних действий (#1057)', async (t) => {
  const { repo, worktree, bare, base, project, task, attempt } = fixture(t);
  const snapshot = dirtySnapshot(repo, worktree, bare);
  const dir = fs.mkdtempSync(path.join(path.dirname(repo), 'record-'));
  const sessionId = 'ses_previous';
  Object.assign(attempt, { dir, provider: 'nvidia', model: 'nvidia/test' });
  Object.assign(task, { queueGeneration: 7, attempts: [attempt] });
  const provenance = { queueId: task.id, queueGeneration: 7, attemptNumber: attempt.number, rootSessionId: sessionId };
  const result = { ok: false, agentStarted: true, resumeable: true, toolUsed: false, sessionId, provenance };
  fs.writeFileSync(path.join(dir, 'base.txt'), base);
  fs.writeFileSync(path.join(dir, 'input.json'), JSON.stringify({ provider: attempt.provider }));
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({ rootSessionId: sessionId }));

  const original = run.getImplementation();
  t.after(() => run.setImplementation(original));
  let sessionReads = 0;
  run.setImplementation(async (command, args, options) => {
    if (command === 'git') {
      assert.equal(args[0], '-C');
      assert.ok([repo, worktree, fs.realpathSync(worktree)].includes(args[1]));
      assert.ok(
        [
          ['worktree', 'list', '--porcelain'],
          ['branch', '--show-current'],
          ['cat-file', '-e', base + '^{commit}'],
          ['merge-base', '--is-ancestor', base, 'HEAD'],
        ].some((read) => isDeepStrictEqual(args.slice(2), read)),
      );
      return original(command, args, options);
    }
    assert.equal(command, 'fixture-session-list');
    assert.deepEqual(args, ['session', 'list', '--standalone', '--format', 'json', '--max-count', '1000']);
    sessionReads++;
    return { stdout: JSON.stringify([{ id: sessionId, directory: worktree }]) };
  });

  // Только контракт тестового стенда. Поколение, доставка и передача работы не проверяются
  // самой recoverAttempt. Успешная сверка не даёт разрешения запускать модель или повторять выпуск.
  async function inspect(row, receipt) {
    if (
      !safeStreamRecovery(task, attempt, row) ||
      !Number.isSafeInteger(task.queueGeneration) ||
      task.queueGeneration <= 0 ||
      row.provenance.queueGeneration !== task.queueGeneration ||
      row.sessionId !== (await rootSessionForAttempt(attempt)) ||
      receipt?.delivery !== 'not-requested' ||
      !isDeepStrictEqual(receipt.provenance, provenance) ||
      completionCaveat(row).completionKind
    )
      return null;
    return recoverAttempt(project, attempt, { agentHome: dir, opencode: 'fixture-session-list' });
  }
  const before = snapshot();
  const noDelivery = { delivery: 'not-requested', provenance: { ...provenance } };
  assert.deepEqual(await inspect(result, noDelivery), {
    sessionId,
    worktree,
    branch: attempt.branch,
    base,
    from: attempt.number,
    provider: attempt.provider,
  });
  assert.equal(sessionReads, 1);
  for (const change of [
    { queueId: 'other' },
    { attemptNumber: 4 },
    { queueGeneration: 6 },
    { queueGeneration: undefined },
    { rootSessionId: 'ses_other' },
  ]) {
    assert.equal(await inspect({ ...result, provenance: { ...provenance, ...change } }, noDelivery), null);
  }
  assert.equal(
    await inspect(
      { ...result, sessionId: 'ses_other', provenance: { ...provenance, rootSessionId: 'ses_other' } },
      noDelivery,
    ),
    null,
  );
  for (const receipt of [
    null,
    { ...noDelivery, provenance: { ...provenance, queueGeneration: 6 } },
    { ...noDelivery, delivery: 'verification-failed' },
    { ...noDelivery, delivery: 'deploy-unknown' },
    { ...noDelivery, delivery: 'pushed' },
  ])
    assert.equal(await inspect(result, receipt), null);
  for (const change of [
    { completionKind: 'handoff' },
    { result: 'Остаток работы вынесен в задачу #818.' },
    { toolUsed: true },
  ])
    assert.equal(await inspect({ ...result, ...change }, noDelivery), null);
  assert.deepEqual(snapshot(), before);

  git(worktree, 'switch', '-c', 'feat/unassigned');
  const changed = snapshot();
  await assert.rejects(inspect(result, noDelivery), /Ветка сохранённого worktree изменилась/);
  await assert.rejects(checkpointWorktree(worktree, attempt.branch, 1057), /рабочая ветка не совпадает/);
  assert.equal(sessionReads, 1);
  assert.deepEqual(snapshot(), changed);
});

test('unsaved changes block release even when the model claims success', async (t) => {
  const { worktree, release } = fixture(t);
  fs.writeFileSync(path.join(worktree, 'forgotten.md'), 'несохранённый код');
  const receipt = await release();
  assert.equal(receipt.ready, false);
  assert.equal(receipt.delivery, 'blocked');
  assert.match(receipt.reason, /несохранённые/);
});

test('Без коммитов: чистое дерево пропускает выпуск без заявления о приёмке', async (t) => {
  const { repo, bare, worktree, base, ctx, task, attempt, project } = fixture(t);
  git(worktree, 'reset', '--hard', base);
  project.profile = 'worker';
  fs.writeFileSync(
    path.join(worktree, 'package.json'),
    JSON.stringify({ scripts: { contracts: 'node -e "process.exit(97)"' } }),
  );
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\npackage.json\n');
  const receipt = await ctx.releaseStage({ task, attempt, result: { ok: true, commits: [] } });
  assert.equal(receipt.checks, 'not-run');
  assert.equal(receipt.delivery, 'not-requested');
  assert.equal(receipt.ready, true);
  assert.equal(receipt.accepted, undefined);
  assert.equal(git(bare, 'rev-parse', 'HEAD'), base);
  fs.writeFileSync(path.join(worktree, 'untracked.md'), 'чужая правка');
  const dirty = await ctx.releaseStage({ task, attempt, result: { ok: true, commits: [] } });
  assert.equal(dirty.delivery, 'blocked');
  fs.unlinkSync(path.join(worktree, 'untracked.md'));
  git(worktree, 'commit', '--allow-empty', '-m', 'hidden');
  const hidden = await ctx.releaseStage({ task, attempt, result: { ok: true, commits: [] } });
  assert.equal(hidden.delivery, 'blocked');
});

test('Ошибка выпуска сохраняет этап и код без вывода подпроцесса', async (t) => {
  const { repo, bare, worktree, base, project, release } = fixture(t);
  project.profile = 'worker';
  project.autoPushMain = true;
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\npackage.json\ncheck-distribution.mjs\n');
  const secret = 'fixture-secret-never-in-receipt';
  for (const stage of ['contracts', 'smoke', 'distribution']) {
    const fail = `node -e "console.error('${secret}');process.exit(7)"`;
    const pass = 'node -e "process.exit(0)"';
    fs.writeFileSync(
      path.join(worktree, 'package.json'),
      JSON.stringify({
        scripts: {
          contracts: stage === 'contracts' ? fail : pass,
          smoke: stage === 'smoke' ? fail : pass,
        },
      }),
    );
    fs.writeFileSync(path.join(worktree, 'check-distribution.mjs'), `console.error('${secret}');process.exit(7);`);
    const receipt = await release();
    assert.equal(receipt.delivery, 'blocked');
    assert.equal(receipt.checks, 'failed');
    assert.deepEqual(receipt.failure, { stage, class: 'exit', code: 7 });
    assert.ok(!JSON.stringify(receipt).includes(secret));
    assert.ok(!JSON.stringify(receipt).includes(worktree));
    assert.equal(git(bare, 'rev-parse', 'HEAD'), base);
  }
});

test('Классификатор ограничивает этапы и не раскрывает вывод при таймауте', async () => {
  const { runReleaseChecks, releaseCheckStage } = await import('../release-checks.mjs');
  assert.equal(releaseCheckStage('npm', ['run', 'secret-name']), 'project-check');
  const receipt = await runReleaseChecks([['node', ['-e', 'setTimeout(()=>{},5000)'], 10]], os.tmpdir());
  assert.deepEqual(receipt, { stage: 'project-check', class: 'timeout', code: null });
  const { runScoped } = await import('../process.mjs');
  const probe = await runScoped(process.execPath, ['-e', ''], { cwd: os.tmpdir() });
  const missing = await runReleaseChecks([['/definitely-missing-secret-command', [], 10000]], os.tmpdir());
  assert.deepEqual(
    missing,
    probe.scoped
      ? { stage: 'project-check', class: 'exit', code: 1 }
      : { stage: 'project-check', class: 'missing-tool', code: 'ENOENT' },
  );
});

test('Безопасный сбой сохраняется через reconcile, журнал, diagnose и публичную историю', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-observation-'));
  const worker = new Worker(
    { stateDir: dir, projects: {}, agentName: 'fixture', maxAttempts: 1, pollMs: 25 },
    {
      async inspect() {
        return { LoadState: 'loaded', ActiveState: 'inactive', SubState: 'dead', MainPID: 0, Result: 'success' };
      },
    },
  );
  t.after(async () => {
    await worker.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { safeReleaseFailure, releaseFailureReason } = await import('../release-checks.mjs');
  const failure = { stage: 'contracts', class: 'exit', code: 7 };
  const secret = 'fixture-secret-not-for-projection';
  for (const bad of [
    { ...failure, stage: secret },
    { ...failure, class: secret },
    { ...failure, code: secret },
    { ...failure, stderr: secret },
  ])
    assert.equal(safeReleaseFailure(bad), null);
  worker.releaseStage = async () => ({
    ready: false,
    checks: 'failed',
    delivery: 'blocked',
    reason: releaseFailureReason(failure),
    failure,
  });
  const row = worker.store.add('fixture', 'Dev-задача #1051');
  const attempt = {
    number: 1,
    unit: 'fixture-unit',
    dir,
    startedAt: Date.now() - 100,
    provider: 'nvidia',
    model: 'fixture',
    activeMs: 50,
  };
  worker.store.update(row.id, { status: 'running', attempts: [attempt] });
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ok: true, commits: [], finishedAt: Date.now() }));
  await worker.reconcile(worker.store.get(row.id));
  assert.deepEqual(worker.store.attemptRelease(row.id, 1).failure, failure);
  const journal = fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8');
  assert.match(journal, /класс exit, код 7/);
  const snapshot = await worker.snapshot();
  assert.deepEqual(snapshot.history[0].release.failure, failure);
  assert.match(snapshot.history[0].release.warning, /код 7/);
  const diagnosis = await worker.diagnose(row.id);
  assert.deepEqual(diagnosis.attempts[0].release.failure, failure);
  assert.ok(!JSON.stringify(snapshot).includes(secret));
  // Историческая/повреждённая квитанция не протаскивает произвольный failure в публичный снимок.
  worker.store.attemptRelease = () => ({
    ready: false,
    checks: 'failed',
    delivery: 'blocked',
    failure: { ...failure, code: secret },
    reason: secret,
  });
  const malformed = await worker.snapshot();
  assert.equal(malformed.history[0].release.failure, undefined);
  assert.ok(!JSON.stringify(malformed).includes(secret));
});

test('Пустой список без worktree остаётся отсутствием выпуска, а не приёмкой', async () => {
  const ctx = Object.assign(Object.create(Worker.prototype), {
    config: { projects: { fixture: { repo: os.tmpdir() } } },
  });
  const receipt = await ctx.releaseStage({
    task: { project: 'fixture' },
    attempt: { number: 1 },
    result: { ok: true, commits: [] },
  });
  assert.equal(receipt.ready, true);
  assert.equal(receipt.checks, 'not-run');
  assert.equal(receipt.delivery, 'not-requested');
  assert.equal(receipt.accepted, undefined);
});
