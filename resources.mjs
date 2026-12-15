import fs from 'node:fs';

export function classifyResources(s, c, previous = 'normal') {
  if (s.availableMiB < c.criticalAvailableMiB || (previous === 'critical' && s.availableMiB < c.minAvailableMiB))
    return 'critical';
  if (
    s.availableMiB < (previous === 'normal' ? c.minAvailableMiB : c.resumeAvailableMiB) ||
    s.memoryPsi >= (previous === 'normal' ? c.memoryPsiMax : c.memoryPsiMax / 2)
  )
    return 'pressure';
  return 'normal';
}

/** Бюджет всей cgroup: Java/Gradle и прочие потомки уже входят в MemoryCurrent. */
export function memoryPolicy(s, c, usedMiB) {
  const reason =
    s.error ??
    (s.mode === 'normal'
      ? 'Памяти достаточно — ограничения сняты'
      : s.mode === 'critical'
        ? 'Критическая нехватка памяти — выполнение заморожено'
        : s.availableMiB < c.resumeAvailableMiB
          ? `Сохраняется резерв памяти хоста (${c.minAvailableMiB} МиБ)`
          : s.memoryPsi >= c.memoryPsiMax / 2
            ? 'Давление на память хоста (PSI)'
            : 'Ожидание устойчивого восстановления памяти');
  const highMiB =
    s.mode !== 'pressure' ? null : Math.max(256, Math.floor(usedMiB + s.availableMiB - c.minAvailableMiB));
  if (highMiB !== null && !Number.isFinite(highMiB)) throw new Error('Не удалось рассчитать бюджет памяти');
  return { highMiB, usedMiB, reason };
}

export function readResources(config, proc = '/proc') {
  const mem = Object.fromEntries(
    [...fs.readFileSync(`${proc}/meminfo`, 'utf8').matchAll(/^(\w+):\s+(\d+)/gm)].map((m) => [
      m[1],
      Number(m[2]) / 1024,
    ]),
  );
  const pressure = fs.readFileSync(`${proc}/pressure/memory`, 'utf8').match(/some avg10=([\d.]+)/);
  const pattern = new RegExp(config.minecraftPattern, 'i');
  const minecraftPids = [];
  // /proc меняется во время чтения: Dirent может вызвать lstat исчезнувшего PID ещё до нашего try.
  for (const entry of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cg = fs.readFileSync(`${proc}/${entry}/cgroup`, 'utf8');
      if (cg.includes('/ocw-') || cg.includes('ocw.slice')) continue;
      const executable = fs.readlinkSync(`${proc}/${entry}/exe`);
      if (!/\/java(?: \(deleted\))?$/.test(executable)) continue;
      const args = fs.readFileSync(`${proc}/${entry}/cmdline`, 'utf8').replaceAll('\0', ' ');
      if (pattern.test(args)) minecraftPids.push(Number(entry));
    } catch (e) {
      if (!['ENOENT', 'ESRCH'].includes(e.code)) {
        // Неизвестный Java-процесс другого пользователя: безопаснее задержать запуск.
        try {
          if (fs.readFileSync(`${proc}/${entry}/comm`, 'utf8').trim() === 'java') minecraftPids.push(Number(entry));
        } catch {
          /* Процесс уже завершился. */
        }
      }
    }
  }
  if (!Number.isFinite(mem.MemAvailable) || !pressure) throw new Error('Не удалось прочитать состояние памяти');
  return {
    availableMiB: Math.round(mem.MemAvailable),
    swapFreeMiB: Math.round(mem.SwapFree ?? 0),
    swapUsedMiB: Math.round((mem.SwapTotal ?? 0) - (mem.SwapFree ?? 0)),
    memoryPsi: Number(pressure[1]),
    minecraft: minecraftPids.length > 0,
    minecraftPids,
    checkedAt: Date.now(),
  };
}
