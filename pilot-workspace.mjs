import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { git } from './process.mjs';

const exec = promisify(execFile);
const maxBytes = 128 * 1024;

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
  const contents = [];
  let total = 0;
  for (const name of files) {
    const { stdout: listing } = await git(repository, 'ls-tree', '-z', 'HEAD', '--', name);
    const entry = listing.match(/^100644 blob ([0-9a-f]{40,64})\t([^\0]+)\0$/);
    if (!entry || entry[2] !== name)
      throw new Error(`FreeLLMAPI pilot: regular tracked documentation required: ${name}`);
    const { stdout: size } = await git(repository, 'cat-file', '-s', entry[1]);
    if (Number(size.trim()) > maxBytes) throw new Error(`FreeLLMAPI pilot: documentation exceeds 128 KiB: ${name}`);
    const { stdout: body } = await exec('git', ['-C', repository, 'cat-file', 'blob', entry[1]], {
      encoding: 'buffer',
      maxBuffer: maxBytes + 1,
      timeout: 10000,
    });
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
      throw new Error(`FreeLLMAPI pilot: document must be UTF-8: ${name}`);
    }
    total += body.length;
    if (total > 64 * 1024) throw new Error('FreeLLMAPI pilot: total approved documentation exceeds 64 KiB');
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
  return workspace;
}
