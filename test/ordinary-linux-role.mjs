import { existsSync, readFileSync, readdirSync } from 'node:fs';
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

// Видимость проверяем до работы на известном процессе. Пропущенное наблюдение не считается выходом.
export function editorProcesses() {
  const found = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let status;
    try {
      status = readFileSync('/proc/' + name + '/status', 'utf8');
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes(error.code)) continue;
      throw error;
    }
    const ids = status.match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m);
    assert.ok(ids);
    if (ids.slice(1).includes('10483')) {
      assert.ok(ids.slice(1).every((uid) => uid === '10483'));
      assert.match(status, /^CapEff:\s+0+$/m);
      assert.match(status, /^NoNewPrivs:\s+1$/m);
      found.push(Number(name));
    }
  }
  return found;
}
