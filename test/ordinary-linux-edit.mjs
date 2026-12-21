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
const value = job.scenario === 'failed' ? 0 : job.scenario === 'partial' ? 3 : 2;
await writeFile(join(job.workspace, 'value.js'), 'export const value = ' + value + ';', { mode: 0o644 });
process.disconnect();
process.exitCode = value === 0 ? 7 : 0;
