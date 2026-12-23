#!/usr/bin/env node
// Единственный entrypoint: SDK только для точного приватного stdio-контракта Worker.
import { setGlobalProxyFromEnv } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const original = fileURLToPath(new URL('./original/opencode', import.meta.url));
const args = process.argv.slice(2);
const expected = ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'];
if (JSON.stringify(args) === JSON.stringify(expected)) {
  const abort = new AbortController();
  let booting = false;
  const stop = () => {
    abort.abort();
    if (!booting) process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const password = process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD;
  if (!password) throw Error('Missing private stdio lease password');
  delete process.env.OPENCODE_PASSWORD;
  delete process.env.OPENCODE_SERVER_PASSWORD;
  if (process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy) {
    try {
      setGlobalProxyFromEnv();
    } catch {
      throw Error('Private stdio proxy configuration is invalid');
    }
  }
  const { runPersistentStdio } = await import('./bootstrap.mjs');
  if (!abort.signal.aborted) {
    booting = true;
    await runPersistentStdio(password, abort.signal);
  }
} else {
  const directory = fs.lstatSync(fileURLToPath(new URL('./original', import.meta.url)));
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw Error('Invalid original CLI directory');
  const leaf = fs.lstatSync(original);
  if (
    !leaf.isFile() ||
    leaf.isSymbolicLink() ||
    fs.realpathSync(original) === fs.realpathSync(fileURLToPath(import.meta.url))
  )
    throw Error('Invalid fixed original CLI leaf');
  const child = spawn(original, args, { stdio: 'inherit', env: process.env });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
  child.on('error', () => {
    process.exitCode = 127;
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else process.exitCode = code ?? 1;
  });
}
