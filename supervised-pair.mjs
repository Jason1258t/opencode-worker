import {
  ENGINEERING_PROFILE,
  validateEngineeringScope,
  ENGINEERING_DOCUMENT_BYTES,
  canonicalEngineeringJson,
  ENGINEERING_EVIDENCE_BYTES,
} from './src/common/index.mjs';
import { createPrivateKey, createPublicKey, createHash, sign, verify, X509Certificate } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { createServer as httpsServer } from 'node:https';
import http from 'node:http';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchScopeHash, loadDispatchEnrollment } from './supervised-broker.mjs';
import {
  createSupervisedReservationReader,
  createSupervisedTerminalReader,
} from './supervised-reservation-observer.mjs';
import { readRegistrationFile } from './supervised-registration.mjs';
import { checkLaunchRoles } from './supervised-launcher.mjs';
import { publishProtectedSocket } from './protected-socket-publication.mjs';

const deny = () => {
  throw Error('Свидетельство пары удержано');
};
const uuid = (x) => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x);
const hex = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const protocol = 'ocw-paired-authority/v1';
const der = (key) => key.export({ type: 'spki', format: 'der' });
const pin = (cert) =>
  createHash('sha256')
    .update(der(new X509Certificate(cert).publicKey))
    .digest('hex');
const publicKey = (value) => createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(value, 'base64') });

export function pairRequest(request, p, e) {
  const { operation, nonce, data } = request;
  if (!uuid(nonce) || !same(request, { protocol, operation, nonce, target: p.target, data })) deny();
  if (operation === 'handshake') {
    if (!same(data, {})) deny();
    return { operation, nonce };
  }
  let binding, phase;
  if (operation === 'attest') {
    const { message } = data;
    if (typeof message !== 'string' || !same(data, { message }) || Buffer.byteLength(message) > 12288) deny();
    const parts = JSON.parse(message);
    const [type, scope, stage, proof, issued, id] = parts;
    if (
      type !== 'ocw-admission-pair-v1' ||
      parts.length !== 6 ||
      JSON.stringify(parts) !== message ||
      !uuid(id) ||
      !same(scope, p.pairScope) ||
      !Number.isSafeInteger(issued) ||
      issued > Date.now() ||
      Date.now() - issued > (stage === 'terminal' && e.request.profileId === ENGINEERING_PROFILE ? 10000 : 5000)
    )
      deny();
    phase = stage;
    binding = proof;
  } else if (operation === 'exclude') {
    binding = data.binding;
    if (!same(data, { binding })) deny();
    phase = binding.phase ?? 'terminal';
  } else deny();
  const r = e.request;
  const start = {
    schema: 1,
    state: 'current',
    holder: 'ocworker',
    devId: e.devId,
    project: r.project,
    queueId: r.queueId,
    generation: r.generation,
    attempt: r.attempt,
    claimIdentity: r.claimIdentity,
    committedRev: r.expectedRev + 1,
  };
  const extra =
    phase === 'terminal'
      ? { completionId: binding.completionId, fence: binding.fence }
      : { phase, invocation: r.invocation };
  if (
    !['start', 'consume', 'terminal'].includes(phase) ||
    (phase === 'terminal' && (!uuid(extra.completionId) || !hex(extra.fence))) ||
    !same(binding, {
      principal: p.pairScope[1],
      start,
      admissionDigest: p.digest,
      stateVersion: e.taskServiceStateVersion,
      ...extra,
    })
  )
    deny();
  return { operation, phase, nonce, binding };
}

function context(id, observer) {
  const { root, enrollment: e } = loadDispatchEnrollment(id);
  const scopeHash = dispatchScopeHash(e);
  const read = (name) => readRegistrationFile(join(root, name + '.json'), 0, 65536).data;
  const p = read('execution-pins'),
    spec = readRegistrationFile(
      join(root, 'documents.json'),
      0,
      e.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_DOCUMENT_BYTES : 65536,
    ).data;
  const roles = checkLaunchRoles(read('launch-roles'), { scopeHash, e, spec });
  const t = p.target,
    r = e.request;
  if (
    process.getuid() !== (observer ? e.witnessUid : e.controllerUid) ||
    !same(p.roles, {
      admission: roles.admissionUid,
      controller: e.controllerUid,
      operator: roles.operatorUid,
      effectAuthority: roles.effectUid,
      processWitness: e.witnessUid,
    }) ||
    spec.scopeHash !== scopeHash ||
    !same(r, p.request) ||
    !hex(p.digest) ||
    !hex(p.clientPin) ||
    !hex(p.serverPin) ||
    p.clientPin === p.serverPin ||
    t.admissionId !== id ||
    t.rootScopeHash !== scopeHash ||
    p.stateVersion !== e.taskServiceStateVersion ||
    !uuid(t.boot) ||
    !same(p.pairScope.slice(3, 12), [
      e.devId,
      r.project,
      r.branch,
      r.queueId,
      r.generation,
      r.attempt,
      r.expectedRev,
      r.invocation,
      spec.documents.sourceCommit,
    ]) ||
    p.pairScope.length !== (r.profileId === ENGINEERING_PROFILE ? 19 : 18) ||
    (r.profileId === ENGINEERING_PROFILE &&
      (!same(p.pairScope[18], validateEngineeringScope(r, e.devId)) ||
        p.protocols?.engineeringEffect !== 'git-branch-created-v1')) ||
    !publicKey(p.pairScope[15]).equals(createPublicKey(e.supervisorControlPublicKey)) ||
    p.pairScope[12] !== null ||
    p.pairScope.slice(14, 18).some((x) => publicKey(x).asymmetricKeyType !== 'ed25519')
  )
    deny();
  const path = join(root, 'pair', 'sign.sock');
  const st = lstatSync(join(root, 'pair'));
  if (
    !st.isDirectory() ||
    st.uid !== e.controllerUid ||
    !st.gid ||
    (st.mode & 0o7777) !== 0o750 ||
    [roles.controlGid, e.supervisorControlGid, e.witnessReadGid, spec.documents.runnerGid].includes(st.gid)
  )
    deny();
  return { p, e, path, gid: st.gid };
}
async function body(req) {
  const chunks = [];
  let n = 0;
  for await (const part of req) {
    if ((n += part.length) > 16384) deny();
    chunks.push(part);
  }
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
}
function secret(name) {
  if (!process.env.CREDENTIALS_DIRECTORY) deny();
  return readFileSync(join(process.env.CREDENTIALS_DIRECTORY, name));
}
export function pairSigningKey(p, index) {
  const key = createPrivateKey(secret('pair-key'));
  if (!createPublicKey(key).equals(publicKey(p.pairScope[index]))) deny();
  return key;
}
function handler(route) {
  return async (req, res) => {
    try {
      if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') deny();
      const data = await route(req);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(data));
    } catch {
      res.writeHead(403);
      res.end('{}');
    }
  };
}

// The only stopped-controller signature exception: freshly co-signed recovery of the
// exact original accepted effect. No start, consume, stop remainder or new fence.
export function acceptedRecoveryScope({ scope, witness, p, e, now = Date.now() }) {
  const old = JSON.parse(witness.payload);
  const record = old.record;
  if (
    e.request.profileId !== ENGINEERING_PROFILE ||
    old.protocol !== 'ocw-ordinary-v1' ||
    old.source !== 'witness' ||
    !verify(null, Buffer.from(witness.payload), publicKey(p.pairScope[16]), Buffer.from(witness.signature, 'base64')) ||
    record.outcome !== 'success' ||
    record.acceptance !== 'verified' ||
    record.requiredDelivery !== 'verified' ||
    record.noIrreversibleEffect !== false ||
    !record.effect ||
    record.invocation !== e.request.invocation ||
    record.binding?.start?.claimIdentity !== e.request.claimIdentity ||
    !same(scope, {
      schema: 1,
      kind: 'engineering-accepted-recovery-v1',
      binding: record.binding,
      invocation: record.invocation,
      artifactSha256: record.effect.artifactSha256,
      effect: record.effect,
      issuedAt: scope.issuedAt,
      validUntil: scope.validUntil,
    }) ||
    !Number.isSafeInteger(scope.issuedAt) ||
    !Number.isSafeInteger(scope.validUntil) ||
    scope.issuedAt <= record.issuedAt ||
    scope.issuedAt > now ||
    scope.validUntil <= now ||
    scope.validUntil - scope.issuedAt > 90000
  )
    deny();
  return scope;
}
export function acceptedRecoveryPair({ proof, witness, p, e, binding, now = Date.now() }) {
  const scope = acceptedRecoveryScope({ scope: proof.scope, witness, p, e, now });
  if (
    !same(Object.keys(proof).sort(), ['effectSignature', 'operatorSignature', 'scope']) ||
    !same(scope.binding.start, binding.start) ||
    scope.binding.principal !== binding.principal ||
    scope.binding.completionId !== binding.completionId ||
    scope.binding.fence !== binding.fence
  )
    deny();
  const data = Buffer.from(canonicalEngineeringJson(scope));
  for (const [name, index] of [
    ['operatorSignature', 14],
    ['effectSignature', 16],
  ]) {
    const sig = Buffer.from(proof[name] ?? '', 'base64');
    if (
      sig.length !== 64 ||
      sig.toString('base64') !== proof[name] ||
      !verify(null, data, publicKey(p.pairScope[index]), sig)
    )
      deny();
  }
  return true;
}
function stoppedAcceptedRecovery(id, p, e, binding) {
  const { root } = loadDispatchEnrollment(id);
  const read = (name, limit) => readRegistrationFile(join(root, 'operator', name + '.json'), 0, limit).data;
  return acceptedRecoveryPair({
    proof: read('accepted-recovery-proof', 65536),
    witness: read('witness', ENGINEERING_EVIDENCE_BYTES),
    p,
    e,
    binding,
  });
}

export async function publishControllerSigner(id, intent) {
  const initial = context(id, false),
    { p, e, path, gid } = initial;
  const key = pairSigningKey(p, 15);
  const validateDirectory = () => {
    if (!same(initial, context(id, false))) deny();
  };
  const server = http.createServer(
    handler(async (req) => {
      if (req.url !== '/attest') deny();
      const request = await body(req);
      validateDirectory();
      const { phase, binding, operation } = pairRequest(request, p, e);
      const row = intent.read();
      if (
        operation !== 'attest' ||
        row?.id !== id ||
        row.scope_hash !== p.target.rootScopeHash ||
        (row.stop && !(phase === 'terminal' && stoppedAcceptedRecovery(id, p, e, binding))) ||
        row.phase !== { start: 'start-intent', consume: 'consume-intent', terminal: 'registered' }[phase] ||
        (phase !== 'start' && !same(intent.receipt(), binding.start))
      )
        deny();
      return { signature: sign(null, Buffer.from(request.data.message), key).toString('base64') };
    }),
  );
  await publishProtectedSocket(server, path, { uid: e.controllerUid, gid, validateDirectory });
  return server;
}
async function countersign({ path, e, gid, p }, request) {
  const socket = () => {
    const st = lstatSync(path);
    if (
      !st.isSocket() ||
      st.uid !== e.controllerUid ||
      st.gid !== gid ||
      st.nlink !== 1 ||
      (st.mode & 0o7777) !== 0o660
    )
      deny();
    return [st.dev, st.ino];
  };
  const before = socket();
  const data = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: path,
        path: '/attest',
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(1500),
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(Error());
        }
        body(res).then(resolve, reject);
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(request));
  });
  if (
    !same(before, socket()) ||
    !verify(null, Buffer.from(request.data.message), publicKey(p.pairScope[15]), Buffer.from(data.signature, 'base64'))
  )
    deny();
  return data.signature;
}

export async function servePair(id, host, port) {
  const initial = context(id, true),
    { e, p } = initial;
  const key = pairSigningKey(p, 17);
  const cert = secret('bridge-cert');
  if (
    pin(cert) !== p.serverPin ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !host ||
    ['0.0.0.0', '::'].includes(host)
  )
    deny();
  const reserved = createSupervisedReservationReader(id),
    terminal = createSupervisedTerminalReader(id);
  const server = httpsServer(
    {
      cert,
      key: secret('bridge-key'),
      ca: secret('bridge-ca'),
      requestCert: true,
      rejectUnauthorized: true,
      requestTimeout: 3000,
      maxHeaderSize: 4096,
    },
    handler(async (req) => {
      if (!req.socket.authorized || pin(req.socket.getPeerCertificate().raw) !== p.clientPin) deny();
      const request = await body(req);
      const { operation, nonce, phase } = pairRequest(request, p, e);
      if (req.url !== '/ocw-paired-authority/v1/' + operation || !same(initial, context(id, true))) deny();
      const target = p.target;
      const response = { protocol, operation, nonce, target };
      if (operation === 'handshake')
        return { ...response, body: { protocols: p.protocols, rolePinsSha256: target.rolePinsSha256 } };
      const observe = phase === 'terminal' ? terminal : reserved;
      const first = await observe();
      if (first.boot !== target.boot) deny();
      const signatures =
        operation === 'attest'
          ? {
              controllerSignature: await countersign(initial, request),
              observerSignature: sign(null, Buffer.from(request.data.message), key).toString('base64'),
            }
          : {};
      if (!same(first, await observe()) || !same(initial, context(id, true))) deny();
      pairRequest(request, p, e);
      const { scopeHash, owner, runnerUid, boot, state, mode, cancellation = 'none' } = first;
      const rootHold = {
        grant: { scopeHash, owner, claim: e.request.claimIdentity, invocation: e.request.invocation, runnerUid, boot },
        lane: { owner, runnerUid },
        profile: { scopeHash, owner },
        state,
        mode,
        cancellation,
        retention: 'canonical-closure-only/v1',
        validUntil: Date.now() + 2500,
      };
      return { ...response, body: { ...signatures, rootHold } };
    }),
  );
  server.maxConnections = 8;
  server.listen(port, host);
  return server;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 5) deny();
    await servePair(process.argv[2], process.argv[3], Number(process.argv[4]));
  } catch {
    console.error('Не удалось открыть парный канал');
    process.exitCode = 78;
  }
}
