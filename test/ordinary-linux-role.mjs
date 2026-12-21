import { existsSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import assert from 'node:assert/strict';

// Только одноразовый контейнер теста. Идентификаторы относятся к его процессам.
export function prepareDisposableRole() {
  assert.equal(process.platform, 'linux');
  assert.ok(existsSync('/.dockerenv'));
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo']);
  process.setgroups([]);
}
export function dropFixtureRole(uid) {
  prepareDisposableRole();
  process.setgid(10482);
  process.setuid(uid);
  process.umask(0o027);
  assert.equal(process.getuid(), uid);
  assert.match(readFileSync('/proc/self/status', 'utf8'), /^CapEff:\s+0+$/m);
}
