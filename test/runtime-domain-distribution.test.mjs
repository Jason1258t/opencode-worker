import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { copyRuntimeDomains } from './native-runtime-copy.mjs';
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
      "await import('./ordinary-fixed-unit.mjs');await import('./supervised-review.mjs');await import('./src/app/engineering-delivery.mjs');await import('./src/app/engineering-test-runner.mjs');await import('./supervised-model-gate.mjs');await import('./src/app/gateway-registry.mjs');await import('./src/app/engineering-provisioner.mjs');await import('./tools/engineering-lifecycle.mjs');",
    ],
    { cwd: dir },
  );
  for (const name of [
    'queue-route-audit.mjs',
    'queue-route-seed.mjs',
    'queue-origin-ledger.mjs',
    'origin-publish.mjs',
    'queue-successor-evidence.mjs',
    'queue-registered-successor.mjs',
    'queue-pre-registration-retire.mjs',
    'origin-policy-io.mjs',
    'queue-origin-policy.mjs',
    'engineering-pool-transition.mjs',
    'nvidia-route-probe.mjs',
    'engineering-lifecycle.mjs',
  ])
    assert.deepEqual(await readFile(join(dir, 'tools', name)), await readFile(join(root, 'tools', name)));
  const tool = spawnSync(process.execPath, [join(dir, 'tools', 'queue-route-seed.mjs')], { encoding: 'utf8' });
  assert.equal(tool.status, 2, tool.stderr);
  assert.match(tool.stderr, /migration-held/);
  const policy = spawnSync(process.execPath, [join(dir, 'tools', 'queue-origin-policy.mjs')], { encoding: 'utf8' });
  assert.equal(policy.status, 1, policy.stderr);
  assert.match(policy.stderr, /origin-policy-held/);
  const bad = join(dir, 'bad');
  await mkdir(bad);
  await symlink(join(dir, 'src'), join(bad, 'src'));
  assert.throws(() => execFileSync('bash', [join(root, 'copy-runtime-domains.sh'), root, bad]));
});

for (const fixture of [
  'supervised-witness-native.mjs',
  'supervised-broker-native.mjs',
  'supervised-dispatch-permit-native.mjs',
  'supervised-release-composition-native.mjs',
]) {
  test(`${fixture}: exact native staged entrypoints resolve their domain imports`, async (t) => {
    const dir = await mkdtemp('/tmp/ocw-native-dist-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    const script = await readFile(join(root, 'test', fixture), 'utf8');
    const subset =
      /for \(const (?:file|name) of \[([\s\S]*?)\]\)\s*fs\.copyFileSync\([^;]+;\s*copyRuntimeDomains\(source\);/.exec(
        script,
      );
    assert.ok(subset, 'fixture must stage actual runtime domains alongside its exact subset');
    const files = [...subset[1].matchAll(/'([a-z-]+\.mjs)'/g)].map(([, name]) => name);
    assert.ok(files.includes('supervised-process-witness.mjs'));
    for (const name of files) await cp(join(root, name), join(dir, name));
    copyRuntimeDomains(dir);
    const modules = files.filter((name) => name !== 'supervised-witness-cli.mjs');
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', modules.map((name) => `await import('./${name}');`).join('')],
      { cwd: dir },
    );
    if (files.includes('supervised-witness-cli.mjs')) {
      const result = spawnSync(process.execPath, [join(dir, 'supervised-witness-cli.mjs')], { encoding: 'utf8' });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /Использование:/);
    }
  });
}
