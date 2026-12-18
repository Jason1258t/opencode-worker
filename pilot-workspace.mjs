import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const exec = promisify(execFile);
const maxBytes = 128 * 1024;
const artifactBytes = 16 * 1024;
const artifactLines = 200;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const pilotArtifactName = (value) =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}\.md$/.test(value);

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
  return createReviewedWorkspace({ repository, root, files, accepts: pilotDocPath });
}

export async function createReviewedWorkspace({
  repository,
  root,
  files,
  accepts,
  expectedCommit,
  maxFiles = 12,
  totalLimit = 64 * 1024,
  prefix = 'pilot-review-',
}) {
  if (
    !Array.isArray(files) ||
    !files.length ||
    files.length > maxFiles ||
    new Set(files).size !== files.length ||
    !files.every(accepts)
  )
    throw new Error('FreeLLMAPI pilot: exact documentation paths are required');
  const source = await registeredClone(repository);
  const { stdout: revision } = await gitObject(source, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const commit = revision.trim();
  if (expectedCommit !== undefined && expectedCommit !== commit)
    throw new Error('ordinaryFree: локальный коммит отличается от проверенного');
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
    if (total + bytes > totalLimit) throw new Error('FreeLLMAPI pilot: total approved documentation exceeds 64 KiB');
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
  const workspace = await fs.mkdtemp(path.join(root, prefix));
  for (const [name, body] of contents) {
    const file = path.join(workspace, name);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, body, { flag: 'wx', mode: 0o600 });
  }
  return { workspace, commit, inputs: new Map(contents.map(([name, body]) => [name, hash(body)])) };
}

/** Inspect the final sandbox output (no symlinks, special files, modified inputs or extra paths). */
export async function verifyPilotArtifact({ workspace, inputs }, name, { maxLines = artifactLines } = {}) {
  if (!pilotArtifactName(name) || inputs.has(name)) throw new Error('ожидался один новый Markdown-файл');
  const directories = new Set(['']);
  for (const file of inputs.keys()) {
    let dir = path.posix.dirname(file);
    while (dir !== '.') {
      directories.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  const found = new Set();
  let artifact = null;
  async function visit(dir) {
    for await (const entry of await fs.opendir(path.join(workspace, dir))) {
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (directories.has(file) && entry.isDirectory()) {
        await visit(file);
        continue;
      }
      if (!entry.isFile() || (!inputs.has(file) && file !== name))
        throw new Error('появился неподтверждённый файл, каталог или ссылка');
      const limit = file === name ? artifactBytes : maxBytes;
      const fd = await fs.open(
        path.join(workspace, file),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await fd.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit)
          throw new Error('файл не является обычным одиночным файлом или превышает размер');
        const buf = Buffer.alloc(limit + 1);
        let size = 0;
        while (size < buf.length) {
          const { bytesRead } = await fd.read(buf, size, buf.length - size, size);
          if (!bytesRead) break;
          size += bytesRead;
        }
        if (size > limit) throw new Error('файл превышает размер');
        const bytes = buf.subarray(0, size);
        const sha256 = hash(bytes);
        found.add(file);
        if (file !== name) {
          if (sha256 !== inputs.get(file)) throw new Error('изменён утверждённый входной документ');
          continue;
        }
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          throw new Error('итоговый Markdown не является UTF-8');
        }
        const lines = text
          .replace(/\r\n|\r/g, '\n')
          .replace(/\n$/, '')
          .split('\n').length;
        if (!text.trim() || text.includes('\0') || lines > maxLines)
          throw new Error(`итоговый Markdown пуст, не текст или превышает ${maxLines} строк`);
        artifact = { file: name, bytes: size, lines, sha256 };
      } finally {
        await fd.close();
      }
    }
  }
  const workspaceStat = await fs.lstat(workspace);
  if (!workspaceStat.isDirectory()) throw new Error('папка пилота недоступна');
  await visit('');
  if (!artifact) throw new Error('ожидаемый Markdown-файл не создан');
  if (found.size !== inputs.size + 1) throw new Error('утрачен утверждённый входной документ');
  return artifact;
}
