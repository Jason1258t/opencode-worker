import { createHash, createPrivateKey, sign, X509Certificate } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { canonicalEngineeringJson } from '../common/index.mjs';
const deny = () => {
  throw Error('Protected provisioner registration held');
};
const digest = (v) => createHash('sha256').update(canonicalEngineeringJson(v)).digest('hex');
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const responseKeys = [
  'schema',
  'state',
  'admissionId',
  'taskRef',
  'queueId',
  'generation',
  'attempt',
  'executorId',
  'claimIdentity',
  'invocation',
  'profileSha256',
  'candidateSha256',
  'expiresAt',
  'replayed',
];
export function verifyRegistrationReceipt(value, candidate, profileSha256) {
  const { request, admission, input } = candidate;
  if (
    !hex(profileSha256) ||
    !exact(value, responseKeys) ||
    value.schema !== 1 ||
    !['registered', 'ready', 'released'].includes(value.state) ||
    value.admissionId !== admission.id ||
    value.taskRef !== input.taskRef ||
    value.queueId !== request.queueId ||
    value.generation !== request.generation ||
    value.attempt !== request.attempt ||
    value.executorId !== request.executorId ||
    value.claimIdentity !== request.claimIdentity ||
    value.invocation !== request.invocation ||
    value.profileSha256 !== profileSha256 ||
    value.candidateSha256 !== digest(candidate) ||
    value.expiresAt !== admission.expiresAt ||
    typeof value.replayed !== 'boolean'
  )
    deny();
  return value;
}

/** Dedicated operator/provisioner principal only. No runner or task credentials.
 * Lost write response is reconciled by exact read, never a new candidate. */
export function engineeringRegistrationClient({ origin, token, privateKey, serverSpkiSha256, ca, fetchImpl }) {
  if (fetchImpl === undefined && !hex(serverSpkiSha256)) deny();
  const target = new URL(origin),
    key = createPrivateKey(privateKey);
  if (
    target.protocol !== 'https:' ||
    target.origin !== origin ||
    !/^tfcv_[A-Za-z0-9_-]{43}$/.test(token) ||
    key.asymmetricKeyType !== 'ed25519'
  )
    deny();
  const signed = (v) => ({
    ...v,
    signature: sign(null, Buffer.from(canonicalEngineeringJson(v)), key).toString('base64'),
  });
  const transport =
    fetchImpl ??
    ((url, init) =>
      new Promise((resolve, reject) => {
        const req = httpsRequest(
          url,
          {
            method: 'POST',
            agent: false,
            signal: init.signal,
            headers: init.headers,
            ...(ca && { ca }),
            rejectUnauthorized: true,
            checkServerIdentity(host, cert) {
              const normal = checkServerIdentity(host, cert);
              if (normal) return normal;
              try {
                const pin = createHash('sha256')
                  .update(new X509Certificate(cert.raw).publicKey.export({ type: 'spki', format: 'der' }))
                  .digest('hex');
                if (pin !== serverSpkiSha256) return Error('Provisioner TLS identity mismatch');
              } catch {
                return Error('Provisioner TLS identity mismatch');
              }
            },
          },
          (response) =>
            resolve({
              status: response.statusCode,
              ok: response.statusCode >= 200 && response.statusCode < 300,
              body: response,
              cancel: () => response.destroy(),
            }),
        );
        req.once('error', reject);
        req.end(init.body);
      }));
  async function call(op, body, missing = false) {
    try {
      const response = await transport(origin + '/task-provisioner/v1/' + op, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: { 'X-OCW-Provisioner': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.status === 404 && missing) {
        if (response.cancel) response.cancel();
        else await response.body?.cancel();
        return null;
      }
      if (!response.ok) {
        if (response.cancel) response.cancel();
        else await response.body?.cancel();
        deny();
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 16384) deny();
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw Error('Protected provisioner registration unknown');
    }
  }
  async function read(candidate, profileSha256) {
    const value = await call('read', { schema: 1, admissionId: candidate.admission.id }, true);
    return value === null ? null : verifyRegistrationReceipt(value, candidate, profileSha256);
  }
  return {
    read,
    async stage(candidate, native) {
      if (
        candidate.admission.expiresAt <= Date.now() ||
        !exact(native, ['rootScopeHash', 'boot', 'runnerUid', 'stateVersion']) ||
        !hex(native.rootScopeHash) ||
        !/^[a-f0-9-]{36}$/.test(native.boot) ||
        !Number.isSafeInteger(native.runnerUid) ||
        native.runnerUid <= 0 ||
        !Number.isSafeInteger(native.stateVersion) ||
        native.stateVersion <= 0
      )
        deny();
      let profile = await call('pins', { schema: 1, admissionId: candidate.admission.id }, true);
      if (!profile) {
        try {
          await call('stage', signed({ schema: 1, candidate, native }));
        } catch {
          /* same exact candidate reconciled below */
        }
        profile = await call('pins', { schema: 1, admissionId: candidate.admission.id }, true);
      }
      if (
        !exact(profile, ['schema', 'profileSha256', 'pins']) ||
        profile.schema !== 1 ||
        !hex(profile.profileSha256) ||
        profile.pins?.target?.admissionId !== candidate.admission.id ||
        profile.pins?.target?.rootScopeHash !== native.rootScopeHash ||
        profile.pins?.target?.boot !== native.boot ||
        profile.pins?.stateVersion !== native.stateVersion ||
        canonicalEngineeringJson(profile.pins?.request) !== canonicalEngineeringJson(candidate.request)
      )
        deny();
      const receipt = await read(candidate, profile.profileSha256);
      if (!receipt || receipt.state === 'released') deny();
      return { profile, receipt };
    },
    async register(candidate, profileSha256) {
      if (candidate.admission.expiresAt <= Date.now() || !hex(profileSha256)) deny();
      const prior = await read(candidate, profileSha256);
      if (prior) return prior;
      try {
        return verifyRegistrationReceipt(
          await call('register', signed({ schema: 1, candidate, profileSha256 })),
          candidate,
          profileSha256,
        );
      } catch {
        const recovered = await read(candidate, profileSha256);
        if (!recovered) deny();
        return recovered;
      }
    },
    async release(candidate, profileSha256, retirement) {
      const { admission, request, input } = candidate;
      if (
        !retirement ||
        retirement.schema !== 1 ||
        retirement.id !== admission.id ||
        retirement.queueId !== request.queueId ||
        retirement.claimIdentity !== request.claimIdentity ||
        retirement.invocation !== request.invocation ||
        retirement.generation !== request.generation ||
        retirement.attempt !== request.attempt ||
        retirement.devId !== input.devId ||
        retirement.executorId !== request.executorId ||
        retirement.physical !== 'released' ||
        !['never-admitted', 'unused', 'stopped', 'terminal'].includes(retirement.kind) ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(retirement.completionId) ||
        (['never-admitted', 'unused'].includes(retirement.kind) && retirement.completionId !== request.invocation) ||
        !hex(retirement.canonicalClosureSha256) ||
        !hex(retirement.rootReleaseSha256)
      )
        deny();
      const prior = await read(candidate, profileSha256);
      if (!prior) deny();
      if (prior.state === 'released') return prior;
      try {
        const result = verifyRegistrationReceipt(
          await call(
            'release',
            signed({
              schema: 1,
              admissionId: admission.id,
              kind: retirement.kind,
              completionId: retirement.completionId,
              receiptSha256: retirement.canonicalClosureSha256,
              physicalReleaseSha256: retirement.rootReleaseSha256,
            }),
          ),
          candidate,
          profileSha256,
        );
        if (result.state !== 'released') deny();
        return result;
      } catch {
        const recovered = await read(candidate, profileSha256);
        if (recovered?.state !== 'released') deny();
        return recovered;
      }
    },
    async activate(candidate, profileSha256, readinessSha256) {
      if (candidate.admission.expiresAt <= Date.now() || !hex(readinessSha256)) deny();
      const prior = await read(candidate, profileSha256);
      if (!prior || prior.state === 'released') deny();
      if (prior.state === 'ready') return prior;
      try {
        const value = verifyRegistrationReceipt(
          await call(
            'activate',
            signed({ schema: 1, admissionId: candidate.admission.id, profileSha256, readinessSha256 }),
          ),
          candidate,
          profileSha256,
        );
        if (value.state !== 'ready') deny();
        return value;
      } catch {
        const recovered = await read(candidate, profileSha256);
        if (recovered?.state !== 'ready') deny();
        return recovered;
      }
    },
  };
}
