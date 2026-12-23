import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
const root = new URL('../', import.meta.url).pathname;
test('staged installed runtime resolves protected domain imports; symlink destination rejected', async (t) => {
  const dir = await mkdtemp('/tmp/ocw-dist-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of await readdir(root)) {
    if (name.endsWith('.mjs') && !name.startsWith('test')) await cp(join(root, name), join(dir, name));
  }
  execFileSync('bash', [join(root, 'copy-runtime-domains.sh'), root, dir]);
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "await import('./ordinary-fixed-unit.mjs');await import('./supervised-review.mjs');await import('./src/app/engineering-delivery.mjs');await import('./src/app/engineering-test-runner.mjs');",
    ],
    { cwd: dir },
  );
  const bad = join(dir, 'bad');
  await mkdir(bad);
  await symlink(join(dir, 'src'), join(bad, 'src'));
  assert.throws(() => execFileSync('bash', [join(root, 'copy-runtime-domains.sh'), root, bad]));
});
