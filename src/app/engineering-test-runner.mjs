import { run } from '../../process.mjs';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { engineeringArtifactHash, engineeringSourcePath } from '../common/index.mjs';
const hash = (v) => createHash('sha256').update(v).digest('hex');
const deny = () => {
  throw Error('Engineering semantic check held');
};
async function exec(command, args, { maxBuffer = 1024 * 1024, ...options }) {
  const result = await run(command, args, { ...options, allowFailure: true });
  if (result.code !== 0 || result.timedOut || Buffer.byteLength(result.stdout) > maxBuffer) deny();
  return result;
}
async function regular(root, file) {
  if (!engineeringSourcePath(file)) deny();
  const target = join(root, file),
    st = await fs.lstat(target);
  if (!st.isFile() || st.nlink !== 1 || (await fs.realpath(target)) !== target) deny();
  return target;
}
// Runs in a separate unprivileged transient service. Never pass model, tracker,
// Git, operator or semantic signing credentials to this process.
export async function materializeEngineeringCandidate({ workspace, sourceArchive, artifact, descriptor }) {
  const root = await fs.realpath(workspace);
  if (root !== resolve(workspace) || (await fs.readdir(root)).length) deny();
  engineeringArtifactHash(descriptor, artifact);
  const env = { PATH: '/usr/bin:/bin', HOME: root, LANG: 'C', LC_ALL: 'C', NODE_NO_WARNINGS: '1' };
  await exec('/usr/bin/tar', ['-xf', sourceArchive, '-C', root, '--no-same-owner', '--no-same-permissions'], {
    env,
    cwd: root,
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });
  for (const file of descriptor.files) await regular(root, file);
  for (const c of artifact.changes) {
    const target = await regular(root, c.file);
    if (hash(await fs.readFile(target)) !== c.before) deny();
    await fs.writeFile(target, c.content, { flag: 'w', mode: 0o600 });
    if (hash(await fs.readFile(target)) !== c.after) deny();
  }
  return true;
}
export async function checkEngineeringCandidate({ workspace, artifact, descriptor, checks, testHashes }) {
  const root = await fs.realpath(workspace);
  engineeringArtifactHash(descriptor, artifact);
  for (const c of artifact.changes) if (hash(await fs.readFile(await regular(root, c.file))) !== c.after) deny();
  const env = { PATH: '/usr/bin:/bin', HOME: root, LANG: 'C', LC_ALL: 'C', NODE_NO_WARNINGS: '1' };
  const results = [];
  for (const c of checks) {
    if (
      !Array.isArray(c.tests) ||
      !c.tests.length ||
      c.tests.some((f) => descriptor.files.includes(f)) ||
      !Number.isSafeInteger(c.minTests) ||
      c.minTests < 1 ||
      !Array.isArray(c.expectedNames) ||
      c.expectedNames.length !== c.minTests
    )
      deny();
    for (const f of c.tests) {
      const target = await regular(root, f);
      if (hash(await fs.readFile(target)) !== testHashes[f]) deny();
    }
    const { stdout } = await exec(
      process.execPath,
      ['--test', '--test-reporter=tap', '--test-concurrency=1', ...c.tests],
      { env, cwd: root, timeout: 60000, maxBuffer: 1024 * 1024 },
    );
    const summary =
      /(?:^|\n)1\.\.(\d+)\n# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms [\d.]+\n?$/.exec(
        stdout,
      );
    const names = [...stdout.matchAll(/^ok \d+ - (.+)$/gm)].map(([, name]) => name).sort();
    const tests = Number(summary?.[2]);
    if (
      !summary ||
      Number(summary[1]) !== tests ||
      Number(summary[3]) !== 0 ||
      Number(summary[4]) !== tests ||
      tests !== c.minTests ||
      JSON.stringify(names) !== JSON.stringify(c.expectedNames)
    )
      deny();
    for (const f of c.tests) if (hash(await fs.readFile(await regular(root, f))) !== testHashes[f]) deny();
    results.push({ id: c.id, result: 'passed', tests, outputSha256: hash(stdout) });
  }
  return results;
}
// Convenience for isolated fixtures; production uses separate mount phases.
export async function runEngineeringChecks(input) {
  await materializeEngineeringCandidate(input);
  return checkEngineeringCandidate(input);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [phase, job] = process.argv.slice(2);
    if (
      process.platform !== 'linux' ||
      process.getuid() === 0 ||
      process.argv.length !== 4 ||
      !['materialize', 'check'].includes(phase) ||
      job !== '/run/ocw-engineering-job'
    )
      deny();
    const input = join(job, 'input.json'),
      archive = join(job, 'source.tar'),
      workspace = join(job, 'work');
    for (const file of [input, archive]) {
      const st = await fs.lstat(file);
      if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== 0o444) deny();
    }
    const data = JSON.parse(await fs.readFile(input, 'utf8'));
    if (phase === 'materialize') {
      await materializeEngineeringCandidate({ ...data, workspace, sourceArchive: archive });
      console.log(JSON.stringify({ state: 'materialized' }));
    } else {
      const results = await checkEngineeringCandidate({ ...data, workspace });
      console.log(JSON.stringify({ results }));
    }
  } catch {
    console.error('Engineering semantic check failed');
    process.exitCode = 78;
  }
}
