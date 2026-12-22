import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

const fixtures = Object.freeze({
  'freellmapi-mobile': [390, 844],
  'freellmapi-mobile-loading': [390, 844],
  'worker-dashboard': [1440, 900],
  'freellmapi-auth-emulator': [1440, 1200],
});
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
const iend = Buffer.from('0000000049454e44ae426082', 'hex');
const maxPng = 1024 * 1024;
const maxBody = Math.ceil(maxPng / 3) * 4 + 1024;
const hex = /^[a-f0-9]{64}$/;
export const queueUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const socketPath = '/run/ocw-screenshot/capture.sock';

/** Protected, explicitly approved resource envelope for exact screenshot attempts only. */
export function validateScreenshotCanaryLimits(value) {
  if (value === undefined || value === null) return null;
  const within = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
  if (
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'memoryMiB,runtimeSeconds,swapMiB' ||
    !within(value.runtimeSeconds, 1, 300) ||
    !within(value.memoryMiB, 256, 4096) ||
    !within(value.swapMiB, 0, 1024)
  )
    throw new Error('trustedScreenshotCanary: runtimeSeconds 1–300, memoryMiB 256–4096, swapMiB 0–1024');
  return Object.freeze({ ...value });
}

export function validateScreenshotApproval(value, projects) {
  if (value === undefined || value === null) return null;
  if (
    !value ||
    Object.keys(value).sort().join(',') !==
      'attempt,devId,expiresAt,fixtureId,generation,manifestSha256,project,queueId' ||
    !Object.hasOwn(projects, value.project) ||
    !queueUuid.test(value.queueId) ||
    !positive(value.devId) ||
    !positive(value.generation) ||
    !positive(value.attempt) ||
    !positive(value.expiresAt) ||
    !Object.hasOwn(fixtures, value.fixtureId) ||
    !hex.test(value.manifestSha256)
  )
    throw new Error('trustedScreenshot: требуется точное разрешение проекта, записи очереди и попытки');
  return value;
}

export function validateScreenshotAccess(value, projects) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 100)
    throw new Error('trustedScreenshotAccess: ожидается список из не более 100 разрешений');
  const seen = new Set();
  return value.map((rule) => {
    if (
      !rule ||
      typeof rule !== 'object' ||
      Array.isArray(rule) ||
      Object.keys(rule).sort().join(',') !== 'devId,fixtureId,manifestSha256,project' ||
      typeof rule.project !== 'string' ||
      !Object.hasOwn(projects, rule.project) ||
      !positive(rule.devId) ||
      typeof rule.fixtureId !== 'string' ||
      !Object.hasOwn(fixtures, rule.fixtureId) ||
      typeof rule.manifestSha256 !== 'string' ||
      !hex.test(rule.manifestSha256)
    )
      throw new Error(
        'trustedScreenshotAccess: требуется проект, номер задачи, фиксированный fixture и SHA-256 манифеста',
      );
    const key = JSON.stringify([rule.project, rule.devId]);
    if (seen.has(key)) throw new Error('trustedScreenshotAccess: повтор разрешения для проекта и задачи');
    seen.add(key);
    return Object.freeze({ ...rule });
  });
}

function pack({ requestId, fixtureId, manifestSha256 }, data) {
  const keys = 'fixtureId,height,manifestSha256,pngBase64,pngSha256,requestId,version,width';
  if (
    !data ||
    Object.keys(data).sort().join(',') !== keys ||
    data.version !== 1 ||
    data.requestId !== requestId ||
    data.fixtureId !== fixtureId ||
    data.manifestSha256 !== manifestSha256 ||
    !hex.test(data.pngSha256) ||
    typeof data.pngBase64 !== 'string' ||
    data.pngBase64.length > maxBody
  )
    throw new Error('invalid-receipt');
  const bytes = Buffer.from(data.pngBase64, 'base64');
  const [width, height] = fixtures[fixtureId];
  if (
    bytes.length < 57 ||
    !bytes.subarray(-iend.length).equals(iend) ||
    bytes.length > maxPng ||
    bytes.toString('base64') !== data.pngBase64 ||
    !bytes.subarray(0, 8).equals(signature) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    bytes.readUInt32BE(16) !== width ||
    bytes.readUInt32BE(20) !== height ||
    data.width !== width ||
    data.height !== height ||
    sha(bytes) !== data.pngSha256
  )
    throw new Error('invalid-png');
  const { pngBase64: _, ...receipt } = data;
  return { receipt, bytes };
}

export function requestTrustedScreenshot(payload, { socket = socketPath, signal } = {}) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: socket,
        path: '/v1/capture',
        method: 'POST',
        agent: false,
        signal,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        const length = Number(res.headers['content-length']);
        if (
          res.statusCode !== 200 ||
          res.headers['content-type'] !== 'application/json' ||
          !positive(length) ||
          length > maxBody ||
          res.headers['transfer-encoding'] ||
          res.headers['content-encoding']
        ) {
          res.destroy();
          reject(new Error('capture-service-response'));
          return;
        }
        let n = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          n += chunk.length;
          if (n > length) res.destroy(new Error('capture-service-response'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            if (n !== length) throw new Error('capture-service-response');
            resolve(pack(payload, JSON.parse(Buffer.concat(chunks).toString('utf8'))));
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

export class TrustedScreenshot {
  constructor(db, approval, { access = [], capture = requestTrustedScreenshot, now = Date.now } = {}) {
    this.db = db;
    this.approval = approval;
    this.access = access;
    this.capture = capture;
    this.now = now;
    db.exec(`CREATE TABLE IF NOT EXISTS trusted_ui_capture (
      queue_id TEXT NOT NULL, attempt INTEGER NOT NULL, request_id TEXT NOT NULL UNIQUE,
      binding TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','unavailable','captured')),
      receipt TEXT, png BLOB, PRIMARY KEY(queue_id, attempt));`);
  }

  get(queueId, attempt) {
    return this.db.prepare('SELECT * FROM trusted_ui_capture WHERE queue_id = ? AND attempt = ?').get(queueId, attempt);
  }

  approvalFor(task, attempt) {
    if (
      typeof task.id !== 'string' ||
      !queueUuid.test(task.id) ||
      !positive(task.devId) ||
      !positive(task.queueGeneration) ||
      !positive(attempt.number)
    )
      return null;
    const oneShot = this.approval;
    const legacy =
      oneShot &&
      oneShot.project === task.project &&
      oneShot.queueId === task.id &&
      oneShot.devId === task.devId &&
      oneShot.generation === task.queueGeneration &&
      oneShot.attempt === attempt.number;
    const approval = legacy
      ? oneShot
      : this.access.find((rule) => rule.project === task.project && rule.devId === task.devId);
    if (!approval) return null;
    if (legacy && (approval.expiresAt <= this.now() || approval.expiresAt - this.now() > 86400000)) return null;
    return approval;
  }

  async attach(task, attempt) {
    const approval = this.approvalFor(task, attempt);
    if (!approval) return null;
    const legacy = approval === this.approval;
    const binding = JSON.stringify([
      approval.project,
      approval.devId,
      task.queueGeneration,
      approval.fixtureId,
      approval.manifestSha256,
    ]);
    const existing = this.get(task.id, attempt.number);
    if (existing)
      return existing.binding !== binding
        ? null
        : existing.status === 'captured'
          ? { status: 'captured', ...JSON.parse(existing.receipt) }
          : { status: 'unavailable' }; // On restart pending is uncertain; never resend.
    // Эмуляторы запускаются с нуля в отдельной сетевой среде на каждый снимок.
    const timeout = approval.fixtureId === 'freellmapi-auth-emulator' ? 80_000 : 20_000;
    const ms = legacy ? approval.expiresAt - this.now() : timeout;
    if (ms <= 0 || ms > 86_400_000) return null; // Only short-lived, explicitly approved captures.
    const requestId = randomUUID();
    const started = this.db
      .prepare(
        `INSERT INTO trusted_ui_capture
      (queue_id,attempt,request_id,binding,status)
      VALUES (?, ?, ?, ?, 'pending') ON CONFLICT(queue_id, attempt) DO NOTHING`,
      )
      .run(task.id, attempt.number, requestId, binding);
    if (!started.changes) return { status: 'unavailable' };
    const payload = { version: 1, requestId, fixtureId: approval.fixtureId, manifestSha256: approval.manifestSha256 };
    try {
      const captured = await this.capture(payload, { signal: AbortSignal.timeout(Math.min(ms, timeout)) });
      if (legacy && this.now() >= approval.expiresAt) throw new Error('expired-receipt');
      this.db
        .prepare(
          `UPDATE trusted_ui_capture SET status='captured', receipt=?, png=?
        WHERE queue_id=? AND attempt=? AND request_id=? AND status='pending'`,
        )
        .run(JSON.stringify(captured.receipt), captured.bytes, task.id, attempt.number, requestId);
      return { status: 'captured', ...captured.receipt };
    } catch {
      this.db
        .prepare(
          `UPDATE trusted_ui_capture SET status='unavailable'
        WHERE queue_id=? AND attempt=? AND request_id=? AND status='pending'`,
        )
        .run(task.id, attempt.number, requestId);
      return { status: 'unavailable' };
    }
  }

  png(queueId, attempt) {
    const row = this.get(queueId, attempt);
    if (row?.status !== 'captured' || !row.png) return null;
    const bytes = Buffer.from(row.png);
    return sha(bytes) === JSON.parse(row.receipt).pngSha256 ? bytes : null;
  }
}
