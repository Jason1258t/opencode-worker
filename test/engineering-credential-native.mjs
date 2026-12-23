import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';

// Disposable real PID1 systemd native credential fixture. No worker state,
// actual deploy credential, GitHub network or model request.
assert.equal(process.platform, 'linux');
assert.equal(process.getuid(), 0);
const requireGroupMode = process.argv.includes('--expect-native-0440');
const id = randomBytes(16).toString('hex'),
  root = '/run/ocw-engineering-credential-test-' + id;
const unit = 'ocw-engineering-ready-writer-' + id + '.service';
const input = 'synthetic-only-native-credential';
fs.mkdirSync(root, { mode: 0o755 });
try {
  const module = join(root, 'engineering-credential.mjs'),
    source = join(root, 'source');
  fs.copyFileSync(
    fileURLToPath(new URL('../src/app/engineering-credential.mjs', import.meta.url)),
    module,
    fs.constants.COPYFILE_EXCL,
  );
  fs.chmodSync(module, 0o444);
  fs.writeFileSync(source, input, { mode: 0o400, flag: 'wx' });
  const code = `import fs from 'node:fs';import{readEngineeringCredential}from ${JSON.stringify('file://' + module)};const f=process.env.CREDENTIALS_DIRECTORY+'/fixture-credential';const s=fs.statSync(f);const b=process.env.CREDENTIALS_DIRECTORY;const meta=p=>{const t=fs.lstatSync(p);return {uid:t.uid,gid:t.gid,mode:(t.mode&0o7777).toString(8),nlink:t.nlink}};try{if(readEngineeringCredential('fixture-credential')!==${JSON.stringify(input)})throw Error('mismatch');if(readEngineeringCredential('fixture-credential',true)!==f)throw Error('path');}catch(error){console.error(JSON.stringify({nativeCredentialRejected:true,uid:process.getuid(),gid:process.getgid(),groups:process.getgroups(),file:meta(f),directory:meta(b),parent:meta('/run/credentials'),fsType:fs.statfsSync(b).type,cgroup:fs.readFileSync('/proc/self/cgroup','utf8').trim(),mount:fs.readFileSync('/proc/self/mountinfo','utf8').split('\\n').filter(l=>l.split(' ')[4]===b)}));throw error}console.log(JSON.stringify({ok:true,mode:(s.mode&0o7777).toString(8),uid:s.uid,gid:s.gid,actualUnit:process.env.CREDENTIALS_DIRECTORY.endsWith(${JSON.stringify('/' + unit)})}));`;
  const r = JSON.parse(
    execFileSync(
      '/usr/bin/systemd-run',
      [
        '--wait',
        '--collect',
        '--pipe',
        '--quiet',
        '--unit=' + unit,
        '-p',
        'User=65534',
        '-p',
        'Group=65534',
        '-p',
        'ProtectSystem=strict',
        '-p',
        'ProtectHome=yes',
        '-p',
        'PrivateTmp=yes',
        '-p',
        'NoNewPrivileges=yes',
        '-p',
        'PrivateNetwork=yes',
        '-p',
        'LoadCredential=fixture-credential:' + source,
        process.execPath,
        '--input-type=module',
        '-e',
        code,
      ],
      { encoding: 'utf8', timeout: 20000 },
    ).trim(),
  );
  assert.equal(r.ok, true);
  assert.equal(r.actualUnit, true);
  assert.ok(['400', '440', '600'].includes(r.mode));
  if (requireGroupMode) {
    assert.equal(r.mode, '440');
    assert.equal(r.uid, 0);
    assert.equal(r.gid, 0);
  }
  console.log(
    JSON.stringify({ nativeCredential: true, mode: r.mode, owner: r.uid, group: r.gid, cleanup: 'owned-fixture-only' }),
  );
} finally {
  try {
    execFileSync('/usr/bin/systemctl', ['stop', unit], { stdio: 'ignore', timeout: 5000 });
  } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
