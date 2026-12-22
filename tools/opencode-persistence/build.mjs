// Сборка отдельного проверяемого компонента; не установщик production.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inspectPackage } from './check.mjs';
const source = path.dirname(fileURLToPath(import.meta.url));
assert.equal(process.platform, 'linux');
assert.equal(process.arch, 'x64');
assert.equal(process.versions.node, '24.22.3');
const output = path.resolve(process.argv[2] ?? '');
assert.ok(process.argv[2] && !fs.existsSync(output), 'Нужен новый каталог сборки');
assert.ok(
  fs.statfsSync(path.dirname(output)).bavail * fs.statfsSync(path.dirname(output)).bsize >= 3 * 1024 ** 3,
  'Нужно 3 GiB свободного места',
);
fs.mkdirSync(output, { mode: 0o700 });
for (const name of ['package.json', 'package-lock.json', 'opencode.mjs', 'bootstrap.mjs', 'release.json', 'check.mjs'])
  fs.copyFileSync(path.join(source, name), path.join(output, name));
execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
  cwd: output,
  stdio: 'inherit',
  timeout: 600000,
});
const release = JSON.parse(fs.readFileSync(path.join(output, 'release.json')));
const response = await fetch(release.linuxX64.url, { redirect: 'error', signal: AbortSignal.timeout(120000) });
assert.equal(response.status, 200);
const chunks = [];
let archiveBytes = 0;
for await (const chunk of response.body) {
  archiveBytes += chunk.length;
  assert.ok(archiveBytes <= 150 * 1024 ** 2);
  chunks.push(Buffer.from(chunk));
}
const archive = Buffer.concat(chunks, archiveBytes);
assert.equal('sha512-' + createHash('sha512').update(archive).digest('base64'), release.linuxX64.integrity);
const binary = execFileSync('tar', ['-xzOf', '-', 'package/bin/opencode'], {
  input: archive,
  maxBuffer: 300 * 1024 ** 2,
});
assert.equal(createHash('sha256').update(binary).digest('hex'), release.linuxX64.binarySha256);
fs.mkdirSync(path.join(output, 'original'));
fs.writeFileSync(path.join(output, 'original/opencode'), binary, { mode: 0o755 });
fs.chmodSync(path.join(output, 'opencode.mjs'), 0o755);
const metadata = inspectPackage(output);
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(metadata, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ output, ...metadata }));
