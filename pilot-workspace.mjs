import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const exec = promisify(execFile);
const maxBytes = 128 * 1024;
const gitReadEnv = {
  PATH: '/opt/ocw-tools/bin:/usr/local/bin:/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: '',
  GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
};
function gitObject(repository, args, encoding = 'utf8') {
  return exec(
    'git',
    [
      '--no-replace-objects',
      '--literal-pathspecs',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'protocol.allow=never',
      '-C',
      repository,
      ...args,
    ],
    { encoding, env: gitReadEnv, maxBuffer: maxBytes + 1, timeout: 10000 },
  );
}

export function pilotDocPath(value) {
  return (
    typeof value === 'string' &&
    value.length <= 240 &&
    /^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(?:md|mdx)$/.test(value)
  );
}

/** OpenCode may expand its working directory to the nearest enclosing Git root. */
async function noEnclosingGit(root) {
  let directory = await fs.realpath(root);
  for (;;) {
    try {
      await fs.lstat(path.join(directory, '.git'));
      throw new Error('FreeLLMAPI pilot: review directory must not be inside an enclosing Git workspace');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

async function registeredClone(repository) {
  const source = await fs.realpath(repository);
  const localGit = path.join(source, '.git');
  const objects = path.join(localGit, 'objects');
  for (const directory of [localGit, objects]) {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || (await fs.realpath(directory)) !== directory)
      throw new Error('FreeLLMAPI pilot: registered source must have its own local Git object directory');
  }
  for (const name of ['alternates', 'http-alternates']) {
    try {
      await fs.lstat(path.join(objects, 'info', name));
      throw new Error('FreeLLMAPI pilot: Git object alternates are not allowed');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const { stdout: top } = await gitObject(source, ['rev-parse', '--show-toplevel']);
  const { stdout: gitDir } = await gitObject(source, ['rev-parse', '--absolute-git-dir']);
  const { stdout: common } = await gitObject(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (
    (await fs.realpath(top.trim())) !== source ||
    (await fs.realpath(gitDir.trim())) !== localGit ||
    (await fs.realpath(common.trim())) !== localGit
  )
    throw new Error('FreeLLMAPI pilot: configured source is not an independent registered clone');
  return source;
}

/** A fresh snapshot of explicitly reviewed, regular tracked documentation. No Git metadata, symlinks or hooks. */
export async function makePilotWorkspace({ repository, root, files }) {
  if (
    !Array.isArray(files) ||
    !files.length ||
    files.length > 12 ||
    new Set(files).size !== files.length ||
    !files.every(pilotDocPath)
  )
    throw new Error('FreeLLMAPI pilot: exact documentation paths are required');
  const source = await registeredClone(repository);
  const { stdout: revision } = await gitObject(source, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const commit = revision.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
    throw new Error('FreeLLMAPI pilot: cannot pin local committed HEAD');
  const contents = [];
  let total = 0;
  for (const name of files) {
    const { stdout: listing } = await gitObject(source, ['ls-tree', '-z', commit, '--', name]);
    const entry = listing.match(/^100644 blob ([0-9a-f]{40,64})\t([^\0]+)\0$/);
    if (!entry || entry[2] !== name)
      throw new Error(`FreeLLMAPI pilot: regular tracked documentation required: ${name}`);
    const { stdout: size } = await gitObject(source, ['cat-file', '-s', entry[1]]);
    const bytes = Number(size.trim());
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxBytes)
      throw new Error(`FreeLLMAPI pilot: invalid documentation size or exceeds 128 KiB: ${name}`);
    if (total + bytes > 64 * 1024) throw new Error('FreeLLMAPI pilot: total approved documentation exceeds 64 KiB');
    const { stdout: body } = await gitObject(source, ['cat-file', 'blob', entry[1]], 'buffer');
    if (body.length !== bytes) throw new Error(`FreeLLMAPI pilot: Git object size mismatch: ${name}`);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
      throw new Error(`FreeLLMAPI pilot: document must be UTF-8: ${name}`);
    }
    total += body.length;
    if (body.includes(0)) throw new Error(`FreeLLMAPI pilot: non-text document: ${name}`);
    contents.push([name, body]);
  }
  await noEnclosingGit(root);
  const workspace = await fs.mkdtemp(path.join(root, 'pilot-review-'));
  for (const [name, body] of contents) {
    const file = path.join(workspace, name);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, body, { flag: 'wx', mode: 0o600 });
  }
  return { workspace, commit };
}
