#!/usr/bin/env node
// Single-use, root-enrolled bounded-docs runner. Not imported by serve or the default installer.
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer, createConnection } from 'node:net';
import { join, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pilotDocPath, pilotArtifactName } from './pilot-workspace.mjs';
import {
  ENGINEERING_PROFILE,
  engineeringDescriptor,
  engineeringSourcePath,
  ENGINEERING_FILE_BYTES,
  ENGINEERING_TOTAL_BYTES,
  ENGINEERING_DOCUMENT_BYTES,
} from './src/common/index.mjs';
import { BOUNDED_DOCS_PROFILE } from './ordinary-execution.mjs';
import { boundedUnitExecutionConfig } from './bounded-model-profile.mjs';
import { executeOrdinaryBrief } from './ordinary-execute.mjs';

const rootPattern = /^\/var\/lib\/ocw-ordinary-ci-enrollment\/[0-9a-f]{16}$/;
const hex = /^[0-9a-f]{64}$/;
const enrollmentPattern = /^[0-9a-f]{16}$/;
const invocationPattern = /^[0-9a-f]{32}$/;
const bootPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const queuePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const projectPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
const routePattern = /^[a-zA-Z0-9][a-zA-Z0-9_:./-]{0,127}$/;
const scopeKeys = ['id', 'queueId', 'project', 'devId', 'generation', 'attempt', 'trackerRev'];
const enrollmentKeys = [
  'schema',
  'scope',
  'controllerUid',
  'runnerUid',
  'runnerGid',
  'expiresAt',
  'sourceCommit',
  'expectedFile',
  'route',
  'files',
  'brief',
];
const MAX = 64 * 1024;
const hash = (b) => createHash('sha256').update(b).digest('hex');
const pos = (n) => Number.isSafeInteger(n) && n > 0;
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const mode = (s) => s.mode & 0o7777;
function reject() {
  throw new Error('Rejected bounded-docs unit input or custody');
}
function utf(text, limit) {
  return (
    typeof text === 'string' &&
    !text.includes('\0') &&
    Buffer.byteLength(text) <= limit &&
    Buffer.from(text).toString('utf8') === text
  );
}

export function validateEnrollment(value, id) {
  if (!enrollmentPattern.test(id)) reject();
  return validateDocuments(value, id);
}
function validateDocuments(value, id, engineering = false) {
  if (
    !exact(value, enrollmentKeys) ||
    value.schema !== 1 ||
    !exact(value.scope, scopeKeys) ||
    value.scope.id !== id ||
    !projectPattern.test(value.scope.project ?? '') ||
    !queuePattern.test(value.scope.queueId ?? '') ||
    !['devId', 'generation', 'attempt', 'trackerRev'].every((k) => pos(value.scope[k])) ||
    !pos(value.controllerUid) ||
    !pos(value.runnerUid) ||
    !pos(value.runnerGid) ||
    value.controllerUid === value.runnerUid ||
    !pos(value.expiresAt) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.sourceCommit ?? '') ||
    (engineering ? value.expectedFile !== null : !pilotArtifactName(value.expectedFile)) ||
    !routePattern.test(value.route ?? '') ||
    !utf(value.brief, 8 * 1024) ||
    !value.brief.trim() ||
    !Array.isArray(value.files) ||
    value.files.length < 1 ||
    value.files.length > 6
  )
    reject();
  const names = new Set();
  let total = 0;
  for (const f of value.files) {
    if (
      !exact(f, ['path', 'text', 'sha256']) ||
      !(engineering ? engineeringSourcePath(f.path) : pilotDocPath(f.path)) ||
      f.path === value.expectedFile ||
      names.has(f.path) ||
      !utf(f.text, engineering ? ENGINEERING_FILE_BYTES : 32 * 1024) ||
      !hex.test(f.sha256 ?? '') ||
      hash(f.text) !== f.sha256
    )
      reject();
    names.add(f.path);
    total += Buffer.byteLength(f.text);
    if (total > (engineering ? ENGINEERING_TOTAL_BYTES : 32 * 1024)) reject();
  }
  return value;
}

async function dir(file, uid, allowedModes) {
  const stat = await fs.lstat(file);
  if (!stat.isDirectory() || stat.uid !== uid || !allowedModes.includes(mode(stat))) reject();
  return stat;
}
async function boundedFile(file, uid, allowedModes, limit) {
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (
      !st.isFile() ||
      st.uid !== uid ||
      st.nlink !== 1 ||
      !allowedModes.includes(mode(st)) ||
      st.size < 1 ||
      st.size > limit
    )
      reject();
    const data = Buffer.alloc(limit + 1);
    let used = 0;
    while (used < data.length) {
      const { bytesRead } = await fd.read(data, used, data.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = await fd.stat();
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs || used !== st.size) reject();
    return data.subarray(0, used);
  } finally {
    await fd.close();
  }
}

function json(data) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
}
async function state(root) {
  if (!rootPattern.test(root)) reject();
  await dir(dirname(root), 0, [0o755]);
  await dir(root, 0, [0o755]);
  const operator = join(root, 'operator');
  const custody = await dir(operator, 0, [0o2750]);
  const proof = json(await boundedFile(join(operator, 'fixture.json'), 0, [0o640], 300));
  const boot = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'ascii')).trim();
  if (
    !exact(proof, ['schema', 'disposableProof', 'boot']) ||
    proof.schema !== 1 ||
    proof.disposableProof !== true ||
    proof.boot !== boot ||
    !bootPattern.test(boot)
  )
    reject();
  const data = await boundedFile(join(operator, 'enrollment.json'), 0, [0o640], MAX);
  const a = validateEnrollment(json(data), basename(root));
  if (custody.gid !== a.runnerGid) reject();
  return { a, digest: hash(data), operator };
}
export async function assertRequest(root, a, digest) {
  const inbox = join(root, 'request');
  await dir(inbox, a.controllerUid, [0o2750]);
  const value = json(await boundedFile(join(inbox, 'submit.json'), a.controllerUid, [0o640], 2048));
  if (
    !exact(value, ['schema', 'scope', 'enrollmentSha256']) ||
    value.schema !== 1 ||
    !exact(value.scope, scopeKeys) ||
    !scopeKeys.every((k) => value.scope[k] === a.scope[k]) ||
    value.enrollmentSha256 !== digest
  )
    reject();
}
async function invocation() {
  const id = process.env.INVOCATION_ID;
  const boot = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'ascii')).trim();
  if (!invocationPattern.test(id ?? '') || !bootPattern.test(boot)) reject();
  return { invocation: id, boot };
}

async function claim(root) {
  if (process.getuid() !== 0) reject();
  const { a, digest, operator } = await state(root);
  await assertRequest(root, a, digest);
  const now = Date.now();
  if (a.expiresAt <= now || a.expiresAt > now + 15 * 60_000) reject();
  const frame = { schema: 1, enrollmentSha256: digest, ...(await invocation()) };
  // No unlink/retry on partial write, interruption or an existing claim. Any prior
  // claim in root custody, including one with no runner result, consumes this enrollment.
  const fp = await fs.open(join(operator, 'claimed.json'), 'wx', 0o640);
  try {
    await fp.writeFile(JSON.stringify(frame));
    await fp.chmod(0o640);
    await fp.sync();
  } finally {
    await fp.close();
  }
  const parent = await fs.open(operator, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

async function modelBridge(socketPath) {
  const connections = new Set();
  const server = createServer({ pauseOnConnect: true }, (incoming) => {
    if (connections.size >= 8) {
      incoming.destroy();
      return;
    }
    const target = createConnection(socketPath);
    connections.add(incoming);
    const close = () => {
      incoming.destroy();
      target.destroy();
      connections.delete(incoming);
    };
    incoming.once('error', close).once('close', close);
    target.once('error', close).once('close', close);
    target.once('connect', () => {
      incoming.pipe(target);
      target.pipe(incoming);
      incoming.resume();
    });
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: async () => {
      for (const socket of connections) socket.destroy();
      await new Promise((ok) => server.close(ok));
    },
  };
}

async function run(root) {
  process.umask(0o077);
  const { a, digest, operator } = await state(root);
  if (process.getuid() !== a.runnerUid || process.getgid() !== a.runnerGid || a.expiresAt <= Date.now()) reject();
  const evidence = json(await boundedFile(join(operator, 'claimed.json'), 0, [0o640], 1024));
  const current = await invocation();
  if (
    !exact(evidence, ['schema', 'enrollmentSha256', 'invocation', 'boot']) ||
    evidence.schema !== 1 ||
    evidence.enrollmentSha256 !== digest ||
    evidence.invocation !== current.invocation ||
    evidence.boot !== current.boot
  )
    reject();
  await runDocuments(root, a, operator, 0, 'ocw-ordinary-bounded-docs@' + a.scope.id + '.service', {
    executorId: 'freellmapi',
    profileId: BOUNDED_DOCS_PROFILE,
    model: 'freellmapi/' + a.route,
    transport: 'opencode',
  });
}

export function validateSupervisedDocuments(spec, enrollment) {
  const { request: r, admission: a } = enrollment;
  if (
    !exact(spec, ['scopeHash', 'scopeDigest', 'descriptor', 'gateUid', 'documents']) ||
    !hex.test(spec.scopeHash) ||
    !hex.test(spec.scopeDigest) ||
    !invocationPattern.test(a.id) ||
    !pos(spec.gateUid) ||
    [enrollment.controllerUid, enrollment.runnerUid, enrollment.witnessUid].includes(spec.gateUid)
  )
    reject();
  const engineering = r.profileId === ENGINEERING_PROFILE;
  const d = validateDocuments(spec.documents, a.id, engineering);
  if (engineering) {
    const descriptor = engineeringDescriptor({
      taskRef: enrollment.ref,
      devId: enrollment.devId,
      request: r,
      files: d.files.map((f) => f.path),
    });
    if (descriptor.sourceCommit !== d.sourceCommit) reject();
  }
  const x = spec.descriptor;
  if (
    !x ||
    x.executorId !== r.executorId ||
    x.profileId !== (engineering ? ENGINEERING_PROFILE : BOUNDED_DOCS_PROFILE) ||
    r.profileId !== x.profileId ||
    x.transport !== 'opencode' ||
    !(engineering
      ? r.engineeringScope?.providerRoute
        ? x.model === r.engineeringScope.providerRoute.model && x.model === 'sybil/' + d.route
        : x.model === 'nvidia/' + d.route
      : ['nvidia/' + d.route, 'freellmapi/' + d.route].includes(x.model)) ||
    d.controllerUid !== enrollment.controllerUid ||
    d.runnerUid !== enrollment.runnerUid ||
    d.scope.devId !== a.devId ||
    d.scope.queueId !== r.queueId ||
    d.scope.generation !== r.generation ||
    d.scope.attempt !== r.attempt ||
    d.scope.project !== r.project ||
    d.scope.trackerRev !== r.expectedRev ||
    d.expiresAt !== a.expiresAt ||
    !utf(r.note, 1024) ||
    !r.note.trim() ||
    r.note.trim() !== r.note ||
    d.expectedFile !== (engineering ? null : 'review.md')
  )
    reject();
  boundedUnitExecutionConfig(x, 'http://127.0.0.1:1');
  return d;
}

export async function runSupervisedDocuments(id) {
  process.umask(0o077);
  if (process.platform !== 'linux' || !invocationPattern.test(id)) reject();
  const { loadDispatchEnrollment, dispatchScopeHash } = await import('./supervised-broker.mjs');
  const { root, enrollment } = loadDispatchEnrollment(id);
  const bytes = await boundedFile(
    join(root, 'documents.json'),
    0,
    [0o444],
    enrollment.request.profileId === ENGINEERING_PROFILE ? ENGINEERING_DOCUMENT_BYTES : MAX,
  );
  const spec = json(bytes),
    a = validateSupervisedDocuments(spec, enrollment);
  if (
    spec.scopeHash !== dispatchScopeHash(enrollment) ||
    process.getuid() !== a.runnerUid ||
    process.getgid() !== a.runnerGid
  )
    reject();
  const current = await invocation();
  const deadline = Math.min(a.expiresAt, Date.now() + 30000);
  const activation = join(root, 'activation');
  await dir(activation, a.controllerUid, [0o755]);
  for (;;) {
    if (Date.now() >= deadline) reject();
    try {
      await fs.lstat(join(root, 'cancelled'));
      reject();
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    try {
      const data = json(await boundedFile(join(activation, 'registered.json'), a.controllerUid, [0o444], 2048));
      if (
        !exact(data, ['scopeHash', 'documentsHash', 'boot', 'invocation', 'pid']) ||
        data.scopeHash !== spec.scopeHash ||
        data.documentsHash !== hash(bytes) ||
        data.boot !== current.boot ||
        data.invocation !== current.invocation ||
        data.pid !== String(process.pid)
      )
        reject();
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const operator = join(root, 'model');
  if ((await dir(operator, spec.gateUid, [0o750])).gid !== a.runnerGid) reject();
  await runDocuments(root, a, operator, spec.gateUid, 'ocw-supervised-' + id + '.service', spec.descriptor);
}

async function runDocuments(root, a, operator, gateUid, unit, descriptor) {
  const work = join(root, 'runner');
  await dir(work, a.runnerUid, [0o700]);
  const socketPath = join(operator, 'model.sock');
  const socket = await fs.lstat(socketPath);
  if (
    !socket.isSocket() ||
    socket.uid !== gateUid ||
    socket.gid !== a.runnerGid ||
    socket.nlink !== 1 ||
    mode(socket) !== 0o660
  )
    reject();
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  if (credentials !== '/run/credentials/' + unit) reject();
  const keyFile = join(credentials, 'inference');
  const keyStat = await fs.lstat(keyFile);
  if (keyStat.uid !== 0 && keyStat.uid !== a.runnerUid) reject();
  const key = new TextDecoder('utf-8', { fatal: true })
    .decode(await boundedFile(keyFile, keyStat.uid, [0o400, 0o440, 0o600], 1024))
    .trim();
  if (!/^[\x21-\x7e]{16,512}$/.test(key)) reject();
  const binary = '/opt/ocw-bounded-docs/bin/opencode';
  for (const d of ['/opt/ocw-bounded-docs', '/opt/ocw-bounded-docs/bin']) await dir(d, 0, [0o755]);
  const exe = await fs.lstat(binary);
  if (!exe.isFile() || exe.uid !== 0 || mode(exe) !== 0o755 || exe.nlink !== 1) reject();
  const workspace = join(work, 'review');
  await fs.mkdir(workspace, { mode: 0o700 }); // no reuse or overwrites across invocations
  const inputs = new Map();
  for (const f of a.files) {
    const dest = join(workspace, f.path);
    await fs.mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await fs.writeFile(dest, f.text, { flag: 'wx', mode: 0o600 });
    inputs.set(f.path, f.sha256);
  }
  const bridge = await modelBridge(socketPath);
  try {
    await executeOrdinaryBrief({
      config: { ...boundedUnitExecutionConfig(descriptor, bridge.url), passiveQuotaJournal: gateUid === 0 },
      profile: { profile: descriptor.profileId, requiredTools: ['read', 'edit'], expectedFile: a.expectedFile },
      snapshot: { workspace, commit: a.sourceCommit, inputs },
      attemptDir: work,
      key,
      brief: a.brief,
      onEvent() {},
      onUsage() {},
      onStart() {},
      redact: (v) =>
        String(v ?? '')
          .split(key)
          .join('[redacted]'),
    });
    // Exit only says the model produced a candidate in its own directory. No
    // authoritative effect, release, HTTP status, tracker or publisher action.
  } finally {
    await bridge.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [action, root] = process.argv.slice(2);
    if (process.platform !== 'linux' || process.argv.length !== 4) reject();
    if (action === 'claim') await claim(root);
    else if (action === 'run') await run(root);
    else reject();
  } catch {
    // Don't print raw inputs, credentials, provider/session errors or paths.
    console.error('Bounded-docs unit rejected or candidate generation failed');
    process.exitCode = 78;
  }
}
