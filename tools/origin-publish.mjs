import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { validateOriginPublishStaging } from '../src/common/post-audit-origin.mjs';
import { rootMigrationDirectory } from '../src/common/engineering-migration.mjs';
function syncDir(dir) {
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
// Exclusive same-mount publication. ProtectSystem mounts public and private
// paths separately even when their underlying filesystem is the same.
export function publishOrigin(path, value, gid = null) {
  const parent = dirname(path);
  let stage = parent;
  if (gid !== null) {
    if (process.getuid() !== 0) throw Error('origin-policy-held');
    rootMigrationDirectory(parent);
    stage = join(parent, '.publish');
    try {
      mkdirSync(stage, { mode: 0o700 });
      syncDir(parent);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    validateOriginPublishStaging(stage);
  }
  const temp = join(stage, '.origin-' + randomUUID());
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(value));
      if (gid !== null) {
        fchownSync(fd, 0, gid);
        fchmodSync(fd, 0o440);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(temp, path);
    syncDir(parent);
  } finally {
    unlinkSync(temp);
    syncDir(stage);
  }
}
