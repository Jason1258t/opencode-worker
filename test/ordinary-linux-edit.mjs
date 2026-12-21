import { randomInt } from 'node:crypto';
import { runNative } from './ordinary-linux-runner.mjs';
import { spawn } from 'node:child_process';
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
  const { result, artifact } = await runNative(job);
  await writeFile('/tmp/ordinary-native.json', JSON.stringify({ result, artifact }), { flag: 'wx', mode: 0o644 });
  process.disconnect();
} else {
  const value = job.scenario.startsWith('variable')
    ? 2 * randomInt(500, 5000)
    : job.scenario.startsWith('failed')
      ? 0
      : job.scenario.startsWith('partial')
        ? 3
        : 2;
  await writeFile(join(job.workspace, 'value.js'), 'export const value = ' + value + ';', { mode: 0o644 });
  process.disconnect();
  if (job.scenario === 'residual') {
    const extra = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], { stdio: 'ignore', env: {} });
    await once(extra, 'spawn');
    extra.unref();
  }
  process.exitCode = value === 0 ? 7 : 0;
}
