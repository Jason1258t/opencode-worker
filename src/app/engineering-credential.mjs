import * as fs from 'node:fs';
import { join } from 'node:path';

const unitPattern = /^\/run\/credentials\/(ocw-engineering-[a-z-]+-[a-f0-9]{32}\.service)$/;
const deny = () => {
  throw Error('Engineering credential held');
};
const mode = (s) => s.mode & 0o7777;
const pos = (v) => Number.isSafeInteger(v) && v >= 0;

// The alternate 0440 mode is permitted only for systemd's kernel-backed
// native per-unit readonly credential mount. This is not a generic group-read
// exception. A matching path string alone is not evidence.
export function nativeCredentialMount({ base, directory, parent, file, fsType, mountinfo, cgroup, uid, gid, groups }) {
  const match = unitPattern.exec(base ?? '');
  if (
    !match ||
    !pos(uid) ||
    !pos(gid) ||
    !Array.isArray(groups) ||
    (uid !== 0 && (gid === 0 || groups.includes(0))) ||
    !directory?.isDirectory() ||
    directory.uid !== 0 ||
    directory.gid !== 0 ||
    mode(directory) !== 0o550 ||
    !parent?.isDirectory() ||
    parent.uid !== 0 ||
    parent.gid !== 0 ||
    mode(parent) !== 0o755 ||
    !file?.isFile() ||
    file.uid !== 0 ||
    file.gid !== 0 ||
    file.nlink !== 1 ||
    mode(file) !== 0o440 ||
    fsType !== 0x01021994 ||
    typeof mountinfo !== 'string' ||
    typeof cgroup !== 'string' ||
    cgroup.trim() !== '0::/system.slice/' + match[1]
  )
    return false;
  const rows = mountinfo
    .trim()
    .split('\n')
    .map((line) => line.split(' '))
    .filter((fields) => fields[4] === base);
  if (rows.length !== 1) return false;
  const fields = rows[0],
    dash = fields.indexOf('-'),
    options = new Set((fields[5] ?? '').split(','));
  const superOptions = new Set((fields[dash + 3] ?? '').split(','));
  return (
    fields[3] === '/' &&
    dash >= 6 &&
    fields[dash + 1] === 'tmpfs' &&
    ['ro', 'nosuid', 'nodev', 'noexec', 'nosymfollow'].every((flag) => options.has(flag)) &&
    !options.has('rw') &&
    // Native systemd can expose the same protected tmpfs via a readonly
    // bind mount over a writable superblock. The per-mount VFS ro above
    // is mandatory; an underlying superblock may remain rw only in the
    // observed native tmpfs bind layout (not a generic writable mount).
    ((fields[dash + 2] === 'none' && superOptions.has('ro') && !superOptions.has('rw')) ||
      (fields[dash + 2] === 'tmpfs' && superOptions.has('rw') && !superOptions.has('ro')))
  );
}
export function readEngineeringCredential(name, pathOnly = false) {
  const base = process.env.CREDENTIALS_DIRECTORY;
  if (!unitPattern.test(base ?? '') || !/^[a-z][a-z-]{0,62}$/.test(name)) deny();
  const path = join(base, name);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > 8192) deny();
    const uid = process.getuid();
    const privateMode = [0, uid].includes(st.uid) && [0o400, 0o600].includes(mode(st));
    if (!privateMode) {
      // Read kernel namespace metadata, never infer from file owner/name alone.
      if (
        process.platform !== 'linux' ||
        fs.realpathSync(base) !== base ||
        !nativeCredentialMount({
          base,
          directory: fs.lstatSync(base),
          parent: fs.lstatSync('/run/credentials'),
          file: st,
          fsType: fs.statfsSync(base).type,
          mountinfo: fs.readFileSync('/proc/self/mountinfo', 'utf8'),
          cgroup: fs.readFileSync('/proc/self/cgroup', 'utf8'),
          uid,
          gid: process.getgid(),
          groups: process.getgroups(),
        })
      )
        deny();
    }
    return pathOnly ? path : fs.readFileSync(fd, 'utf8').trim();
  } finally {
    fs.closeSync(fd);
  }
}
