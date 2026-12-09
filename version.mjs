// Версии и семверы — одно место для всех модулей воркера: конфиг, планировщик, сам воркер.

/** Цель обновления: конкретная версия (semver) или тег npm `latest`. */
export const LATEST_VERSION = 'latest';

/** Семвер: три числа и необязательные пре-релиз/сборка. */
export const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** Сравнение семверов: -1 — первая старше, 1 — новее, 0 — равны. */
export function compareVersions(left, right) {
  const parse = (value) =>
    String(value ?? '')
      .replace(/^v/i, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((part) => Number(part) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}
