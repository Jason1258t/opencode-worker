import { publishWorkspaceReceipt } from './workspace-receipts.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { recordedProjectWorktrees } from './registered-worktrees.mjs';
import { workspaceGit as git, inspectCheckout } from './weekly-workspace-audit.mjs';
import { withMainCloneLock } from './workspaces.mjs';

const check = (ok) => {
  if (!ok) throw new Error('Не подтверждены условия карантина рабочей копии');
};
const canonical = (dir) => fs.realpathSync(dir) === dir && fs.lstatSync(dir).isDirectory();
const absent = (file) => !fs.lstatSync(file, { throwIfNoEntry: false });
const digest = (value) => createHash('sha256').update(value).digest('hex');
const fingerprint = (file) => {
  const stat = fs.lstatSync(file, { bigint: true });
  return [stat.dev, stat.ino].join(':');
};

function durable(file, data) {
  const fd = fs.openSync(file, data === undefined ? 'r' : 'wx', 0o600);
  try {
    if (data !== undefined) fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function checksum(file) {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }))
    hash.update(chunk);
  return hash.digest('hex');
}

// Владелец передаёт собственный закрытый каталог и атомарное погашение допуска.
// Ни CLI агента, ни еженедельный планировщик не получают этих возможностей.
export function createWorktreeQuarantine({ projects, store, vault, consumeGrant }) {
  function subject(id) {
    const task = store.get(id);
    const attempt = task?.attempts?.at(-1);
    check(
      task?.id === id &&
        task.status === 'completed' &&
        !task.cleanupError &&
        !task.cancelRequested &&
        !task.recovery &&
        !task.automaticResumeFrom &&
        !attempt?.result?.resumeable &&
        !task.trackerOutcome?.match(/^(release|note)$/) &&
        Number.isSafeInteger(task.devId) &&
        task.devId > 0 &&
        Number.isSafeInteger(task.queueGeneration) &&
        task.queueGeneration > 0 &&
        attempt?.outcome === 'completed' &&
        !attempt.recovery &&
        !attempt.cleanup &&
        !attempt.pilot &&
        !attempt.ordinaryAdmission &&
        Object.hasOwn(projects, task.project),
    );
    const repo = projects[task.project].repo;
    check(
      canonical(repo) &&
        canonical(path.join(repo, '.git')) &&
        canonical(vault) &&
        (fs.statSync(vault).mode & 0o077) === 0 &&
        fs.statSync(vault).uid === process.getuid() &&
        !Object.values(projects).some((p) => vault === p.repo || vault.startsWith(p.repo + path.sep)),
    );
    const ref = 'refs/heads/' + attempt.branch;
    const known = recordedProjectWorktrees([task], task.project, repo);
    check(known.some((entry) => entry.branch === ref && path.join(repo, entry.child) === attempt.worktree));
    const rows = store.list();
    const sameClone = (row) => projects[row.project]?.repo === repo;
    check(
      !rows.some(
        (row) => sameClone(row) && row.devId === task.devId && ['running', 'pending', 'blocked'].includes(row.status),
      ),
    );
    const matches = rows.flatMap((row) =>
      row.attempts.filter((a) => a.worktree === attempt.worktree || (a.branch === attempt.branch && sameClone(row))),
    );
    check(
      matches.length === 1 &&
        !rows.some((row) =>
          [row.recovery, ...row.attempts.map((a) => a.recovery)].some(
            (recovery) =>
              recovery &&
              (recovery.worktree === attempt.worktree || (sameClone(row) && recovery.branch === attempt.branch)),
          ),
        ),
    );
    const record = store.attemptResult(id, attempt.number);
    const result = record?.result;
    const receipt = store.attemptRelease(id, attempt.number);
    const intent = JSON.parse(
      store.db.prepare('SELECT intent FROM attempt_release_intent WHERE task_id=? AND number=?').get(id, attempt.number)
        ?.intent ?? 'null',
    );
    check(
      record?.outcome === 'completed' &&
        result?.ok === true &&
        result.branch === attempt.branch &&
        Array.isArray(result.commits) &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.commits[0]) &&
        intent?.project === task.project &&
        intent.commit === receipt?.commit &&
        intent.ref === receipt?.ref &&
        intent.siteDeployRequested === (receipt?.delivery === 'deployed') &&
        result.provenance?.queueId === id &&
        result.provenance.queueGeneration === task.queueGeneration &&
        result.provenance.attemptNumber === attempt.number &&
        !result.completionKind &&
        !result.resumeable &&
        !result.warning &&
        !attempt.warning &&
        !attempt.completionKind &&
        receipt?.ready === true &&
        receipt.checks === 'passed' &&
        ['pushed', 'deployed'].includes(receipt.delivery) &&
        receipt.ref === 'refs/heads/main' &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.commit),
    );
    const key = {
      id,
      project: task.project,
      generation: task.queueGeneration,
      vaultIdentity: fingerprint(vault),
      number: attempt.number,
      ref,
      repo,
      source: attempt.worktree,
      release: receipt.commit,
      head: result.commits[0],
      origin: intent.originFingerprint,
      state: digest(JSON.stringify([record, receipt, intent])),
    };
    return key;
  }

  async function inspect(id, deadline, parked) {
    const key = subject(id);
    const { repo, ref, head } = key;
    const source = parked ?? key.source;
    const read = (...args) => git(repo, deadline, ...args);
    check(canonical(source) && fs.statSync(source).dev === fs.statSync(vault).dev);
    const origin = (await read('remote', 'get-url', '--all', 'origin')).trim();
    check(
      origin &&
        !origin.includes('\n') &&
        (await read('remote', 'get-url', '--push', '--all', 'origin')).trim() === origin &&
        digest(repo + '\0' + origin) === key.origin,
    );
    const main = (await read('rev-parse', '--verify', 'refs/heads/main^{commit}')).trim();
    const entries = (await read('worktree', 'list', '--porcelain', '-z'))
      .split('\0\0')
      .map((block) => block.split('\0'));
    check(entries[0][0] === 'worktree ' + repo && entries[0].includes('branch refs/heads/main'));
    const matches = entries
      .slice(1)
      .filter((fields) => fields[0] === 'worktree ' + source || fields.includes('branch ' + ref));
    check(
      matches.length === 1 &&
        matches[0][0] === 'worktree ' + source &&
        matches[0].includes('branch ' + ref) &&
        matches[0].includes('HEAD ' + head) &&
        !matches[0].some((f) => /^(locked|bare|prunable)\b/.test(f)),
    );
    const meta = (await git(source, deadline, 'rev-parse', '--absolute-git-dir')).trimEnd();
    check(
      canonical(meta) &&
        path.dirname(meta) === path.join(repo, '.git', 'worktrees') &&
        [
          'index.lock',
          'HEAD.lock',
          'MERGE_HEAD',
          'CHERRY_PICK_HEAD',
          'REVERT_HEAD',
          'rebase-merge',
          'rebase-apply',
          'sequencer',
          'BISECT_LOG',
        ].every((name) => absent(path.join(meta, name))),
    );
    await read('merge-base', '--is-ancestor', head, key.release);
    await read('merge-base', '--is-ancestor', key.release, main);
    check((await inspectCheckout(repo, source, ref, head, main, deadline)) === 'cleanMerged');
    check(isDeepStrictEqual(key, subject(id)));
    return { ...key, main, inode: fingerprint(source) };
  }

  async function archive(plan, dir, deadline) {
    const file = path.join(dir, 'source.bundle');
    await git(plan.repo, deadline, 'bundle', 'create', file, plan.ref);
    durable(file);
    const sha256 = await checksum(file);
    // Распаковываем в независимую пустую базу. Объекты исходного клона не могут скрыть неполный bundle.
    const bare = path.join(dir, 'verified.git');
    await git(
      dir,
      deadline,
      'init',
      '--bare',
      '--quiet',
      '--template=',
      '--initial-branch=main',
      plan.head.length === 64 ? '--object-format=sha256' : '--object-format=sha1',
      bare,
    );
    const refs = await git(bare, deadline, 'bundle', 'unbundle', file);
    check(refs.trim() === plan.head + ' ' + plan.ref);
    await git(bare, deadline, 'update-ref', 'HEAD', plan.head);
    await git(bare, deadline, 'fsck', '--strict', '--full', '--no-dangling');
    check((await checksum(file)) === sha256);
    durable(path.join(dir, 'manifest.json'), JSON.stringify({ version: 1, plan, sha256 }));
    durable(dir);
    durable(vault);
  }

  // Номер известен до любых записей, включая сбой после перемещения.
  const plan = async (id) => ({ ...(await inspect(id, Date.now() + 30000)), archiveId: randomUUID() });
  function context(expected) {
    const target = structuredClone(expected);
    const { archiveId, id, repo, source } = target;
    const key = subject(id);
    check(
      typeof archiveId === 'string' &&
        /^[a-f0-9-]{36}$/.test(archiveId) &&
        isDeepStrictEqual({ ...key, archiveId, main: target.main, inode: target.inode }, target),
    );
    const dir = path.join(vault, archiveId);
    return { key, target, dir, repo, source, tree: path.join(dir, 'tree') };
  }

  async function verifyArchive(dir, target) {
    check(canonical(dir));
    const file = path.join(dir, 'manifest.json');
    check(fs.lstatSync(file).isFile());
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    check(manifest.version === 1 && isDeepStrictEqual(manifest.plan, target));
    check((await checksum(path.join(dir, 'source.bundle'))) === manifest.sha256);
    return manifest.sha256;
  }

  async function status(expected) {
    const { target, dir, source, tree } = context(expected);
    if (absent(dir)) return { archiveId: target.archiveId, state: 'no-archive' };
    const sha256 = await verifyArchive(dir, target);
    const moved = absent(source) && !absent(tree);
    check(moved || (!absent(source) && absent(tree)));
    const actual = await inspect(target.id, Date.now() + 30000, moved ? tree : undefined);
    check(actual.inode === target.inode);
    return { archiveId: target.archiveId, state: moved ? 'quarantined' : 'original', sha256 };
  }

  async function apply({ id, expected, grantId, action, archiveId }, signal) {
    signal?.throwIfAborted();
    check(
      ['quarantine', 'restore'].includes(action) &&
        typeof consumeGrant === 'function' &&
        typeof grantId === 'string' &&
        /^[a-f0-9]{32}$/.test(grantId),
    );
    const { key, target, dir, tree, repo, source } = context(expected);
    const restore = action === 'restore';
    const guardDelivery = () => {
      if (!restore) {
        const row = store.get(id);
        check(!row.noticeHold && !row.trackerOutcomeHold);
      }
    };
    guardDelivery();
    check(id === key.id && (restore ? archiveId === target.archiveId : archiveId === undefined));
    const approval = { action, grantId, plan: structuredClone(target), ...(restore ? { archiveId } : {}) };
    check((await consumeGrant(approval)) === true);
    signal?.throwIfAborted();
    check(isDeepStrictEqual(key, subject(id)));
    return withMainCloneLock(
      repo,
      async (assertHeld) => {
        const deadline = Date.now() + 60000;
        const recheck = async () => {
          const actual = await inspect(id, deadline, restore ? tree : undefined);
          check(
            isDeepStrictEqual(
              { ...actual, archiveId: target.archiveId },
              restore ? { ...target, main: actual.main } : target,
            ),
          );
        };
        assertHeld();
        if (restore) {
          check(canonical(dir) && canonical(tree) && absent(source) && canonical(path.dirname(source)));
        } else {
          await recheck();
          assertHeld();
          signal?.throwIfAborted();
          fs.mkdirSync(dir, { mode: 0o700 });
          await archive(target, dir, deadline);
        }
        const sha256 = await verifyArchive(dir, target);
        signal?.throwIfAborted();
        const from = restore ? tree : source;
        const to = restore ? source : tree;
        const marker = path.join(dir, action + '-' + digest(grantId));
        durable(marker + '.intent', JSON.stringify({ action, sha256 }));
        durable(dir);
        check((await verifyArchive(dir, target)) === sha256);
        await recheck();
        signal?.throwIfAborted();
        check(
          isDeepStrictEqual(subject(id), key) &&
            canonical(from) &&
            canonical(path.dirname(to)) &&
            fingerprint(from) === target.inode &&
            absent(to),
        );
        assertHeld();
        guardDelivery();
        await git(repo, deadline, 'worktree', 'move', from, to);
        assertHeld();
        check(
          absent(from) &&
            canonical(to) &&
            fingerprint(to) === target.inode &&
            (await git(to, deadline, 'symbolic-ref', 'HEAD')).trim() === target.ref &&
            (await git(to, deadline, 'rev-parse', 'HEAD')).trim() === target.head,
        );
        durable(path.dirname(from));
        durable(path.dirname(to));
        durable(
          marker + '.done',
          JSON.stringify({ action, sha256, observedAt: Date.now(), operationId: digest(grantId) }),
        );
        durable(dir);
        return { action, archiveId: target.archiveId, sha256 };
      },
      { timeoutMs: 0, exactMain: true },
    );
  }
  async function archiveReceipt(expected, action, operationId) {
    check(
      ['quarantine', 'restore'].includes(action) &&
        typeof operationId === 'string' &&
        /^[a-f0-9]{64}$/.test(operationId),
    );
    const { dir, target } = context(expected);
    const current = await status(target);
    check(current.state === (action === 'restore' ? 'original' : 'quarantined'));
    const marker = path.join(dir, action + '-' + operationId + '.done');
    const st = fs.lstatSync(marker);
    check(st.isFile() && st.uid === process.getuid() && st.nlink === 1 && !(st.mode & 0o077) && st.size < 1024);
    const done = JSON.parse(fs.readFileSync(marker, 'utf8'));
    check(
      done.operationId === operationId &&
        done.action === action &&
        done.sha256 === current.sha256 &&
        Number.isSafeInteger(done.observedAt),
    );
    return {
      source: 'archive-owner',
      status: action === 'restore' ? 'restored' : 'quarantined',
      observedAt: done.observedAt,
      operationId,
      sha256: done.sha256,
      archiveId: target.archiveId,
      queueId: target.id,
      queueGeneration: target.generation,
      attemptNumber: target.number,
      project: target.project,
    };
  }
  async function publishArchive(expected, action, operationId) {
    const receipt = await archiveReceipt(expected, action, operationId);
    publishWorkspaceReceipt('archive', receipt);
    return receipt;
  }
  return { plan, apply, status, archiveReceipt, publishArchive };
}
