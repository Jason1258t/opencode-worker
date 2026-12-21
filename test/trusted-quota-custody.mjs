import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readProtectedQuota } from '../trusted-quota.mjs';

assert.equal(process.platform, 'linux');
assert.equal(process.getuid(), 0, 'Изолированная custody-проверка запускается root только в CI');
const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'quota-custody-'));
const file = path.join(dir, 'observation.json');
try {
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(file, '{"fixture":true}', { mode: 0o644 });
  assert.equal(readProtectedQuota(file).toString(), '{"fixture":true}');
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      'try{require("node:fs").writeFileSync(process.argv[1],"changed");process.exit(1)}catch(e){process.exit(e.code==="EACCES"?0:2)}',
      file,
    ],
    { uid: 65534, gid: 65534, env: {} },
  );
  assert.equal(child.status, 0, 'Непривилегированный UID не может изменить источник');
  fs.chmodSync(file, 0o666);
  assert.throws(() => readProtectedQuota(file));
  fs.chmodSync(file, 0o644);
  fs.chmodSync(dir, 0o777);
  assert.throws(() => readProtectedQuota(file));
  fs.chmodSync(dir, 0o755);
  const link = path.join(dir, 'symlink');
  fs.symlinkSync(file, link);
  assert.throws(() => readProtectedQuota(link));
  fs.unlinkSync(link);
  const hard = path.join(dir, 'hardlink');
  fs.linkSync(file, hard);
  assert.throws(() => readProtectedQuota(file));
  fs.unlinkSync(hard);
  fs.chownSync(file, 65534, 65534);
  assert.throws(() => readProtectedQuota(file));
  fs.chownSync(file, 0, 0);
  assert.equal(readProtectedQuota(file).toString(), '{"fixture":true}');
  console.log('PASS root-owned quota custody, denied runner write, writable modes, links and wrong owner');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
