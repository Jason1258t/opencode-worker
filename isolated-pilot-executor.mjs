// Fixed synthetic enrollment. Not a scheduler backend or a production command surface.
import * as fs from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const scope = Object.freeze({ project: 'fixture-site', devId: 71002, generation: 2, attempt: 1 });
const maxAdmissionMs = 120_000;
const maxFrame = 1024;
const identityKeys = ['version', 'id', ...Object.keys(scope), 'expiresAt'];
const allowed = /^[1-4]{32}$/;

function exact(obj, expected) {
  return (
    obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    Object.keys(obj).sort().join(',') === [...expected].sort().join(',')
  );
}
function matchesId(a, b) {
  return identityKeys.every((key) => a[key] === b[key]);
}
function admission(a, id) {
  if (
    !exact(a, identityKeys) ||
    !allowed.test(id) ||
    id !== id[0].repeat(32) ||
    a.id !== id ||
    a.version !== 1 ||
    !Number.isSafeInteger(a.expiresAt) ||
    !Object.entries(scope).every(([key, value]) => a[key] === value)
  )
    throw new Error('Invalid fixed pilot admission');
  return a;
}
function read(file, uid) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (
      !st.isFile() ||
      (uid !== null && st.uid !== uid) ||
      st.nlink !== 1 ||
      (st.mode & 0o027) !== 0 ||
      st.size > maxFrame
    )
      throw new Error('Invalid pilot frame metadata');
    const buf = Buffer.alloc(maxFrame + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > maxFrame || n !== st.size) throw new Error('Unstable pilot frame');
    return JSON.parse(buf.subarray(0, n));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
function writeOnce(dir, name, data) {
  const temp = join(dir, '.stage-' + randomUUID());
  let failure;
  let ownTemp = false;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    ownTemp = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(data));
      fs.fchmodSync(fd, 0o640);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // rename could replace a durable claim. link publishes once.
    fs.linkSync(temp, join(dir, name));
  } catch (error) {
    failure = error;
  }
  if (ownTemp) fs.unlinkSync(temp);
  if (failure) {
    if (failure.code === 'EEXIST' && ownTemp) return false;
    throw failure;
  }
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}
function verifyFrame(frame, a, phases) {
  if (
    !exact(frame, ['admission', 'phase']) ||
    !matchesId(admission(frame.admission, a.id), a) ||
    !phases.includes(frame.phase)
  )
    throw new Error('Mismatched pilot evidence');
  return frame;
}

export class IsolatedPilotExecutor {
  constructor({ enabled = false, root, id, controllerUid, runnerUid } = {}) {
    if (enabled !== true) throw new Error('Isolated pilot is disabled');
    if (
      !/^\/var\/lib\/ocw-isolated-native\.[A-Za-z0-9]+$/.test(root) ||
      !allowed.test(id) ||
      id !== id[0].repeat(32) ||
      ![controllerUid, runnerUid].every((uid) => Number.isSafeInteger(uid) && uid > 0) ||
      controllerUid === runnerUid ||
      process.getuid() !== controllerUid
    )
      throw new Error('Invalid isolated pilot enrollment');
    const parent = fs.lstatSync(root);
    const input = fs.lstatSync(join(root, 'input'));
    const output = fs.lstatSync(join(root, 'output'));
    if (
      !parent.isDirectory() ||
      parent.uid !== 0 ||
      parent.mode & 0o022 ||
      !input.isDirectory() ||
      input.uid !== controllerUid ||
      input.mode & 0o027 ||
      !output.isDirectory() ||
      output.uid !== runnerUid ||
      output.mode & 0o027
    )
      throw new Error('Invalid isolated pilot directories');
    this.id = id;
    this.controllerUid = controllerUid;
    this.runnerUid = runnerUid;
    this.input = join(root, 'input');
    this.output = join(root, 'output');
    Object.freeze(this);
  }

  inspect(data) {
    const a = admission(data, this.id);
    const current = read(join(this.input, 'lifecycle.json'), this.controllerUid);
    const result = read(join(this.output, this.id + '.result'), this.runnerUid);
    const claim = read(join(this.output, this.id + '.claim'), this.runnerUid);
    const cancel = read(join(this.input, 'lifecycle.cancel'), this.controllerUid);
    if (!current) {
      if (claim || result || cancel) throw new Error('Missing admission for existing pilot evidence');
      return { phase: 'not-submitted' };
    }
    if (!matchesId(admission(current, this.id), a)) throw new Error('Mismatched pilot admission');
    if (claim) verifyFrame(claim, a, ['claimed']);
    if (result) {
      if (!claim) throw new Error('Pilot result without durable claim');
      return verifyFrame(result, a, ['verified-fixture', 'fixture-failed', 'cancelled', 'expired']);
    }
    if (cancel) verifyFrame(cancel, a, ['cancel-requested']);
    return { phase: cancel ? 'cancel-pending' : claim ? 'claimed-unconfirmed' : 'submitted' };
  }

  start(data) {
    const a = admission(data, this.id);
    const known = this.inspect(a);
    if (known.phase !== 'not-submitted') return known; // Replay is a read, not a launch.
    const now = Date.now();
    if (a.expiresAt <= now || a.expiresAt > now + maxAdmissionMs)
      throw new Error('Pilot admission expired or oversized');
    writeOnce(this.input, 'lifecycle.json', a);
    return this.inspect(a);
  }

  stop(data) {
    const current = this.inspect(data);
    if (!['submitted', 'claimed-unconfirmed', 'cancel-pending'].includes(current.phase)) return current;
    writeOnce(this.input, 'lifecycle.cancel', { admission: data, phase: 'cancel-requested' });
    // Cancellation is cooperative and bounded by fixed service timeout. No OS control from this UID.
    return this.inspect(data);
  }

  journal(data) {
    // Diagnostic content is typed and bounded; no model stdout/system journal exposure.
    return [{ id: this.id, phase: this.inspect(data).phase }];
  }

  finalize(data) {
    const result = this.inspect(data);
    if (!result.admission) return { phase: 'held-unconfirmed' };
    writeOnce(this.input, 'lifecycle.finalized', result);
    verifyFrame(read(join(this.input, 'lifecycle.finalized'), this.controllerUid), data, [result.phase]);
    // Keep source, claim and result tombstones; no other slot or workspace is touched.
    return result;
  }

  resume(data) {
    // No rerun or fallback; exact readback is the entire recovery contract.
    return this.inspect(data);
  }

  mode(data, value) {
    const current = this.inspect(data);
    if (value !== 'normal') throw new Error('Unsupported isolated pilot resource mode');
    return current;
  }
}

// Fixed-service side only. execute is a checked-in fixture closure, never request-selected.
export async function runFixedPilot({ input, output, id, execute }) {
  // PrivateUsers hides other UID numbers. This reader is inside the fixed sandbox
  // with only the controller-owned inbox accessible read-only, not a generic path.
  const a = read(join(input, 'lifecycle.json'), null);
  if (!a) return;
  admission(a, id);
  const old = read(join(output, id + '.claim'), process.getuid());
  if (old) {
    verifyFrame(old, a, ['claimed']);
    return;
  } // Includes uncertain interruption.
  const cancelled = () => {
    const mark = read(join(input, 'lifecycle.cancel'), null);
    return mark && verifyFrame(mark, a, ['cancel-requested']);
  };
  if (!writeOnce(output, id + '.claim', { admission: a, phase: 'claimed' })) return;
  let phase;
  const now = Date.now();
  if (a.expiresAt <= now || a.expiresAt > now + maxAdmissionMs) phase = 'expired';
  else if (cancelled()) phase = 'cancelled';
  else {
    let ok = false;
    try {
      ok = (await execute(a)) === true;
    } catch {
      /* No sensitive exceptions in receipts. */
    }
    phase = cancelled() ? 'cancelled' : ok ? 'verified-fixture' : 'fixture-failed';
  }
  writeOnce(output, id + '.result', { admission: a, phase });
}
