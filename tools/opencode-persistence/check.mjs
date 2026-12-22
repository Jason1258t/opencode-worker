// Целостность platform-specific артефакта; не меняет конфиг и ничего не устанавливает.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const maxBytes = 1024 ** 3;
const maxEntries = 50000;
function streamFile(file, consume, limit = maxBytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    assert.ok(before.isFile() && before.size <= limit, 'Файл превышает лимит');
    const buffer = Buffer.alloc(65536);
    let total = 0,
      size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      total += size;
      assert.ok(total <= limit && total <= before.size, 'Размер файла изменился');
      consume(buffer.subarray(0, size));
    }
    const after = fs.fstatSync(fd);
    assert.ok(
      total === before.size && after.size === before.size && after.mtimeMs === before.mtimeMs,
      'Файл изменился',
    );
  } finally {
    fs.closeSync(fd);
  }
}
function readJson(file) {
  const chunks = [];
  streamFile(file, (chunk) => chunks.push(Buffer.from(chunk)), 4 * 1024 ** 2);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
export function inspectTree(root) {
  root = fs.realpathSync(root);
  let bytes = 0,
    files = 0,
    entries = 0;
  const records = [];
  const visit = (dir) => {
    const handle = fs.opendirSync(dir);
    try {
      let entry;
      while ((entry = handle.readSync())) {
        assert.ok(++entries <= maxEntries, 'Слишком много объектов');
        const file = path.join(dir, entry.name),
          relative = path.relative(root, file);
        if (relative === 'manifest.json') continue;
        const stat = fs.lstatSync(file);
        if (stat.isDirectory()) visit(file);
        else if (stat.isSymbolicLink()) {
          assert.ok(fs.realpathSync(file).startsWith(root + path.sep), 'Внешняя ссылка в пакете');
          records.push({ file, relative, link: fs.readlinkSync(file) });
        } else {
          assert.ok(stat.isFile());
          files++;
          bytes += stat.size;
          assert.ok(bytes <= maxBytes, 'Компонент превышает 1 GiB');
          records.push({ file, relative, mode: stat.mode & 0o777, size: stat.size });
        }
      }
    } finally {
      handle.closeSync();
    }
  };
  // Полный bounded stat preflight до чтения содержимого любого файла.
  visit(root);
  const hash = createHash('sha256');
  for (const record of records.sort((a, b) => a.relative.localeCompare(b.relative, 'en'))) {
    if (record.link !== undefined) hash.update(record.relative + '\0link\0' + record.link + '\0');
    else {
      hash.update(record.relative + '\0' + record.mode + '\0' + record.size + '\0');
      streamFile(record.file, (chunk) => hash.update(chunk), record.size);
    }
  }
  return { files, bytes, sha256: hash.digest('hex') };
}
export function inspectPackage(root) {
  const tree = inspectTree(root);
  const release = readJson(path.join(root, 'release.json'));
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  const original = path.join(root, 'original/opencode');
  assert.ok(fs.lstatSync(original).isFile() && !fs.lstatSync(original).isSymbolicLink());
  const originalHash = createHash('sha256');
  streamFile(original, (chunk) => originalHash.update(chunk));
  assert.equal(originalHash.digest('hex'), release.linuxX64.binarySha256);
  const lock = readJson(path.join(root, 'package-lock.json'));
  assert.equal(lock.packages['node_modules/@opencode/server'].integrity, release.sdkIntegrity);
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (/^node_modules\/@opencode\/[^/]+$/.test(name)) {
      assert.equal(entry.version, release.version);
      assert.equal(readJson(path.join(root, name, 'package.json')).version, release.version);
    }
  }
  return {
    version: release.version,
    os: process.platform,
    arch: process.arch,
    node: process.version,
    ...tree,
    originalSha256: release.linuxX64.binarySha256,
  };
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fs.realpathSync(process.argv[2]);
  const actual = inspectPackage(root),
    expected = readJson(path.join(root, 'manifest.json'));
  assert.deepEqual(actual, expected);
  console.log(JSON.stringify(actual));
}
