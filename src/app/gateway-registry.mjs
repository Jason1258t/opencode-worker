import { constants, lstatSync, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateGatewayRegistry } from '../providers/index.mjs';

export const GATEWAY_REGISTRY_PATH = '/etc/ocw/gateway-registry.json';
const reject = () => {
  throw Error('Protected gateway registry unavailable');
};

/** Read the root-authored inventory. A valid file alone never grants dispatch authority. */
export function readProtectedGatewayRegistry() {
  for (const dir of ['/', '/etc', '/etc/ocw']) {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022) !== 0) reject();
  }
  const fd = openSync(GATEWAY_REGISTRY_PATH, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.uid !== 0 ||
      st.nlink !== 1 ||
      (st.mode & 0o7777) !== 0o444 ||
      st.size < 1 ||
      st.size > 1048576
    )
      reject();
    const raw = Buffer.alloc(st.size + 1);
    if (readSync(fd, raw) !== st.size) reject();
    const bytes = raw.subarray(0, st.size);
    const registry = validateGatewayRegistry(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    return { registry, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    closeSync(fd);
  }
}
