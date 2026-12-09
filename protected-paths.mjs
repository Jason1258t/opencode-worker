// Защита важных путей: команды, которые удаляют, перезаписывают или меняют
// защищённые пути (либо закрывают порты/трогают чужие systemd-юниты), отклоняются
// до запуска. Список путей — protected-paths.json (рядом с этим файлом, переопределяется параметром).
// Это страховка от ошибки агента, а не граница безопасности: абсолютной защиты она не даёт.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
/** Корень репозитория (файл лежит в server/opencode-worker). */
export const repoRoot = path.resolve(moduleDir, '..', '..');
const defaultFile = path.join(moduleDir, 'protected-paths.json');

/** Прочитать и нормализовать список защищённых путей. Относительные пути — от корня репозитория. */
export function loadProtectedPaths(file = defaultFile) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || !Array.isArray(raw.paths)) throw new Error(`${file}: ожидается массив paths`);
  return raw.paths.map((entry, i) => {
    if (!entry || typeof entry.path !== 'string' || !entry.path.trim())
      throw new Error(`${file}: paths[${i}].path должен быть непустой строкой`);
    const p = path.isAbsolute(entry.path) ? entry.path : path.join(repoRoot, entry.path);
    const normalized = path.normalize(p).replace(/(.+)\/+$/, '$1');
    const except = (entry.except ?? []).map((sub) =>
      path.normalize(path.isAbsolute(sub) ? sub : path.join(normalized, sub)),
    );
    return { path: normalized, reason: entry.reason ?? 'защищённый путь', except };
  });
}

/** Путь (абсолютный или от cwd) внутри защищённой зоны (или сам защищённый путь)? */
export function isProtectedPath(candidate, paths, cwd = process.cwd()) {
  if (!candidate || typeof candidate !== 'string') return null;
  const resolved = path.normalize(path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate));
  for (const entry of paths) {
    if (resolved !== entry.path && !resolved.startsWith(entry.path + path.sep)) continue;
    if ((entry.except ?? []).some((ex) => resolved === ex || resolved.startsWith(ex + path.sep))) continue;
    return entry;
  }
  return null;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
// Оборачивающие команды, которые отклоняем целиком: воркеру повышение привилегий не нужно.
const FORBIDDEN_WRAPPERS = new Set(['sudo', 'doas', 'pkexec']);
const ENV_BIN = new Set(['env', 'nice', 'nohup', 'time', 'stdbuf']);
// Команды, для которых любой аргумент внутри защищённого пути считается деструктивным.
const WRITE_PATH_COMMANDS = new Set([
  'rm',
  'rmdir',
  'unlink',
  'shred',
  'mv',
  'dd',
  'truncate',
  'tee',
  'install',
  'rsync',
  'cp',
  'ln',
  'chmod',
  'chown',
  'chgrp',
  'setfacl',
  'chattr',
  'patch',
  'mount',
  'umount',
]);
const isWritePathCommand = (base) => WRITE_PATH_COMMANDS.has(base) || base.startsWith('mkfs');
// systemctl без --user: только чтение. Любые изменяющие подкоманды — только у своего user-менеджера.
const READONLY_SYSTEMCTL = new Set([
  'status',
  'show',
  'is-active',
  'is-enabled',
  'is-failed',
  'is-system-running',
  'list-units',
  'list-timers',
  'list-sockets',
  'list-dependencies',
  'list-unit-files',
  'cat',
  'show-environment',
  'help',
  'list-machines',
]);
const SYSTEMCTL_VALUE_FLAGS = new Set([
  '-u',
  '--unit',
  '-t',
  '--type',
  '-p',
  '--property',
  '-n',
  '--lines',
  '-S',
  '--since',
  '--until',
  '-M',
  '--machine',
  '--root',
  '--image',
  '--output',
  '-o',
]);
// Сетевые инструменты хоста: закрыть порт или оборвать чужое соединение воркеру нельзя.
const FIREWALL = new Set(['nft', 'iptables', 'ip6tables', 'arptables', 'ebtables', 'ufw', 'firewall-cmd', 'shorewall']);

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const escapeRegExpPath = (p) => escapeRegExp(p).replace(/\\ /g, '[ ]');

/** Аргументы, которые могут нести путь: сам токен и значение после `--флаг=`. */
function* pathCandidates(arg) {
  yield arg;
  const eq = arg.indexOf('=');
  if (eq !== -1) yield arg.slice(eq + 1);
}

function findProtectedArg(args, paths, cwd) {
  for (const arg of args) {
    for (const candidate of pathCandidates(arg)) {
      if (!candidate || candidate === '-' || candidate.startsWith('-')) continue;
      const hit = isProtectedPath(candidate, paths, cwd);
      if (hit) return { arg: candidate, entry: hit };
    }
  }
  return null;
}

function systemctlVerdict(args) {
  const user = args.includes('--user');
  let verb = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (SYSTEMCTL_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    verb = arg;
    break;
  }
  if (user) return null; // свой user-менеджер: менять свои unit-ы можно
  if (verb && READONLY_SYSTEMCTL.has(verb)) return null;
  return `systemctl ${verb ?? '(без подкоманды)'} без --user: изменение системных unit-файлов и служб запрещено`;
}

/** Проверка shell-строки (bash -c '...'): пути и системные команды внутри текста. */
function checkShellScript(script, paths, cwd) {
  // Запуск shell внутри защищённого каталога: любая запись/деструктив — отказ.
  const cwdHit = cwd ? isProtectedPath(cwd, paths, process.cwd()) : null;
  if (
    cwdHit &&
    /(\brm\b|\brmdir\b|\bunlink\b|\bshred\b|\bmv\b|\bdd\b|\btruncate\b|\bmkfs|\bchmod\b|\bchown\b|\bchgrp\b|\btee\b|\bcp\b|\bsed\b[^;|&]*-i|\bgit\b[^;|&]*(reset\s+--hard|clean\b)|>{1,2})/.test(
      script,
    )
  )
    return `скрипт выполняется в защищённом каталоге ${cwdHit.path} (${cwdHit.reason})`;
  for (const entry of paths) {
    // Упоминания исключённых подпутей (например worktree) не считаются обращением к защищённой зоне
    let inner = script;
    for (const ex of entry.except ?? []) inner = inner.split(ex).join(' ');
    // cd в защищённый каталог + деструктив где угодно в скрипте (пути в нём относительные)
    const cdIn = new RegExp(`(^|[\\s;|&(])cd\\s+["']?${escapeRegExpPath(entry.path)}(?=$|[\\s/;'"&|)])`).test(inner);
    if (
      cdIn &&
      /(rm|rmdir|unlink|shred|mv|dd|truncate|mkfs|chmod|chown|chgrp|tee|cp|install|sed\s+-i|git\s+[^;|&]*(reset\s+--hard|clean\b)|>{1,2})/.test(
        script,
      )
    )
      return `скрипт переходит в защищённый путь ${entry.path} и выполняет запись (${entry.reason})`;
    if (!inner.includes(entry.path)) continue;
    const p = escapeRegExpPath(entry.path);
    const destructive = new RegExp(
      `(^|[\\s;|&()])(rm|rmdir|unlink|shred|mv|dd|truncate|mkfs[\\w.-]*|wipefs|fdisk|parted|chmod|chown|chgrp|setfacl|chattr|tee|install|rsync|cp|ln|patch)\\b`,
    );
    if (destructive.test(script)) return `скрипт меняет защищённый путь ${entry.path} (${entry.reason})`;
    if (new RegExp(`>>?\\s*["']?${p}`).test(script))
      return `скрипт пишет в защищённый путь ${entry.path} (${entry.reason})`;
    if (new RegExp(`\\bsed\\b[^;|&]*-i[^;|&]*${p}|${p}[^;|&]*\\bsed\\b[^;|&]*-i`).test(script))
      return `скрипт редактирует защищённый путь ${entry.path} (${entry.reason})`;
    if (/\bgit\b[^;|&]*\b(reset\s+--hard|clean\b[^;|&]*-[a-zA-Z]*f|checkout\s+--|restore\b)/.test(script))
      return `скрипт откатывает изменения в защищённом пути ${entry.path} (${entry.reason})`;
  }
  if (
    /(^|[\s;|&(])systemctl\b(?![^;|&]*--user\b)[^;|&]*\b(start|stop|restart|reload|disable|enable|mask|unmask|edit|kill|daemon-reload|set-property|set-default|isolate|halt|poweroff|reboot)\b/.test(
      script,
    )
  )
    return 'скрипт меняет системные unit-файлы или службы systemd (нужен --user)';
  if (/(^|[\s;|&(])(nft|iptables|ip6tables|arptables|ebtables|ufw|firewall-cmd|shorewall)\b/.test(script))
    return 'скрипт меняет сетевые правила хоста (закрытие/открытие портов запрещено)';
  if (/(^|[\s;|&(])(sudo|doas|pkexec)\b/.test(script))
    return 'в скрипте повышение привилегий (sudo/doas/pkexec) запрещено';
  return null;
}

/**
 * Проверить команду с аргументами. Возвращает { ok: true } или { ok: false, error }.
 * @param {{command: string, args?: string[], cwd?: string}} input
 * @param {string} [file] путь к protected-paths.json (для тестов)
 */
export function checkCommand(input, file) {
  const paths = loadProtectedPaths(file);
  const cwd = input.cwd ?? process.cwd();
  let { command, args = [] } = input;
  if (!command || typeof command !== 'string') return { ok: false, error: 'Пустая команда' };

  // Раскрываем обёртки env/nice/nohup/time/stdbuf до реальной команды.
  for (let depth = 0; depth < 4; depth++) {
    const base = path.basename(command);
    if (FORBIDDEN_WRAPPERS.has(base)) return { ok: false, error: `${base}: повышение привилегий запрещено воркеру` };
    if (!ENV_BIN.has(base)) break;
    let i = 0;
    while (i < args.length) {
      const a = args[i];
      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
        i++;
        continue;
      }
      if (a === '--') {
        i++;
        break;
      }
      if (
        base === 'env' &&
        (a === '-u' || a === '--unset' || a === '-C' || a === '--chdir' || a === '-S' || a === '--split-string')
      ) {
        i += 2;
        continue;
      }
      if (a.startsWith('-')) {
        i += 1;
        continue;
      }
      break;
    }
    command = args[i];
    args = args.slice(i + 1);
    if (!command) return { ok: true };
  }

  const base = path.basename(command);

  if (SHELLS.has(base)) {
    const cIndex = args.findIndex((a) => a === '-c' || a === '-lc' || a === '-ec');
    if (cIndex !== -1 && typeof args[cIndex + 1] === 'string') {
      const reason = checkShellScript(args[cIndex + 1], paths, cwd);
      if (reason) return { ok: false, error: reason };
    }
    return { ok: true };
  }

  if (base === 'systemctl') {
    const reason = systemctlVerdict(args);
    if (reason) return { ok: false, error: reason };
    const hit = findProtectedArg(args, paths, cwd);
    if (hit) return { ok: false, error: `systemctl затрагивает защищённый путь ${hit.arg} (${hit.entry.reason})` };
    return { ok: true };
  }

  if (FIREWALL.has(base))
    return { ok: false, error: `${base}: закрытие/открытие портов и сетевых правил хоста запрещено воркеру` };

  if (isWritePathCommand(base)) {
    const hit = findProtectedArg(args, paths, cwd);
    if (hit)
      return {
        ok: false,
        error: `${base}: защищённый путь ${hit.arg} (${hit.entry.reason}) — деструктивные действия запрещены`,
      };
  }

  if (base === 'sed' && args.some((a) => a === '-i' || a.startsWith('-i') || a.startsWith('--in-place'))) {
    const hit = findProtectedArg(args, paths, cwd);
    if (hit) return { ok: false, error: `sed -i меняет защищённый путь ${hit.arg} (${hit.entry.reason})` };
  }

  if (base === 'git') {
    const joined = args.join(' ');
    const dangerous =
      /(^|\s)reset\s+--hard(\s|$)/.test(joined) ||
      /(^|\s)clean\b[^|&]*-[a-zA-Z]*f/.test(joined) ||
      /(^|\s)checkout\s+--(\s|$)/.test(joined) ||
      /(^|\s)restore\b/.test(joined);
    if (dangerous) {
      const hit = findProtectedArg(args, paths, cwd);
      if (hit)
        return {
          ok: false,
          error: `git: откат изменений в защищённом пути ${hit.arg} (${hit.entry.reason}) запрещён`,
        };
      // git reset --hard/clean в защищённом репозитории через -C
      const cIndex = args.findIndex((a) => a === '-C');
      const repo = cIndex !== -1 ? args[cIndex + 1] : null;
      const hitRepo = repo && isProtectedPath(repo, paths, cwd);
      if (hitRepo)
        return {
          ok: false,
          error: `git: откат изменений в защищённом репозитории ${repo} (${hitRepo.reason}) запрещён`,
        };
    }
  }

  // Перенаправления в защищённый путь вне shell (редко, но аргументы могут содержать '>')
  for (const arg of args) {
    const m = />>?\s*(\S+)/.exec(arg);
    if (m) {
      const hit = isProtectedPath(m[1], paths, cwd);
      if (hit) return { ok: false, error: `перенаправление в защищённый путь ${m[1]} (${hit.reason})` };
    }
  }

  return { ok: true };
}
