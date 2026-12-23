import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
const deny = () => {
  throw Error('Публикация защищённого сокета удержана');
};
// Только внутренний helper: путь и custody задаются проверенным enrollment, не сообщением клиента.
export async function publishProtectedSocket(server, path, { uid, gid, validateDirectory }) {
  const directory = dirname(path);
  const checkDirectory = () => {
    validateDirectory();
    const st = fs.lstatSync(directory);
    if (!st.isDirectory() || st.uid !== uid || st.gid !== gid || (st.mode & 0o7777) !== 0o750) deny();
  };
  const checkSocket = () => {
    const st = fs.lstatSync(path);
    if (!st.isSocket() || st.uid !== uid || st.gid !== gid || (st.mode & 0o7777) !== 0o660 || st.nlink !== 1) deny();
    return st;
  };
  if (process.getuid() !== uid || !Number.isSafeInteger(gid) || gid < 1) deny();
  checkDirectory();
  if (fs.lstatSync(path, { throwIfNoEntry: false })) deny();
  const stage = join(directory, '.u-' + randomBytes(8).toString('hex') + '.sock');
  if (Buffer.byteLength(stage) >= 108) deny();
  let own,
    published = false;
  const cleanup = () => {
    if (!published || !own) return;
    const current = fs.lstatSync(path, { throwIfNoEntry: false });
    if (current?.dev === own.dev && current?.ino === own.ino) fs.unlinkSync(path);
  };
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: stage, backlog: 4 }, resolve);
    });
    fs.chownSync(stage, uid, gid);
    fs.chmodSync(stage, 0o660);
    checkDirectory();
    own = fs.lstatSync(stage);
    if (!own.isSocket() || own.nlink !== 1 || own.uid !== uid || own.gid !== gid || (own.mode & 0o7777) !== 0o660)
      deny();
    fs.linkSync(stage, path);
    published = true;
    fs.unlinkSync(stage);
    checkDirectory();
    const final = checkSocket();
    if (final.dev !== own.dev || final.ino !== own.ino) deny();
  } catch (error) {
    server.close();
    cleanup();
    throw error;
  }
  // libuv знает только удалённое staging-имя; чужая замена final не удаляется при закрытии.
  server.once('close', cleanup);
  return Object.freeze({ dev: own.dev, ino: own.ino });
}
