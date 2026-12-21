// Fixed experimental lane, constructable only by the disposable native test, never config/serve.
import * as fs from 'node:fs';
import { join } from 'node:path';
import { IsolatedPilotExecutor } from './isolated-pilot-executor.mjs';

export const canaryRoute = '/fixture/isolated-effect';
const hex32 = /^[a-f0-9]{32}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const rootPattern = /^\/var\/lib\/ocw-isolated-native\.[A-Za-z0-9]+$/;
const keys = ['id', 'project', 'devId', 'generation', 'attempt', 'version', 'expiresAt'];
function exact(o, fields) {
  return (
    o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join(',') === [...fields].sort().join(',')
  );
}
export function sameCanary(a, b) {
  return exact(a, keys) && exact(b, keys) && keys.every((k) => a[k] === b[k]);
}
export function readOperatorCanary(root, name) {
  if (!rootPattern.test(root) || !['admission.json', 'observation.json'].includes(name))
    throw new Error('Rejected fixture mail');
  for (const dir of [root, join(root, 'operator')]) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o7777) !== 0o755)
      throw new Error('Rejected fixture operator custody');
  }
  let fd;
  try {
    fd = fs.openSync(
      join(root, 'operator', name),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o7777) !== 0o644 || st.nlink !== 1 || st.size > 1024)
      throw new Error('Rejected fixture operator frame');
    const data = Buffer.alloc(1025);
    const n = fs.readSync(fd, data);
    if (n !== st.size) throw new Error('Unstable fixture operator frame');
    return JSON.parse(data.subarray(0, n));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
export function canaryObservation(obs, a, root) {
  return (
    exact(obs, ['admission', 'phase', 'boot', 'invocation', 'cgroup', 'exit']) &&
    sameCanary(obs.admission, a) &&
    hex32.test(obs.invocation) &&
    uuid.test(obs.boot) &&
    obs.cgroup === '/system.slice/ocw-isolated-proof-' + root.split('.').at(-1).toLowerCase() + '-lifecycle.service' &&
    ((obs.phase === 'verified-synthetic-effect' && obs.exit === 0) ||
      (obs.phase === 'definitive-process-failure' && Number.isSafeInteger(obs.exit) && obs.exit > 0))
  );
}
function receiptMatches(receipt, obs) {
  return (
    exact(receipt, ['admission', 'invocation', 'boot', 'receipt']) &&
    sameCanary(receipt.admission, obs.admission) &&
    receipt.invocation === obs.invocation &&
    receipt.boot === obs.boot &&
    uuid.test(receipt.receipt)
  );
}
async function smallJson(res) {
  const rd = res.body?.getReader();
  if (!rd) throw new Error('Missing fixture receiver body');
  let size = 0;
  let bytes = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    while (true) {
      const { done, value } = await rd.read();
      if (done) return JSON.parse(bytes + decoder.decode());
      size += value.byteLength;
      if (size > 1024) throw new Error('Oversized fixture receiver frame');
      bytes += decoder.decode(value, { stream: true });
    }
  } finally {
    await rd.cancel().catch(() => {});
  }
}
export class IsolatedControllerCanary {
  constructor({ root, controllerUid, runnerUid, port }) {
    if (process.platform !== 'linux' || !Number.isSafeInteger(port) || port < 1024 || port > 65535)
      throw new Error('Invalid loopback fixture receiver');
    this.root = root;
    this.a = Object.freeze(readOperatorCanary(root, 'admission.json') ?? {});
    this.executor = new IsolatedPilotExecutor({ enabled: true, root, controllerUid, runnerUid, id: '4'.repeat(32) });
    this.executor.inspect(this.a); // Validate exact pinned admission without submitting.
    this.url = 'http://127.0.0.1:' + port + canaryRoute;
    Object.freeze(this);
  }

  async tick() {
    const state = this.executor.inspect(this.a);
    if (state.phase === 'not-submitted') {
      return { phase: this.executor.start(this.a).phase };
    }
    const observation = readOperatorCanary(this.root, 'observation.json');
    if (!observation) return { phase: 'held-no-witness' };
    if (!canaryObservation(observation, this.a, this.root)) return { phase: 'held-invalid-witness' };
    if (observation.phase !== 'verified-synthetic-effect') return { phase: 'held-witnessed-failure' };
    try {
      // Readback comes first after every restart/unknown POST. No alternate receiver exists.
      const res = await fetch(this.url, { redirect: 'error', signal: AbortSignal.timeout(1000) });
      if (res.status === 200) {
        const receipt = await smallJson(res);
        return receiptMatches(receipt, observation)
          ? { phase: 'verified-canary', receipt }
          : { phase: 'held-invalid-receipt' };
      }
      if (res.status !== 404) {
        await res.body?.cancel();
        return { phase: 'held-receiver-denied' };
      }
      await res.body?.cancel();
      const committed = await fetch(this.url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(observation),
      });
      if (committed.status !== 201 && committed.status !== 200) {
        await committed.body?.cancel();
        return { phase: 'held-receiver-denied' };
      }
      const receipt = await smallJson(committed);
      return receiptMatches(receipt, observation)
        ? { phase: 'verified-canary', receipt }
        : { phase: 'held-invalid-receipt' };
    } catch {
      return { phase: 'held-receiver-unknown' };
    }
  }
}
