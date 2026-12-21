// Fixed root operator test harness, only invoked by the disposable native CI script.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
const [root, runnerUid, bootBoundRecord] = process.argv.slice(2);
assert.equal(process.getuid(), 0);
assert.match(root, /^\/var\/lib\/ocw-isolated-native\.[A-Za-z0-9]+$/);
const bind = JSON.parse(bootBoundRecord);
assert.match(bind.invocation, /^[a-f0-9]{32}$/);
assert.equal(bind.admission.id, '4'.repeat(32));
const expected = Buffer.from('# Fixture review\n');
const fd = fs.openSync(
  join(root, 'output/candidate.md'),
  fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
);
try {
  const stat = fs.fstatSync(fd);
  assert.ok(stat.isFile() && stat.uid === Number(runnerUid) && stat.nlink === 1 && stat.size === expected.length);
  const bytes = Buffer.alloc(expected.length + 1);
  assert.equal(fs.readSync(fd, bytes), expected.length);
  assert.deepEqual(bytes.subarray(0, expected.length), expected);
} finally {
  fs.closeSync(fd);
}
fs.writeFileSync(
  join(root, 'operator/effect.json'),
  JSON.stringify({
    admission: bind.admission,
    invocation: bind.invocation,
    verdict: 'verified-synthetic-effect',
  }),
  { flag: 'wx', mode: 0o644 },
);
