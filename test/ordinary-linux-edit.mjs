import { executeOrdinaryBrief } from '../ordinary-execute.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';

assert.equal(process.getuid(), 10483);
const [job] = await once(process, 'message');
for (const file of [job.queue, job.pack, job.privateMarker]) {
  await assert.rejects(readFile(file), { code: 'EACCES' });
}
await mkdir(job.workspace, { mode: 0o755 });
if (job.scenario === 'opencode') {
  const before = job.input;
  assert.equal(createHash('sha256').update(before).digest('hex'), job.digest);
  await writeFile(join(job.workspace, 'value.js'), before, { mode: 0o644 });
  const dir = '/tmp/editor-private';
  await mkdir(dir, { mode: 0o700 });
  let session = false;
  const result = await executeOrdinaryBrief({
    config: {
      opencode: '/opt/fixture/opencode',
      freellmapiUrl: job.url,
      model: 'freellmapi/auto:ocworker-free',
      childIdleTimeoutMs: 10000,
    },
    profile: job.profile,
    snapshot: {
      workspace: job.workspace,
      commit: job.profile.sourceCommit,
      inputs: new Map([['value.js', createHash('sha256').update(before).digest('hex')]]),
    },
    attemptDir: dir,
    key: job.key,
    brief: job.brief,
    onEvent: () => {},
    onUsage: () => {},
    onStart: async (id) => {
      session = Boolean(id);
    },
    redact: () => '<скрыто>',
  });
  assert.ok(session);
  const artifact = JSON.parse(await readFile(join(dir, 'ordinary-review.json'), 'utf8'));
  process.send({ result, artifact });
  process.disconnect();
} else {
  const value = job.scenario === 'failed' ? 0 : job.scenario === 'partial' ? 3 : 2;
  await writeFile(join(job.workspace, 'value.js'), 'export const value = ' + value + ';', { mode: 0o644 });
  process.disconnect();
  if (job.scenario === 'residual') {
    const extra = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], { stdio: 'ignore', env: {} });
    await once(extra, 'spawn');
    extra.unref();
  }
  process.exitCode = value === 0 ? 7 : 0;
}
