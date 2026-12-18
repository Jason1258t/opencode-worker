import { readFileSync, readlinkSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { captureReviewedFixture, reviewFixture } from '../screenshot-reviewed-fixture.mjs';

const allowed = new Set(['freellmapi-mobile', 'worker-dashboard']);
const buildSha256 = '64cec8532b1ba6e492682a0868ded1591c8513773943707bed723726f60d317f';
try {
  const fixtureId = process.argv[2];
  const hostNs = process.env.OCW_PROBE_HOST_NET_NAMESPACE ?? '';
  if (process.argv.length !== 3 || !allowed.has(fixtureId) || !/^net:\[\d+\]$/.test(hostNs))
    throw new Error('Bad capture target');
  if (
    process.platform !== 'linux' ||
    process.getuid() === 0 ||
    hostNs === readlinkSync('/proc/self/ns/net') ||
    !Object.values(networkInterfaces())
      .flat()
      .every((address) => address.internal)
  ) {
    throw new Error('Bad capture isolation');
  }
  const fixture = await reviewFixture(fileURLToPath(new URL('../fixture', import.meta.url)), buildSha256);
  const [result] = await captureReviewedFixture(
    fixture,
    { binary: '/opt/google/chrome/chrome', version: '159.0.8154.112', source: 'vendor-package' },
    { env: { HOME: '/tmp', TMPDIR: '/tmp', PATH: '/usr/bin:/bin' }, requireLinuxSandbox: true },
    fixtureId,
    true,
  );
  const relative = readFileSync('/proc/self/cgroup', 'utf8').match(
    /^0::(\/system.slice\/[^\n]*ocw-screenshot[^\n]*\.service)$/m,
  )?.[1];
  if (!relative) throw new Error('Bad capture cgroup');
  const g = '/sys/fs/cgroup' + relative;
  if (
    readFileSync(g + '/pids.max', 'utf8').trim() !== '256' ||
    !/^max 0$/m.test(readFileSync(g + '/pids.events', 'utf8')) ||
    !/^oom 0$/m.test(readFileSync(g + '/memory.events', 'utf8')) ||
    result.chromiumSandbox !== 'PID namespaces + Seccomp-BPF'
  ) {
    throw new Error('Unconfirmed sandbox or resource limit');
  }
  process.stdout.write(result.png);
} catch {
  // Do not leak fixture internals, host paths or Chrome stderr to the worker or systemd.
  process.exitCode = 1;
}
