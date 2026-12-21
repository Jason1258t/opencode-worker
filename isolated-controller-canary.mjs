// Fixed experimental lane, constructable only by the disposable native test, never config/serve.
import * as fs from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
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
function smallRequest(socketPath, method, data) {
  return new Promise((resolve, reject) => {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const req = request(
      {
        socketPath,
        path: canaryRoute,
        method,
        signal: AbortSignal.timeout(1000),
        headers: body && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        maxHeaderSize: 1024,
        agent: false,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 1024) req.destroy(new Error('Oversized fixture receiver frame'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const code = res.statusCode;
            const json = [200, 201].includes(code)
              ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
              : null;
            resolve({ code, json });
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
export class IsolatedControllerCanary {
  constructor({ root, controllerUid, runnerUid, receiverUid }) {
    if (
      process.platform !== 'linux' ||
      !rootPattern.test(root) ||
      ![controllerUid, runnerUid, receiverUid].every((u) => Number.isSafeInteger(u) && u > 0) ||
      new Set([controllerUid, runnerUid, receiverUid]).size !== 3
    )
      throw new Error('Invalid fixed fixture receiver');
    this.root = root;
    this.a = Object.freeze(readOperatorCanary(root, 'admission.json') ?? {});
    this.executor = new IsolatedPilotExecutor({ enabled: true, root, controllerUid, runnerUid, id: '4'.repeat(32) });
    this.executor.inspect(this.a); // Validate exact pinned admission without submitting.
    this.receiverDir = join(root, 'receiver');
    this.socketPath = join(this.receiverDir, 'effect.sock');
    this.receiverUid = receiverUid;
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
      const dir = fs.lstatSync(this.receiverDir);
      const socket = fs.lstatSync(this.socketPath);
      if (
        !dir.isDirectory() ||
        dir.uid !== this.receiverUid ||
        (dir.mode & 0o7777) !== 0o2750 ||
        !socket.isSocket() ||
        socket.uid !== this.receiverUid ||
        socket.gid !== dir.gid ||
        (socket.mode & 0o7777) !== 0o660
      )
        return { phase: 'held-invalid-receiver' };
      const res = await smallRequest(this.socketPath, 'GET');
      if (res.code === 200)
        return receiptMatches(res.json, observation)
          ? { phase: 'verified-canary', receipt: res.json }
          : { phase: 'held-invalid-receipt' };
      if (res.code !== 404) return { phase: 'held-receiver-denied' };
      const committed = await smallRequest(this.socketPath, 'POST', observation);
      if (![200, 201].includes(committed.code)) return { phase: 'held-receiver-denied' };
      return receiptMatches(committed.json, observation)
        ? { phase: 'verified-canary', receipt: committed.json }
        : { phase: 'held-invalid-receipt' };
    } catch {
      return { phase: 'held-receiver-unknown' };
    }
  }
}
