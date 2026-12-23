import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { engineeringSourcePath } from '../common/index.mjs';

// Adapter for a private, trusted Git object database, not the runner checkout.
// runGit is provided by the trusted application: fixed Git executable, argv (no
// shell), sanitized env/config, time/output bounds, no unsupported callbacks.
const sha = (b) => createHash('sha256').update(b).digest('hex');
const commit = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const deny = () => {
  throw Error('Engineering Git route held');
};
const check = (v) => {
  if (!v) deny();
};
const plain = (b) => Buffer.from(b).toString('utf8');
const sorted = (a, b) => (a.file < b.file ? -1 : 1);
function privatePath(path) {
  check(typeof path === 'string' && isAbsolute(path) && normalize(path) === path && realpathSync(path) === path);
  const st = lstatSync(path);
  check(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o077) === 0);
}
// An absent exact destination is checked twice through the independently
// pinned reader. This cannot be used with the writer adapter or establish
// physical no-start by itself; that proof belongs to Root.
export async function assertEngineeringBranchAbsent(readOnly, descriptor) {
  check(
    typeof readOnly?.inspectRepository === 'function' && !('createOnly' in readOnly) && !('stageCommit' in readOnly),
  );
  for (let i = 0; i < 2; i++) {
    const current = await readOnly.inspectRepository(descriptor);
    check(
      current.repository === descriptor.repository &&
        current.originRepository === descriptor.repository &&
        current.destinationRef === descriptor.destinationRef &&
        commit(current.baseCommit) &&
        current.destinationTip === null,
    );
  }
  return true;
}
export function createTrustedEngineeringGit({ route, runGit, readOnly = false }) {
  // route is loaded from root-owned canonical project registry, not request.
  const { repository, remote, checkout, scratch } = route;
  check(
    typeof repository === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repository) &&
      typeof remote === 'string' &&
      remote.length > 0 &&
      !/\s/.test(remote) &&
      !remote.startsWith('-') &&
      typeof runGit === 'function',
  );
  privatePath(checkout);
  if (!readOnly) privatePath(scratch);
  const git = (args, options = {}) =>
    runGit(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd: checkout, ...options });
  const txt = async (args, options) => plain(await git(args, options)).trim();
  async function origin() {
    check((await txt(['remote', 'get-url', '--all', 'origin'])) === remote);
    if (!readOnly) check((await txt(['remote', 'get-url', '--push', '--all', 'origin'])) === remote);
  }
  function descriptor(d) {
    check(
      d.repository === repository &&
        commit(d.sourceCommit) &&
        /^refs\/heads\/ocw\/[a-z][a-z0-9-]{0,40}\/[1-9]\d*-[1-9]\d*-[1-9]\d*-[a-f0-9-]{12}$/.test(d.destinationRef) &&
        Array.isArray(d.files) &&
        d.files.every(engineeringSourcePath),
    );
  }
  async function inspectRepository(d) {
    descriptor(d);
    await origin();
    const lines = (await txt(['ls-remote', '--refs', 'origin', 'refs/heads/main', d.destinationRef]))
      .split('\n')
      .filter(Boolean);
    const refs = new Map();
    for (const line of lines) {
      const [id, ref, ...rest] = line.split('\t');
      check(rest.length === 0 && commit(id) && ['refs/heads/main', d.destinationRef].includes(ref) && !refs.has(ref));
      refs.set(ref, id);
    }
    return {
      repository,
      originRepository: repository,
      baseCommit: refs.get('refs/heads/main') ?? null,
      destinationRef: d.destinationRef,
      destinationTip: refs.get(d.destinationRef) ?? null,
    };
  }
  async function treeEntry(id, file) {
    check(commit(id) && engineeringSourcePath(file));
    const result = plain(await git(['ls-tree', '-z', id, '--', file]));
    const [meta, name, ...rest] = result.split('\t');
    const [mode, type, blob] = meta.split(' ');
    check(rest.length === 0 && name === file + '\0' && type === 'blob' && commit(blob));
    const content = Buffer.from(await git(['cat-file', 'blob', blob]));
    return { mode, digest: sha(content) };
  }
  async function inspectCommit(d, id) {
    descriptor(d);
    check(commit(id));
    await origin();
    if (readOnly) {
      // Fetch into private object storage only, never a remote ref. Require exact
      // branch object from independently authenticated fetch.
      await git(['fetch', '--no-tags', '--no-recurse-submodules', 'origin', d.destinationRef]);
      check((await txt(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])) === id);
    }
    const [actual, ...parents] = (await txt(['rev-list', '--parents', '-n', '1', id])).split(' ');
    check(actual === id && parents.length === 1 && parents[0] === d.sourceCommit);
    const raw = plain(
      await git(['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', '-z', d.sourceCommit, id]),
    );
    check(raw.endsWith('\0'));
    const fields = raw.slice(0, -1).split('\0');
    check(fields.length % 2 === 0 && fields.length <= d.files.length * 2);
    const changes = [];
    for (let i = 0; i < fields.length; i += 2) {
      const [status, file] = [fields[i], fields[i + 1]];
      check(status === 'M' && d.files.includes(file) && !changes.some((x) => x.file === file));
      const before = await treeEntry(d.sourceCommit, file),
        after = await treeEntry(id, file);
      changes.push({
        file,
        before: before.digest,
        after: after.digest,
        beforeMode: before.mode,
        afterMode: after.mode,
      });
    }
    return { commit: id, parents, changes: changes.sort(sorted) };
  }
  const reader = { inspectRepository, inspectCommit };
  if (readOnly) return Object.freeze(reader);
  return Object.freeze({
    ...reader,
    async stageCommit(d, artifact) {
      descriptor(d);
      await origin();
      const stage = mkdtempSync(join(scratch, 'index-'));
      const indexPath = join(stage, 'index');
      try {
        await git(['read-tree', d.sourceCommit], { indexPath });
        for (const c of artifact.changes) {
          check(d.files.includes(c.file));
          const old = await treeEntry(d.sourceCommit, c.file);
          check(old.mode === '100644' && old.digest === c.before && sha(c.content) === c.after);
          const blob = await txt(['hash-object', '-w', '--stdin', '--no-filters'], { stdin: Buffer.from(c.content) });
          check(commit(blob));
          await git(['update-index', '--cacheinfo', '100644', blob, c.file], { indexPath });
        }
        const tree = await txt(['write-tree'], { indexPath });
        check(commit(tree));
        const result = await txt(
          [
            '-c',
            'user.name=OCW trusted delivery',
            '-c',
            'user.email=ocw-delivery@localhost',
            'commit-tree',
            tree,
            '-p',
            d.sourceCommit,
          ],
          { stdin: Buffer.from('OCW engineering change\n') },
        );
        check(commit(result));
        return result;
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    },
    async createOnly(v) {
      check(
        v.repository === repository &&
          commit(v.resultCommit) &&
          v.expectedOld === null &&
          /^refs\/heads\/ocw\/[a-z][a-z0-9-]{0,40}\/[1-9]\d*-[1-9]\d*-[1-9]\d*-[a-f0-9-]{12}$/.test(v.destinationRef),
      );
      await origin();
      const result = plain(
        await git([
          'push',
          '--porcelain',
          '--no-verify',
          '--force-with-lease=' + v.destinationRef + ':',
          'origin',
          v.resultCommit + ':' + v.destinationRef,
        ]),
      );
      // A Git no-op or already-existing branch is not positive creation acknowledgement.
      const positive = result
        .split('\n')
        .filter(
          (line) =>
            line.startsWith('*\t') &&
            line.split('\t')[1] === v.resultCommit + ':' + v.destinationRef &&
            line.split('\t')[2] === '[new branch]',
        );
      check(positive.length === 1);
      return { state: 'created', repository, destinationRef: v.destinationRef, resultCommit: v.resultCommit };
    },
  });
}
