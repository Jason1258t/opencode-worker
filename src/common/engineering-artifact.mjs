import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  engineeringArtifactHash,
  ENGINEERING_FILE_BYTES,
  ENGINEERING_TOTAL_BYTES,
  ENGINEERING_DOCUMENT_BYTES,
} from './engineering-scope.mjs';

export async function verifyOrdinaryEdits({ workspace, commit, inputs, engineering = false }) {
  const dirs = new Set(['']);
  for (const file of inputs.keys()) {
    let dir = path.posix.dirname(file);
    while (dir !== '.') {
      dirs.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  const touched = [];
  let found = 0;
  let total = 0;
  async function visit(dir) {
    for await (const entry of await fs.opendir(path.join(workspace, dir))) {
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (dirs.has(file) && entry.isDirectory()) {
        await visit(file);
        continue;
      }
      if (!entry.isFile() || !inputs.has(file))
        throw new Error('ordinaryFree: результат содержал неподтверждённый или специальный путь');
      const fd = await fs.open(
        path.join(workspace, file),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await fd.stat();
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.size > (engineering ? ENGINEERING_FILE_BYTES : 96 * 1024) ||
          total + stat.size > (engineering ? ENGINEERING_TOTAL_BYTES : 128 * 1024)
        )
          throw new Error('ordinaryFree: результат превысил лимит или не является обычным файлом');
        const buf = Buffer.alloc(stat.size + 1);
        let size = 0;
        while (size < buf.length) {
          const { bytesRead } = await fd.read(buf, size, buf.length - size, size);
          if (!bytesRead) break;
          size += bytesRead;
        }
        if (size !== stat.size) throw new Error('ordinaryFree: результат изменился во время проверки');
        const bytes = buf.subarray(0, size);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes('\0')) throw new Error('ordinaryFree: неожиданный бинарный результат');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        if (sha256 !== inputs.get(file)) touched.push({ file, before: inputs.get(file), after: sha256, content: text });
        total += size;
        found++;
      } finally {
        await fd.close();
      }
    }
  }
  if (!(await fs.lstat(workspace)).isDirectory()) throw new Error('ordinaryFree: рабочая папка недоступна');
  await visit('');
  if (found !== inputs.size || !touched.length)
    throw new Error('ordinaryFree: нет полного проверенного результата с изменениями');
  return { sourceCommit: commit, changes: touched.sort((a, b) => a.file.localeCompare(b.file)) };
}

// Read the actual fixed-runner output only after independent lifecycle proof.
// A model-written report is not trusted: reconstruct from the allowlisted files.
export async function readEngineeringCandidate(work, documents, descriptor) {
  const st = await fs.lstat(work);
  if (!st.isDirectory() || st.uid !== documents.runnerUid || (st.mode & 0o7777) !== 0o700)
    throw Error('Неверная рабочая область');
  const artifact = await verifyOrdinaryEdits({
    workspace: path.join(work, 'review'),
    engineering: true,
    commit: documents.sourceCommit,
    inputs: new Map(documents.files.map((f) => [f.path, f.sha256])),
  });
  engineeringArtifactHash(descriptor, artifact);
  const fd = await fs.open(
    path.join(work, 'ordinary-review.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const st = await fd.stat();
    if (
      !st.isFile() ||
      st.uid !== documents.runnerUid ||
      st.nlink !== 1 ||
      (st.mode & 0o7777) !== 0o600 ||
      st.size > ENGINEERING_DOCUMENT_BYTES
    )
      throw Error('Неверная квитанция кандидата');
    const data = await fd.readFile();
    if (
      data.length !== st.size ||
      !isDeepStrictEqual(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)), artifact)
    )
      throw Error('Кандидат не соответствует файлам');
    return artifact;
  } finally {
    await fd.close();
  }
}
