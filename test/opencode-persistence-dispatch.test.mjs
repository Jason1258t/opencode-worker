import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';

test('канонический dispatcher передаёт аргументы без SDK и не принимает env original override', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persistent-dispatch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(
    new URL('../tools/opencode-persistence/opencode.mjs', import.meta.url),
    path.join(root, 'opencode.mjs'),
  );
  fs.mkdirSync(path.join(root, 'original'));
  fs.writeFileSync(path.join(root, 'original/opencode'), '#!/bin/sh\nprintf "<%s>\\n" "$@"\n', { mode: 0o755 });
  const output = execFileSync(process.execPath, [path.join(root, 'opencode.mjs'), '--version', 'a b', '$(false)'], {
    encoding: 'utf8',
    env: { ...process.env, OPENCODE_ORIGINAL: '/forbidden/override' },
  });
  assert.equal(output, '<--version>\n<a b>\n<$(false)>\n');
  fs.unlinkSync(path.join(root, 'original/opencode'));
  fs.symlinkSync(path.join(root, 'opencode.mjs'), path.join(root, 'original/opencode'));
  assert.throws(() =>
    execFileSync(process.execPath, [path.join(root, 'opencode.mjs'), '--version'], { stdio: 'pipe' }),
  );
});

test('ранний SIGTERM во время dynamic SDK import не начинает server', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persistent-early-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(
    new URL('../tools/opencode-persistence/opencode.mjs', import.meta.url),
    path.join(root, 'opencode.mjs'),
  );
  fs.writeFileSync(
    path.join(root, 'bootstrap.mjs'),
    'await new Promise(r=>setTimeout(r,10000)); export function runPersistentStdio(){throw Error("Must not start")}',
  );
  const child = spawn(
    process.execPath,
    [path.join(root, 'opencode.mjs'), 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
    {
      env: { ...process.env, OPENCODE_PASSWORD: 'fixture-only-lease' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  try {
    const exited = once(child, 'exit');
    await new Promise((resolve) => setTimeout(resolve, 200));
    child.kill('SIGTERM');
    const [code, signal] = await exited;
    assert.ok(code === 0 || signal === 'SIGTERM');
    assert.notEqual(signal, 'SIGKILL');
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});
