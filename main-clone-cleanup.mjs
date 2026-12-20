import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const LIMIT = 1024 * 1024;
const MAX_FILES = 32;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fail = (reason) => {
  throw new Error('Безопасная очистка основной копии: ' + reason);
};
const git = (repo, args, encoding = 'utf8') =>
  execFileSync(
    'git',
    ['--no-replace-objects', '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-C', repo, ...args],
    {
      encoding,
      timeout: 5000,
      maxBuffer: LIMIT + 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin',
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: '',
        GIT_NO_LAZY_FETCH: '1',
        GIT_OPTIONAL_LOCKS: '0',
      },
    },
  );

const inside = (parent, child) => child.startsWith(parent + path.sep);
const canonical = (file) => typeof file === 'string' && path.isAbsolute(file) && fs.realpathSync(file) === file;
const safePath = (file) =>
  typeof file === 'string' &&
  file.length <= 240 &&
  file
    .split('/')
    .every(
      (part) => /^[A-Za-z0-9_.-]+$/.test(part) && !['.', '..', '.git', '.gitmodules'].includes(part.toLowerCase()),
    ) &&
  !/^\.claude\/worktrees(?:\/|$)/i.test(file);
const signature = (s) => [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':');
const absent = (file) => {
  try {
    fs.lstatSync(file);
    return false;
  } catch (e) {
    if (e.code === 'ENOENT') return true;
    throw e;
  }
};

function context(repo, manifest) {
  if (
    !manifest ||
    manifest.version !== 1 ||
    !['baseHead', 'sourceCommit', 'sourceTree'].every((key) => SHA.test(manifest[key] ?? '')) ||
    manifest.repo !== repo ||
    !canonical(repo) ||
    !canonical(manifest.worktree) ||
    !inside(path.join(repo, '.claude/worktrees'), manifest.worktree) ||
    !/^ocw-[a-z0-9-]+$/.test(path.basename(manifest.worktree))
  )
    fail('нет точного подтверждённого происхождения');
  const g = path.join(repo, '.git');
  if (
    !canonical(g) ||
    !fs.lstatSync(g).isDirectory() ||
    git(repo, ['rev-parse', '--show-toplevel']).trim() !== repo ||
    git(repo, ['symbolic-ref', 'HEAD']).trim() !== 'refs/heads/main' ||
    git(repo, ['rev-parse', 'HEAD']).trim() !== manifest.baseHead ||
    git(manifest.worktree, ['rev-parse', '--show-toplevel']).trim() !== manifest.worktree ||
    git(manifest.worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim() !== g ||
    git(manifest.worktree, ['rev-parse', 'HEAD']).trim() !== manifest.sourceCommit ||
    git(repo, ['rev-parse', manifest.sourceCommit + '^{tree}']).trim() !== manifest.sourceTree ||
    ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(
      (name) => !absent(path.join(g, name)),
    )
  )
    fail('HEAD, дерево, index или связанные копии не совпадают');
  git(repo, ['merge-base', '--is-ancestor', manifest.baseHead, manifest.sourceCommit]);
  return g;
}

function treeBlob(repo, tree, file) {
  const item = git(repo, ['ls-tree', '-z', tree, '--', file]);
  if (!item) return null;
  const m = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/.exec(item);
  if (!m || m[3] !== file) fail('не обычный файл в дереве Git');
  const bytes = git(repo, ['cat-file', 'blob', m[2]], 'buffer');
  if (bytes.length > LIMIT) fail('подтверждённый файл слишком большой');
  return { bytes, permissions: m[1] === '100755' ? 0o755 : 0o644, mode: m[1], blob: m[2] };
}

function snapshotFile(repo, file) {
  const parts = file.split('/');
  const dirs = [];
  let current = repo;
  for (const component of parts.slice(0, -1)) {
    current = path.join(current, component);
    const st = fs.lstatSync(current, { bigint: true });
    if (!st.isDirectory() || fs.realpathSync(current) !== current || !absent(path.join(current, '.git')))
      fail('небезопасный путь к файлу');
    dirs.push([current, st.dev, st.ino].join(':'));
  }
  const full = path.join(repo, file);
  const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.nlink !== 1n ||
      st.size > BigInt(LIMIT) ||
      st.uid !== BigInt(process.getuid()) ||
      fs.realpathSync(full) !== full ||
      signature(st) !== signature(fs.lstatSync(full, { bigint: true }))
    )
      fail('файл не является обычным собственным остатком');
    const bytes = fs.readFileSync(fd);
    if (signature(st) !== signature(fs.fstatSync(fd, { bigint: true }))) fail('файл изменился во время проверки');
    return { full, bytes, identity: [signature(st), ...dirs].join('|'), permissions: Number(st.mode & 0o7777n) };
  } finally {
    fs.closeSync(fd);
  }
}

// Только оператор для уже известного файла: отпечаток не является доказательством происхождения сам по себе.
export function observeOwnedMainFile(repo, file) {
  if (!canonical(repo) || !safePath(file)) fail('небезопасный путь к файлу');
  const current = snapshotFile(repo, file);
  return {
    path: file,
    sha256: sha256(current.bytes),
    fingerprint: sha256(current.identity),
    permissions: current.permissions,
  };
}

function inspect(repo, manifest) {
  const status = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  if (!status) return { repo, moves: [] };
  const gitDir = context(repo, manifest);
  if (!Array.isArray(manifest.files) || manifest.files.length > MAX_FILES) fail('некорректный манифест путей');
  const known = new Map();
  for (const row of manifest.files) {
    if (
      !row ||
      !safePath(row.path) ||
      !/^[a-f0-9]{64}$/.test(row.sha256 ?? '') ||
      !/^[a-f0-9]{64}$/.test(row.fingerprint ?? '') ||
      (Object.hasOwn(row, 'permissions') &&
        (!Number.isInteger(row.permissions) || row.permissions < 0 || row.permissions > 0o777)) ||
      known.has(row.path)
    )
      fail('некорректный манифест путей');
    known.set(row.path, row);
  }
  const entries = status.slice(0, -1).split('\0');
  if (entries.length > MAX_FILES) fail('слишком много изменений; ничего не трогаю');
  const moves = entries.map((entry) => {
    const ref = entry.slice(0, 3),
      file = entry.slice(3);
    if (!known.has(file) || (ref !== '?? ' && ref !== ' M ') || !safePath(file))
      fail('есть незнакомое или индексированное изменение; ничего не трогаю');
    const source = treeBlob(repo, manifest.sourceCommit, file);
    const base = treeBlob(repo, manifest.baseHead, file);
    if (!source || (ref === '?? ' ? base !== null : base === null)) fail('тип остатка не подтверждён деревом');
    const index = git(repo, ['ls-files', '--stage', '-z', '--', file]);
    if (index !== (base ? `${base.mode} ${base.blob} 0\t${file}\0` : '')) fail('индекс изменился');
    const disk = snapshotFile(repo, file);
    const proof = known.get(file);
    const permissions = Object.hasOwn(proof, 'permissions') ? proof.permissions : source.permissions;
    // Git cannot encode the checkout's restrictive umask. Only group/other bits may be removed.
    const restricted = permissions !== source.permissions;
    if (
      disk.permissions !== permissions ||
      (permissions & 0o700) !== (source.permissions & 0o700) ||
      (permissions & ~source.permissions) !== 0 ||
      sha256(source.bytes) !== proof.sha256 ||
      sha256(disk.identity) !== proof.fingerprint ||
      !source.bytes.equals(disk.bytes)
    )
      fail('отпечаток файла изменился');
    // Keep any explicitly proven group/other restrictions when restoring the base blob.
    const restorePermissions = base && (restricted ? base.permissions & (0o700 | permissions) : base.permissions);
    return { file, identity: disk.identity, base, disk, restorePermissions };
  });
  return { repo, gitDir, moves };
}

const key = (moves) => JSON.stringify(moves.map(({ file, identity }) => [file, identity]));

// Чистый план не пишет ни в клон, ни в каталог попытки; вызывается под существующим замком раннера.
export function planMainCloneCleanup(repo, manifest) {
  const { moves } = inspect(repo, manifest);
  return { files: moves.length, fingerprint: key(moves) };
}

function writePrivateDurable(file, bytes) {
  const descriptor = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function syncDirectory(directory) {
  const descriptor = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

export function applyMainCloneCleanup(repo, manifest, plan, runDir) {
  const verified = inspect(repo, manifest);
  if (key(verified.moves) !== plan.fingerprint) fail('состояние изменилось после плана');
  if (!verified.moves.length) return 0;
  const lockOwner = path.join(verified.gitDir, 'ocw-main.lock', 'owner');
  const ownLock = () => {
    if (!canonical(lockOwner) || fs.readFileSync(lockOwner, 'utf8').trim() !== 'pid ' + process.pid)
      fail('не удерживается замок основной копии');
  };
  ownLock();
  if (!canonical(runDir) || runDir === repo || inside(repo, runDir) || !fs.lstatSync(runDir).isDirectory())
    fail('небезопасное место резервной копии');
  const backup = fs.mkdtempSync(path.join(runDir, 'owned-main-'));
  // Retain every original before the first result can alter the clone. The seal is an
  // archive receipt, never automatic restore authority (especially on partial failure).
  const files = [];
  for (const [i, move] of verified.moves.entries()) {
    ownLock();
    const backupName = i + '.before';
    writePrivateDurable(path.join(backup, backupName), move.disk.bytes);
    writePrivateDurable(path.join(backup, i + '.path'), move.file);
    files.push({
      path: move.file,
      backupName,
      bytes: move.disk.bytes.length,
      sha256: sha256(move.disk.bytes),
      mode: move.disk.permissions,
    });
  }
  writePrivateDurable(
    path.join(backup, 'quarantine-manifest.json'),
    JSON.stringify({
      schema: 1,
      state: 'prepared',
      baseHead: manifest.baseHead,
      sourceCommit: manifest.sourceCommit,
      sourceTree: manifest.sourceTree,
      files,
    }),
  );
  syncDirectory(backup);
  syncDirectory(runDir);

  for (const move of verified.moves) {
    ownLock();
    context(repo, manifest);
    const unchanged = () => {
      const current = snapshotFile(repo, move.file);
      if (current.identity !== move.identity || !current.bytes.equals(move.disk.bytes))
        fail('файл изменился перед записью');
      const index = git(repo, ['ls-files', '--stage', '-z', '--', move.file]);
      if (index !== (move.base ? `${move.base.mode} ${move.base.blob} 0\t${move.file}\0` : ''))
        fail('индекс изменился перед записью');
    };
    if (!move.base) {
      unchanged();
      fs.unlinkSync(move.disk.full);
      continue;
    }
    const tmp = fs.mkdtempSync(path.join(path.dirname(move.disk.full), '.ocw-restore-'));
    const next = path.join(tmp, 'file');
    try {
      fs.writeFileSync(next, move.base.bytes, { flag: 'wx', mode: move.restorePermissions });
      fs.chmodSync(next, move.restorePermissions);
      unchanged();
      fs.renameSync(next, move.disk.full);
    } finally {
      if (!absent(next)) fs.unlinkSync(next);
      fs.rmdirSync(tmp);
    }
  }
  writePrivateDurable(
    path.join(backup, 'quarantine-completed.json'),
    JSON.stringify({ schema: 1, state: 'applied', files: files.length }),
  );
  syncDirectory(backup);
  return verified.moves.length;
}
