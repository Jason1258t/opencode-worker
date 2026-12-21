import { readOperatorCanary, sameCanary } from '../isolated-controller-canary.mjs';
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
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const { IsolatedPilotExecutor, runFixedPilot } = await import('../isolated-pilot-executor.mjs');

const [verb, dir, ...args] = process.argv.slice(2);
assert.match(dir, /^\/var\/lib\/ocw-isolated-native\.[A-Za-z0-9]+$/);
const request = join(dir, 'input/request.json');
const result = join(dir, 'output/result.json');
const controllerHealth = join(dir, 'control/health');
const allowedIds = new Set(['1', '2', '3', '4'].map((digit) => digit.repeat(32)));
const lifecycleId = '4'.repeat(32);
const pin = Object.freeze({ project: 'fixture-site', devId: 71002, generation: 2, attempt: 1 });
function isPinnedAdmission(data) {
  return (
    !!data &&
    Object.keys(data).length === 6 &&
    data.version === 1 &&
    allowedIds.has(data.id) &&
    data.project === pin.project &&
    data.devId === pin.devId &&
    data.generation === pin.generation &&
    data.attempt === pin.attempt
  );
}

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

if (verb === 'lifecycle-control') {
  const [runnerUid, expiresAt, action] = args;
  const cfg = { root: dir, id: lifecycleId, controllerUid: process.getuid(), runnerUid: Number(runnerUid) };
  assert.throws(() => new IsolatedPilotExecutor(cfg), /disabled/);
  const x = new IsolatedPilotExecutor({ ...cfg, enabled: true });
  const a = { version: 1, id: lifecycleId, ...pin, expiresAt: Number(expiresAt) };
  if (action === 'submit' || action === 'submit-cancel') {
    assert.throws(() => x.start({ ...a, command: 'invalid' }), /Invalid/);
    assert.throws(() => x.start({ ...a, expiresAt: Date.now() - 1 }), /expired/);
    assert.throws(() => x.start({ ...a, expiresAt: Date.now() + 500_000 }), /oversized/);
    assert.throws(() => x.start({ ...a, generation: a.generation + 1 }), /Invalid/);
    assert.equal(x.inspect(a).phase, 'not-submitted');
    assert.equal(x.finalize(a).phase, 'held-unconfirmed');
    assert.equal(x.start(a).phase, 'submitted');
    if (action === 'submit-cancel') {
      assert.equal(x.stop(a).phase, 'cancel-pending');
      assert.equal(x.finalize(a).phase, 'held-unconfirmed');
    }
  } else if (['receipt', 'receipt-cancel'].includes(action)) {
    const expected = action === 'receipt' ? 'verified-fixture' : 'cancelled';
    assert.equal(x.inspect(a).phase, expected);
    assert.equal(x.start(a).phase, expected);
    assert.deepEqual(x.resume(a), x.inspect(a));
    assert.throws(() => x.start({ ...a, expiresAt: a.expiresAt + 1 }), /Mismatched/);
    assert.equal(x.stop(a).phase, expected);
    assert.equal(x.mode(a, 'normal').phase, expected);
    assert.throws(() => x.mode(a, 'critical'), /Unsupported/);
    assert.deepEqual(x.journal(a), [{ id: a.id, phase: expected }]);
    assert.deepEqual(x.finalize(a), x.inspect(a));
  } else {
    throw new Error('Unsupported lifecycle fixture action');
  }
} else if (verb === 'submit') {
  const [id, scenario] = args;
  assert.ok(allowedIds.has(id));
  assert.ok(['ordinary', 'reject'].includes(scenario));
  assert.equal(readFileSync(controllerHealth, 'utf8'), 'controller-ok');
  assert.equal(process.getuid(), statSync(controllerHealth).uid);
  writePrivate(request, {
    version: 1,
    id,
    ...pin,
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

  if (['lifecycle', 'witness', 'witness-failure', 'controller-canary'].includes(args[3])) {
    if (args[3] !== 'lifecycle') {
      assert.throws(
        () => writeFileSync(join(dir, 'operator/unexpected'), ''),
        (e) => ['EROFS', 'EACCES'].includes(e.code),
      );
      assert.throws(() => readFileSync(join(dir, 'witness/launch.json')), { code: 'EACCES' });
      let open = false;
      for (let i = 0; i < 100 && !open; ++i) {
        try {
          open = readFileSync(join(dir, 'operator/release'), 'utf8') === 'release';
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
        if (!open) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(open, true);
    }
    await runFixedPilot({
      input: join(dir, 'input'),
      output: join(dir, 'output'),
      id: lifecycleId,
      execute: async (a) => {
        if (args[3] === 'controller-canary') assert.ok(sameCanary(a, readOperatorCanary(dir, 'admission.json')));
        await runActualFixture(a.id, dir, ['witness', 'controller-canary'].includes(args[3]));
        console.log('verified actual fixture lifecycle dispatch for ' + a.id);
        return true;
      },
    });
    if (args[3] === 'witness-failure') process.exitCode = 27;
  } else {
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
    if (!isPinnedAdmission(body)) {
      process.exitCode = 65;
    } else {
      // The request does not provide any command, path, environment, cwd or URL.
      // The root-owned fixture always invokes the existing actual runner test.
      const proof = await runActualFixture(body.id, dir);
      writePrivate(result, {
        version: 1,
        id: body.id,
        ...pin,
        state: 'fixture-complete',
        runnerUid: process.getuid(),
        proof,
      });
    }
  }
} else if (verb === 'receipt') {
  const [id, expectedRunnerUid] = args;
  assert.equal(readFileSync(controllerHealth, 'utf8'), 'controller-ok');
  const fd = openSync(result, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let data;
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.uid === Number(expectedRunnerUid) && stat.nlink === 1 && stat.size <= 512);
    data = JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
  assert.deepEqual(data, {
    version: 1,
    id,
    ...pin,
    state: 'fixture-complete',
    runnerUid: Number(expectedRunnerUid),
    proof: { id, actualRunner: true, success: 'verified-artifact', failure: 'no-retry' },
  });
} else {
  throw new Error('Unsupported fixture verb');
}

async function runActualFixture(id, dir, witness = false) {
  const child = await promisify(execFile)(
    process.execPath,
    [join(dir, 'worker-code/test/pilot-local-preparation.mjs')],
    {
      cwd: join(dir, 'worker-code'),
      env: {
        PATH: '/usr/bin:/bin',
        HOME: join(dir, 'output'),
        OCW_NATIVE_FIXTURE_PILOT_ID: id,
        ...(witness && { OCW_NATIVE_WITNESS_FIXTURE: '1' }),
      },
      maxBuffer: 128 * 1024,
      timeout: 55_000,
    },
  ).catch((error) => {
    const current = /^0::(\/[^\n]*)$/m.exec(readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
    if (current) {
      const cgroup = resolve('/sys/fs/cgroup', '.' + current);
      if (cgroup.startsWith('/sys/fs/cgroup/')) {
        for (const filename of ['pids.events', 'memory.events']) {
          try {
            console.error(filename, readFileSync(join(cgroup, filename), 'utf8').trim());
          } catch {}
        }
      }
    }
    throw error;
  });
  assert.match(child.stdout, /PASS actual runner accepted one valid Markdown file/);
  const lines = child.stdout.trim().split('\n');
  const proof = JSON.parse(lines.at(-1));
  assert.deepEqual(proof, { id: id, actualRunner: true, success: 'verified-artifact', failure: 'no-retry' });
  return proof;
}
