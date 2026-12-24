// Статическая проверка дистрибутива воркера перед установкой:
//  1. обязательные файлы на месте (serve.mjs, package.json, protected-paths.json, …);
//  2. синтаксис всех *.mjs (node --check) и *.sh (bash -n);
//  3. файлы дистрибутива не содержат деструктивных операций над защищёнными путями
//     из protected-paths.json (та же логика, что у protected-paths.mjs, но по тексту файлов).
// Это страховка от ошибки в выпуске, а не граница безопасности.
//
//   node check-distribution.mjs <каталог дистрибутива> [--install-prefix /opt/opencode-worker]
//
// Код выхода 0 — проверка пройдена; 1 — есть нарушения (список в stdout).
// Относительные protected-пути (репозитория) в проверке не участвуют: в дистрибутиве
// нет корня репозитория, поэтому они пропускаются с пометкой. *.md — только предупреждения.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const distDir = args[0];
if (!distDir) {
  console.error('Использование: node check-distribution.mjs <каталог дистрибутива> [--install-prefix DIR]');
  process.exit(2);
}
const prefixIndex = args.indexOf('--install-prefix');
const installPrefix = prefixIndex !== -1 ? path.normalize(args[prefixIndex + 1]) : '/opt/opencode-worker';
if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
  console.error(`Каталог дистрибутива не найден: ${distDir}`);
  process.exit(2);
}

const REQUIRED = [
  'serve.mjs',
  'ocw.mjs',
  'worker.mjs',
  'package.json',
  'protected-paths.json',
  'protected-paths.mjs',
  'scheduler.mjs',
  'version.mjs',
  'update.sh',
  'setup-tools.sh',
  'self-update.sh',
  'updater.mjs',
  'worker-files.mjs',
  'update-pause.mjs',
  'updater-client.mjs',
  'updater-install.sh',
  'tools.json',
  'copy-runtime-domains.sh',
  'src/common/index.mjs',
  'src/common/pool-membership.mjs',
  'src/common/post-audit-origin.mjs',
  'tools/queue-origin-ledger.mjs',
  'tools/queue-pre-registration-retire.mjs',
  'src/storage/index.mjs',
  'src/storage/pool-membership.mjs',
  'src/app/dynamic-pool-policy.mjs',
  'tools/engineering-pool-transition.mjs',
  'tools/engineering-lifecycle.mjs',
  'tools/nvidia-route-probe.mjs',
  'src/common/engineering-scope.mjs',
  'src/common/engineering-artifact.mjs',
  'src/common/engineering-route.mjs',
  'src/delivery/index.mjs',
  'src/delivery/trusted-engineering-effect.mjs',
  'src/delivery/trusted-engineering-git.mjs',
  'src/app/engineering-delivery.mjs',
  'src/app/engineering-test-runner.mjs',
  'src/providers/index.mjs',
  'src/tasks/index.mjs',
  'src/app/gateway-registry.mjs',
  'src/app/engineering-candidate.mjs',
  'src/app/engineering-provisioner.mjs',
  'src/app/engineering-native-layout.mjs',
  'src/app/engineering-registration.mjs',
  'deploy/engineering-provisioner/ocw-engineering-provisioner.service',
  'deploy/engineering-provisioner/ocw-engineering-provisioner-preflight.service',
  'deploy/engineering-provisioner/ocw-engineering-provisioner.timer',
  'deploy/engineering-provisioner/ocw-engineering-lifecycle.service',
  'deploy/engineering-provisioner/ocw-engineering-lifecycle@.service',
  'deploy/engineering-provisioner/ocw-engineering-lifecycle.timer',
  'deploy/engineering-provisioner/ocw-nvidia-route-probe.service',
];
// Root-установщик запускается владельцем вручную, а не воркером; его обращения к системным
// путям — часть штатной установки, поэтому из деструктивного скана он исключён (bash -n всё равно проверяется).
const SCAN_EXCLUDE = new Set(['install.sh', 'updater-install.sh', 'protected-paths.json', 'check-distribution.mjs']);

const problems = [];
const warnings = [];

// ---------- обязательные файлы ----------
for (const name of REQUIRED) {
  if (!fs.existsSync(path.join(distDir, name))) problems.push(`нет обязательного файла: ${name}`);
}

// ---------- protected-пути ----------
function loadAbsoluteProtectedPaths(jsonPath) {
  const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const abs = [];
  let skippedRelative = 0;
  for (const entry of raw.paths ?? []) {
    if (typeof entry?.path !== 'string') continue;
    if (!path.isAbsolute(entry.path)) {
      skippedRelative++;
      continue;
    }
    const normalized = path.normalize(entry.path).replace(/\/+$/, '');
    if (normalized === installPrefix || normalized.startsWith(installPrefix + path.sep)) continue; // каталог установки — цель обновления
    abs.push({ path: normalized, reason: entry.reason ?? 'защищённый путь' });
  }
  return { abs, skippedRelative };
}

let protectedAbs = [];
const protectedJson = path.join(distDir, 'protected-paths.json');
if (fs.existsSync(protectedJson)) {
  try {
    const { abs, skippedRelative } = loadAbsoluteProtectedPaths(protectedJson);
    protectedAbs = abs;
    if (skippedRelative > 0)
      warnings.push(
        `относительные protected-пути пропущены (${skippedRelative}): в дистрибутиве нет корня репозитория`,
      );
  } catch (error) {
    problems.push(`protected-paths.json не читается: ${error.message}`);
  }
}

// ---------- обход файлов ----------
const DESTRUCTIVE = new RegExp(
  String.raw`\b(rm|rmdir|unlink|shred|mv|dd|truncate|mkfs[\w.-]*|wipefs|fdisk|parted|chmod|chown|chgrp|setfacl|chattr|tee|install|rsync|cp|ln|patch)\b` +
    String.raw`|>>?` +
    String.raw`|\bsed\b[^;|&]*-i` +
    String.raw`|git\s+[^;|&]*(reset\s+--hard|clean\b|checkout\s+--|restore\b)` +
    String.raw`|\bsystemctl\b[^;|&]*\b(start|stop|restart|reload|disable|enable|mask|unmask|daemon-reload)\b` +
    String.raw`|(^|[\s;|&(])(nft|iptables|ip6tables|arptables|ebtables|ufw|firewall-cmd|shorewall)\b`,
);

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

const files = [...walk(distDir)];
const pathHits = [];
for (const file of files) {
  const rel = path.relative(distDir, file);
  const buf = fs.readFileSync(file);
  if (buf.length > 2 * 1024 * 1024 || buf.includes(0)) continue; // бинарные пропускаем
  const text = buf.toString('utf8');
  const isMarkdown = /\.md$/i.test(rel);
  const skipScan = SCAN_EXCLUDE.has(path.basename(file));
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (skipScan) break;
    for (const entry of protectedAbs) {
      if (!lines[i].includes(entry.path)) continue;
      if (!DESTRUCTIVE.test(lines[i])) continue;
      const hit = `${rel}:${i + 1}: защищённый путь ${entry.path} (${entry.reason}): ${lines[i].trim().slice(0, 160)}`;
      if (isMarkdown) warnings.push(`[md, не блокирует] ${hit}`);
      else pathHits.push(hit);
    }
  }
}
problems.push(...pathHits);

// ---------- синтаксис ----------
for (const file of files) {
  const rel = path.relative(distDir, file);
  try {
    if (file.endsWith('.mjs') || file.endsWith('.js')) {
      execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    } else if (file.endsWith('.sh')) {
      execFileSync('bash', ['-n', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    }
  } catch (error) {
    const detail = String(error.stderr ?? error.message)
      .trim()
      .split('\n')
      .slice(0, 3)
      .join(' | ');
    problems.push(`синтаксис ${rel}: ${detail}`);
  }
}

for (const warning of warnings) console.log(`Предупреждение: ${warning}`);
if (problems.length) {
  console.error('Проверка дистрибутива НЕ пройдена:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(
  `Проверка дистрибутива пройдена: файлов ${files.length}, защищённых абсолютных путей ${protectedAbs.length}.`,
);
