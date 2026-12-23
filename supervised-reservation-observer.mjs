#!/usr/bin/env node
import * as fs from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadDispatchEnrollment, dispatchScopeHash, readSupervisedReleaseObservation } from './supervised-broker.mjs';
import { publishProtectedSocket } from './protected-socket-publication.mjs';
const protocol = 'ocw-root-reservation/v1';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join();
const deny = () => {
  throw Error('Наблюдение root reservation удержано');
};
const decode = (bytes) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
function currentBoot() {
  const value = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!uuid.test(value)) deny();
  return value;
}
export function validateReservationRequest(value, id) {
  if (
    !exact(value, ['protocol', 'id', 'nonce', 'op']) ||
    value.protocol !== protocol ||
    value.id !== id ||
    typeof value.nonce !== 'string' ||
    !uuid.test(value.nonce) ||
    !['read-reservation', 'read-release', 'read-terminal'].includes(value.op)
  )
    deny();
  return value;
}
function frameFor(e, id, boot) {
  return {
    scopeHash: dispatchScopeHash(e),
    boot,
    owner: id,
    runnerUid: e.runnerUid,
    state: 'reserved',
    mode: 'normal',
    binding: structuredClone(e.request),
  };
}
export function validateReservationResponse(value, e, id, nonce, boot) {
  if (
    !exact(value, ['protocol', 'id', 'nonce', 'frame']) ||
    value.protocol !== protocol ||
    value.id !== id ||
    value.nonce !== nonce ||
    !isDeepStrictEqual(value.frame, frameFor(e, id, boot))
  )
    deny();
  return structuredClone(value.frame);
}
// Release frame не содержит разрешения, подписи или утверждения о domain effect.
export function validateReleaseResponse(value, e, id, nonce, boot) {
  if (
    e.admission.id !== id ||
    typeof boot !== 'string' ||
    !uuid.test(boot) ||
    typeof nonce !== 'string' ||
    !uuid.test(nonce)
  )
    deny();
  if (
    !exact(value, ['protocol', 'id', 'nonce', 'frame']) ||
    value.protocol !== protocol ||
    value.id !== id ||
    value.nonce !== nonce
  )
    deny();
  const f = value.frame;
  if (
    !exact(f, [
      'scopeHash',
      'boot',
      'owner',
      'runnerUid',
      'binding',
      'managerInvocation',
      'pid',
      'state',
      'purpose',
      'stopAck',
    ]) ||
    f.scopeHash !== dispatchScopeHash(e) ||
    f.boot !== boot ||
    f.owner !== id ||
    f.runnerUid !== e.runnerUid ||
    !isDeepStrictEqual(f.binding, e.request)
  )
    deny();
  const unused =
    f.state === 'reserved' &&
    f.purpose === 'unused-revocation' &&
    f.managerInvocation === null &&
    f.pid === null &&
    f.stopAck === 0;
  const drained =
    f.state === 'drained-held' &&
    f.purpose === 'terminal-or-revocation' &&
    typeof f.managerInvocation === 'string' &&
    /^[a-f0-9]{32}$/.test(f.managerInvocation) &&
    typeof f.pid === 'string' &&
    /^[1-9][0-9]*$/.test(f.pid) &&
    [0, 1].includes(f.stopAck);
  if (!unused && !drained) deny();
  return structuredClone(f);
}
export function validateTerminalResponse(value, e, id, nonce, boot) {
  const { mode, cancellation, ...frame } = value.frame;
  validateReleaseResponse({ ...value, frame }, e, id, nonce, boot);
  if (
    !['hold', 'normal'].includes(mode) ||
    !['none', 'marked'].includes(cancellation) ||
    ((frame.state === 'reserved' || frame.stopAck === 1) && cancellation !== 'marked')
  )
    deny();
  return structuredClone(value.frame);
}
function releaseFrame(e, id, observation) {
  return {
    scopeHash: observation.scopeHash,
    boot: observation.boot,
    owner: id,
    runnerUid: e.runnerUid,
    binding: structuredClone(e.request),
    managerInvocation: observation.managerInvocation,
    pid: observation.saved.pid,
    state: observation.saved.state,
    purpose: observation.purpose,
    stopAck: observation.saved.stop_ack,
  };
}
// Snapshot подтверждает только механические факты, не исключение до чужого COMMIT или эффект.
export function reservationSnapshot(db, e, id, boot, now = Date.now()) {
  if (e.admission.id !== id || typeof boot !== 'string' || !uuid.test(boot) || e.admission.expiresAt <= now) deny();
  db.exec('BEGIN');
  try {
    const profile = db.prepare('SELECT scopeHash FROM broker_profile WHERE id=?').get(id);
    const row = db.prepare('SELECT * FROM broker_dispatch WHERE id=?').get(id);
    const lane = db.prepare('SELECT id FROM broker_lane WHERE runner=?').get(e.runnerUid);
    const grant = db.prepare('SELECT claim,invocation,owner FROM broker_grant WHERE owner=?').get(id);
    const mode = db.prepare('SELECT value FROM broker_mode WHERE id=?').get(id);
    if (
      profile?.scopeHash !== dispatchScopeHash(e) ||
      row?.id !== id ||
      row.scope !== JSON.stringify(e) ||
      row.boot !== boot ||
      row.state !== 'reserved' ||
      row.manager !== null ||
      row.pid !== null ||
      row.stop_ack !== 0 ||
      lane?.id !== id ||
      grant?.owner !== id ||
      grant.claim !== e.request.claimIdentity ||
      grant.invocation !== e.request.invocation ||
      mode?.value !== 'normal'
    )
      deny();
    const frame = frameFor(e, id, boot);
    db.exec('COMMIT');
    return frame;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
function endpoint(initial, required = true) {
  const current = loadDispatchEnrollment(initial.enrollment.admission.id);
  if (!isDeepStrictEqual(current, initial)) deny();
  const e = current.enrollment;
  const dir = join(current.root, 'observer');
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || s.uid !== 0 || s.gid !== e.witnessReadGid || (s.mode & 0o7777) !== 0o750) deny();
  if (!required) return null;
  const st = fs.lstatSync(join(dir, 'reservation.sock'));
  if (!st.isSocket() || st.uid !== 0 || st.gid !== e.witnessReadGid || (st.mode & 0o7777) !== 0o660 || st.nlink !== 1)
    deny();
  return st;
}
function cancellation(root) {
  if (fs.lstatSync(join(root, 'cancelled'), { throwIfNoEntry: false })) deny();
}
function databaseCustody() {
  const s = fs.lstatSync('/var/lib/ocw-supervised/supervisor.db');
  if (!s.isFile() || s.uid !== 0 || s.nlink !== 1 || (s.mode & 0o7777) !== 0o600) deny();
  return s;
}
function createReader(id, op) {
  const initial = loadDispatchEnrollment(id);
  if (process.getuid() !== initial.enrollment.witnessUid) deny();
  return async function readObservation() {
    const before = endpoint(initial);
    const boot = currentBoot(),
      nonce = randomUUID();
    const value = await new Promise((resolve, reject) => {
      const client = net.createConnection({ path: join(initial.root, 'observer/reservation.sock') });
      let chunks = [],
        size = 0,
        settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        client.destroy();
        if (error) reject(Error('Наблюдение root reservation удержано'));
        else resolve(result);
      };
      const timer = setTimeout(() => finish(true), 15000);
      client.once('close', () => {
        clearTimeout(timer);
        if (!settled) finish(true);
      });
      client.on('error', () => finish(true));
      client.on('connect', () => client.write(JSON.stringify({ protocol, id, nonce, op }) + '\n'));
      client.on('data', (chunk) => {
        size += chunk.length;
        if (size > 16384) return finish(true);
        chunks.push(chunk);
      });
      client.on('end', () => {
        try {
          finish(false, decode(Buffer.concat(chunks)));
        } catch {
          finish(true);
        }
      });
    });
    const after = endpoint(initial);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      currentBoot() !== boot ||
      (op === 'read-reservation' && initial.enrollment.admission.expiresAt <= Date.now())
    )
      deny();
    return (
      op === 'read-terminal'
        ? validateTerminalResponse
        : op === 'read-release'
          ? validateReleaseResponse
          : validateReservationResponse
    )(value, initial.enrollment, id, nonce, boot);
  };
}
export function createSupervisedReservationReader(id) {
  return createReader(id, 'read-reservation');
}
export function createSupervisedTerminalReader(id) {
  return createReader(id, 'read-terminal');
}
export function createSupervisedReleaseReader(id) {
  return createReader(id, 'read-release');
}
export async function serveReservationObserver(id) {
  if (process.platform !== 'linux' || process.getuid() !== 0) deny();
  const initial = loadDispatchEnrollment(id);
  endpoint(initial, false);
  const clients = new Set();
  const server = net.createServer((client) => {
    clients.add(client);
    client.once('close', () => clients.delete(client));
    const timer = setTimeout(() => client.destroy(), 15000);
    client.once('close', () => clearTimeout(timer));
    let chunks = [],
      size = 0,
      answered = false;
    const reject = () => {
      if (answered) return;
      answered = true;
      client.end('{"error":"held"}\n', () => client.destroy());
    };
    client.on('error', () => client.destroy());
    client.on('end', () => {
      if (!answered) reject();
    });
    client.on('data', (chunk) => {
      if (answered) return;
      size += chunk.length;
      if (size > 512) return reject();
      chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (!bytes.includes(10)) return;
      try {
        const request = validateReservationRequest(decode(bytes), id);
        endpoint(initial);
        if (request.op === 'read-reservation') cancellation(initial.root);
        const boot = currentBoot();
        const before = databaseCustody();
        let frame;
        if (request.op !== 'read-reservation') {
          frame = releaseFrame(initial.enrollment, id, readSupervisedReleaseObservation(id));
          if (request.op === 'read-terminal') {
            const db = new DatabaseSync('/var/lib/ocw-supervised/supervisor.db', { readOnly: true });
            try {
              frame.mode = db.prepare('select value from broker_mode where id=?').get(id).value;
              frame.cancellation = fs.lstatSync(join(initial.root, 'cancelled'), { throwIfNoEntry: false })
                ? 'marked'
                : 'none';
              if (
                !isDeepStrictEqual(
                  {
                    ...releaseFrame(initial.enrollment, id, readSupervisedReleaseObservation(id)),
                    mode: frame.mode,
                    cancellation: frame.cancellation,
                  },
                  frame,
                )
              )
                deny();
            } finally {
              db.close();
            }
          }
          (request.op === 'read-terminal' ? validateTerminalResponse : validateReleaseResponse)(
            { protocol, id, nonce: request.nonce, frame },
            initial.enrollment,
            id,
            request.nonce,
            boot,
          );
        } else {
          const db = new DatabaseSync('/var/lib/ocw-supervised/supervisor.db', { readOnly: true });
          try {
            frame = reservationSnapshot(db, initial.enrollment, id, boot);
          } finally {
            db.close();
          }
        }
        const after = databaseCustody();
        endpoint(initial);
        if (request.op === 'read-reservation') cancellation(initial.root);
        if (
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          currentBoot() !== boot ||
          (request.op === 'read-reservation' && initial.enrollment.admission.expiresAt <= Date.now())
        )
          deny();
        const response = JSON.stringify({ protocol, id, nonce: request.nonce, frame }) + '\n';
        if (Buffer.byteLength(response) > 16384) deny();
        answered = true;
        client.end(response);
      } catch {
        reject();
      }
    });
  });
  server.maxConnections = 4;
  await publishProtectedSocket(server, join(initial.root, 'observer/reservation.sock'), {
    uid: 0,
    gid: initial.enrollment.witnessReadGid,
    validateDirectory: () => endpoint(initial, false),
  });
  return {
    close() {
      for (const client of clients) client.destroy();
      server.close();
    },
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [op, id, ...extra] = process.argv.slice(2);
    if (extra.length || !['serve', 'read', 'read-release'].includes(op)) deny();
    if (op !== 'serve')
      console.log(
        JSON.stringify(
          await (op === 'read-release' ? createSupervisedReleaseReader : createSupervisedReservationReader)(id)(),
        ),
      );
    else {
      const observer = await serveReservationObserver(id);
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => observer.close());
    }
  } catch {
    console.error('Наблюдение root reservation удержано');
    process.exitCode = 1;
  }
}
