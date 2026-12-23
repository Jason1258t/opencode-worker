import * as fs from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeOnce } from './supervised-broker.mjs';
const fail = () => {
  throw Error('Authority receipt удержана');
};
const exact = (v, keys) =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join();
export const decode = (b) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
export function validateAuthorityClientConfig(config) {
  if (
    !exact(config, ['schema', 'token']) ||
    config.schema !== 1 ||
    typeof config.token !== 'string' ||
    config.token.length !== 48 ||
    !/^ocwu_[A-Za-z0-9_-]{43}$/.test(config.token)
  )
    fail();
  return { schema: 1, token: config.token };
}
export function readOwned(path, mode, max) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== mode || st.size > max) fail();
    const bytes = Buffer.alloc(max + 1);
    const n = fs.readSync(fd, bytes);
    if (n !== st.size) fail();
    return bytes.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}
export function directory(path, mode, gid) {
  const st = fs.lstatSync(path);
  if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o7777) !== mode || (gid !== undefined && st.gid !== gid)) fail();
}
function syncDir(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export function publish(dir, name, value, mode) {
  try {
    writeOnce(dir, name, value, mode);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!isDeepStrictEqual(decode(readOwned(join(dir, name), mode, 16384)), value)) fail();
    syncDir(dir);
  }
  if (!isDeepStrictEqual(decode(readOwned(join(dir, name), mode, 16384)), value)) fail();
}
export function queryAuthority(e, token, ca, kind = 'consumed', completionId) {
  return new Promise((resolve, reject) => {
    if (!['consumed', 'stopped', 'terminal', 'unused', 'never-admitted'].includes(kind))
      return reject(Error('Вид authority удержан'));
    const body = Buffer.from(
      JSON.stringify(
        kind === 'consumed' ? { schema: 1, request: e.request } : { schema: 1, kind, request: e.request, completionId },
      ),
    );
    if (body.length > 16384) return reject(Error('Запрос authority слишком велик'));
    const url = new URL(
      '/task-authority/v1/tasks/' +
        encodeURIComponent(e.ref) +
        (kind === 'consumed' ? '/verified-consume-receipt' : '/verified-closure-receipt'),
      e.taskServiceOrigin,
    );
    const request = https.request(
      url,
      {
        method: 'POST',
        agent: false,
        rejectUnauthorized: true,
        ...(ca ? { ca } : {}),
        headers: {
          'X-OCW-Task-Authority': 'Bearer ' + token,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
        },
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.destroy();
          return reject(Error('Authority receipt удержана'));
        }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > 16384) {
            response.destroy();
            reject(Error('Authority response слишком велика'));
          } else chunks.push(chunk);
        });
        response.on('error', () => reject(Error('Authority response удержана')));
        response.on('end', () => {
          try {
            resolve(decode(Buffer.concat(chunks)));
          } catch {
            reject(Error('Authority response удержана'));
          }
        });
      },
    );
    const timer = setTimeout(() => request.destroy(Error('Authority deadline')), 5000);
    request.once('close', () => clearTimeout(timer));
    request.on('error', () => reject(Error('Authority transport удержан')));
    request.end(body);
  });
}
