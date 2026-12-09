import fs from 'node:fs';
import path from 'node:path';

/** Root читает только обычные файлы в закреплённом HOME; Linux проверяет уже открытый fd против гонки ссылок. */
export function readWorkerFile(file, workerHome) {
  const base = path.resolve(workerHome);
  if (fs.realpathSync(base) !== base || !fs.lstatSync(base).isDirectory())
    throw new Error('HOME worker должен быть обычным каталогом без перенаправления');
  const inside = (value) => value.startsWith(base + path.sep);
  if (!inside(path.resolve(file)) || !inside(fs.realpathSync(file)) || !fs.lstatSync(file).isFile())
    throw new Error('Файл настроек должен быть обычным файлом внутри HOME worker');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile() || (process.platform === 'linux' && !inside(fs.realpathSync(`/proc/self/fd/${fd}`))))
      throw new Error('Файл настроек вышел за пределы HOME worker');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function readWorkerJson(file, label, workerHome) {
  let raw;
  try {
    raw = readWorkerFile(file, workerHome);
  } catch {
    throw new Error(`Не удалось безопасно прочитать ${label} внутри HOME worker`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Неверный JSON в ${label}`);
  }
}
