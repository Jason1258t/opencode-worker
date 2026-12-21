// Fixed synthetic command: only launched in the disposable native systemd test.
import assert from 'node:assert/strict';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const [verb, dir, ...args] = process.argv.slice(2);
assert.match(dir, /^\/var\/lib\/ocw-daily-native\.[A-Za-z0-9]+$/);
const request = join(dir, 'input/request.json');
const result = join(dir, 'output/result.json');
const controllerHealth = join(dir, 'control/health');
const idPattern = /^[a-f0-9]{32}$/;

function writePrivate(file, payload) {
  const temp = file + '.' + randomUUID();
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(payload));
    fchmodSync(fd, 0o640);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}

if (verb === 'submit') {
  const [id, scenario] = args;
  assert.match(id, idPattern);
  assert.ok(['ordinary', 'reject'].includes(scenario));
  assert.equal(readFileSync(controllerHealth, 'utf8'), 'controller-ok');
  assert.equal(process.getuid(), statSync(controllerHealth).uid);
  writePrivate(request, {
    version: 1,
    id,
    // Invalid extra field must lead to the bounded expected failure.
    ...(scenario === 'reject' && { command: 'not-an-allowed-field' }),
  });
} else if (verb === 'runner') {
  const [controllerUid, expectedRunnerUid, hostNetNs] = args;
  assert.equal(process.getuid(), Number(expectedRunnerUid));
  assert.notEqual(process.getuid(), Number(controllerUid));
  assert.throws(() => readFileSync(controllerHealth), { code: 'EACCES' });
  assert.throws(
    () => writeFileSync(join(dir, 'input', 'unexpected'), ''),
    (err) => ['EROFS', 'EACCES'].includes(err.code),
  );
  assert.match(readFileSync('/proc/self/status', 'utf8'), /^NoNewPrivs:\s+1$/m);
  assert.notEqual(statSync('/proc/self/ns/net').ino, Number(hostNetNs));

  const fd = openSync(request, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let body;
  try {
    const stat = fstatSync(fd);
    // PrivateUsers can make host UIDs other than self appear as overflow
    // inside the runner. Validate host ownership outside that namespace and
    // rely inside it on the static protected inbox, regular mode and size.
    assert.ok(stat.isFile() && (stat.mode & 0o027) === 0 && stat.nlink === 1 && stat.size <= 256);
    body = JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
  if (
    !body ||
    Object.keys(body).length !== 2 ||
    body.version !== 1 ||
    typeof body.id !== 'string' ||
    !idPattern.test(body.id)
  ) {
    process.exitCode = 65;
  } else {
    writePrivate(result, { version: 1, id: body.id, state: 'fixture-complete', runnerUid: process.getuid() });
  }
} else if (verb === 'receipt') {
  const [id, expectedRunnerUid] = args;
  assert.equal(readFileSync(controllerHealth, 'utf8'), 'controller-ok');
  const fd = openSync(result, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let data;
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.uid === Number(expectedRunnerUid) && stat.nlink === 1 && stat.size <= 256);
    data = JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
  assert.deepEqual(data, { version: 1, id, state: 'fixture-complete', runnerUid: Number(expectedRunnerUid) });
} else {
  throw new Error('Unsupported fixture verb');
}
