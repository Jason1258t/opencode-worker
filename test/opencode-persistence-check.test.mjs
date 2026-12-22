import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectTree } from '../tools/opencode-persistence/check.mjs';
test('oversized sparse artifact отклоняется stat preflight до open/read/hash', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persistence-size-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'oversized');
  const fd = fs.openSync(file, 'w');
  fs.ftruncateSync(fd, 1024 ** 3 + 1);
  fs.closeSync(fd);
  const open = t.mock.method(fs, 'openSync', () => assert.fail('Содержимое не должно открываться'));
  assert.throws(() => inspectTree(root), /1 GiB/);
  assert.equal(open.mock.callCount(), 0);
});
test('stream manifest сохраняет внутренние symlink и замечает изменение байтов', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persistence-stream-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'data'), 'first');
  fs.symlinkSync('data', path.join(root, 'link'));
  const first = inspectTree(root);
  assert.equal(first.bytes, 5);
  assert.equal(first.files, 1);
  fs.writeFileSync(path.join(root, 'data'), 'other');
  assert.notEqual(inspectTree(root).sha256, first.sha256);
});
