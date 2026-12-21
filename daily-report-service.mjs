import { spawnSync } from 'node:child_process';
import { constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DailyReportPublisher, previousCivilDate } from './daily-report-publisher.mjs';
import { DAILY_INPUT, readDailyInput } from './daily-report-input.mjs';

const PATH = '/dev/daily-reports';
const AUTH = 'x-tfc-daily-report-authorization';
const TOKEN = /^tfc_daily_[a-f0-9]{12}_[A-Za-z0-9_-]{43}$/;
const MAX_RESPONSE = 128 * 1024;
const MAX_BODY = 64 * 1024;

function originUrl(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.username || url.password || origin !== url.origin)
    throw new TypeError('Expected exact HTTPS Pack origin');
  return new URL(PATH, url);
}

function decodeDelay(header, now) {
  if (typeof header !== 'string') return undefined;
  if (/^\d{1,8}$/.test(header)) return 1000 * Number(header);
  if (!/^[A-Za-z]{3}, /.test(header)) return undefined;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

async function boundedJSON(response) {
  if (!response.body) return null;
  const stream = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE) return null;
      chunks.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return null;
    }
  } finally {
    stream.cancel().catch(() => {});
  }
}

export function createDailyReportTransport({ origin, credential, fetcher = fetch, now = Date.now }) {
  const endpoint = originUrl(origin);
  if (!TOKEN.test(credential)) throw new TypeError('Missing or invalid scoped daily credential');
  return async ({ method, path, body, redirect, signal }) => {
    if (
      method !== 'POST' ||
      path !== PATH ||
      redirect !== 'error' ||
      typeof body !== 'string' ||
      Buffer.byteLength(body) > MAX_BODY ||
      !signal
    )
      throw new TypeError('Invalid daily delivery request');
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers: { [AUTH]: `Bearer ${credential}`, 'content-type': 'application/json' },
      redirect: 'error',
      body,
      signal,
    });
    const retryAfterMs = decodeDelay(response.headers.get('retry-after'), now());
    if (response.status !== 200 && response.status !== 201) {
      response.body?.cancel().catch(() => {});
      return { status: response.status, retryAfterMs };
    }
    return { status: response.status, body: await boundedJSON(response), retryAfterMs };
  };
}

// В копии systemd групповые биты могут задавать маску ACL. Проверяем тот же открытый файл.
function privateCredential(fd, stat) {
  if ((stat.mode & 0o077) === 0) return true;
  if (process.platform !== 'linux' || stat.uid !== 0 || stat.gid !== 0 || (stat.mode & 0o7777) !== 0o440) return false;
  const uid = process.getuid();
  if (!uid) return false;
  const result = spawnSync('/usr/bin/getfacl', ['-cnE', '--', '/proc/self/fd/3'], {
    stdio: ['ignore', 'pipe', 'ignore', fd],
    env: { LC_ALL: 'C' },
    encoding: 'utf8',
    timeout: 2000,
    maxBuffer: 4096,
  });
  return (
    result.status === 0 && result.stdout.trim() === `user::r--\nuser:${uid}:r--\ngroup::---\nmask::r--\nother::---`
  );
}

function readCredential(directory) {
  if (!isAbsolute(directory ?? '')) throw new Error('systemd credentials directory required');
  const fd = openSync(
    join(directory, 'pack-daily-reports'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateCredential(fd, stat) || stat.size < 10 || stat.size > 128)
      throw new Error('Invalid scoped credential file');
    const buf = Buffer.alloc(129);
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n !== stat.size) throw new Error('Invalid scoped credential size');
    return buf
      .subarray(0, n)
      .toString('ascii')
      .replace(/\r?\n$/, '');
  } finally {
    closeSync(fd);
  }
}

// Separate entrypoint only. Nothing here is loaded by the worker controller or runner.
export function isolatedPublisherIdentity(env, publisherUid) {
  const parseUid = (uid) => (/^[1-9]\d{0,8}$/.test(uid ?? '') ? Number(uid) : null);
  const exporterUid = parseUid(env.OCW_DAILY_EXPORTER_UID);
  const runnerUid = parseUid(env.OCW_DAILY_RUNNER_UID);
  if (
    !Number.isSafeInteger(publisherUid) ||
    publisherUid <= 0 ||
    !exporterUid ||
    !runnerUid ||
    publisherUid === exporterUid ||
    publisherUid === runnerUid ||
    exporterUid === runnerUid
  )
    throw new Error('Distinct publisher, exporter and runner UIDs required');
  return exporterUid;
}

export async function publishOnce(env = process.env) {
  if (env.OCW_DAILY_PUBLISH !== '1') return { state: 'disabled' };
  if (!isAbsolute(env.STATE_DIRECTORY ?? '') || (env.STATE_DIRECTORY ?? '').includes(':') || !env.OCW_DAILY_REPORT_TZ)
    throw new Error('Explicit isolated publisher state and time zone required');
  const exporterUid = isolatedPublisherIdentity(env, process.getuid?.());
  const firstDate = env.OCW_DAILY_FIRST_DATE;
  if (typeof firstDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(firstDate))
    throw new Error('First fully isolated civil date required');
  const firstInstant = new Date(firstDate + 'T00:00:00Z');
  if (!Number.isFinite(firstInstant.getTime()) || firstInstant.toISOString().slice(0, 10) !== firstDate)
    throw new Error('Invalid first fully isolated civil date');
  if (previousCivilDate(Date.now(), env.OCW_DAILY_REPORT_TZ) < firstDate)
    return { state: 'not-ready', reason: 'before-isolated-day' };
  const publisher = new DailyReportPublisher({
    enabled: true,
    dbPath: join(env.STATE_DIRECTORY, 'outbox.sqlite'),
    timeZone: env.OCW_DAILY_REPORT_TZ,
    readMetadata: (request) => readDailyInput(DAILY_INPUT, request, exporterUid),
    send: createDailyReportTransport({
      origin: env.OCW_PACK_REPORT_ORIGIN,
      credential: readCredential(env.CREDENTIALS_DIRECTORY),
    }),
  });
  try {
    return await publisher.tick();
  } finally {
    publisher.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    const { state, reason } = await publishOnce();
    console.log(JSON.stringify({ state, ...(reason && { reason }) }));
  } catch {
    // No errors/stacks/headers or bodies in service logs.
    console.error('daily-report-publisher: unavailable');
    process.exitCode = 1;
  }
}
