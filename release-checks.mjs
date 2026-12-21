import { runScoped } from './process.mjs';

// Только типизированные сведения: вывод процесса и произвольные аргументы не входят в квитанцию.
export function releaseCheckStage(command, args) {
  if (command === 'npm' && args[0] === 'run') {
    const names = new Set(['contracts', 'smoke', 'lint', 'check']);
    return names.has(args[1]) ? args[1] : 'project-check';
  }
  if (command === 'node' && args[0] === 'check-distribution.mjs') return 'distribution';
  if (command === 'npx' && args[0] === 'prettier') return 'format';
  if (command === 'npx' && args[0] === 'tsc') return 'types';
  if (command === 'npm' && args[0] === 'pack') return 'package';
  if (command === 'node' && args[0] === '--check') return 'syntax';
  if (command === 'git' && args[0] === 'diff') return 'diff';
  return 'project-check';
}

export async function runReleaseChecks(checks, cwd) {
  for (const [command, args, timeout] of checks) {
    const stage = releaseCheckStage(command, args);
    let result;
    try {
      result = await runScoped(command, args, { cwd, timeout, allowFailure: true });
    } catch (error) {
      const code = ['ENOENT', 'EACCES', 'EPERM'].includes(error?.code) ? error.code : null;
      return { stage, class: code === 'ENOENT' ? 'missing-tool' : code ? 'permission' : 'execution', code };
    }
    if (result.timedOut) return { stage, class: 'timeout', code: null };
    if (result.signal) return { stage, class: 'signal', code: null };
    if (result.code !== 0) return { stage, class: 'exit', code: Number.isInteger(result.code) ? result.code : null };
  }
  return null;
}

// Защищённая проекция квитанции: неизвестные поля и значения не публикуются.
export function safeReleaseFailure(value) {
  const stages = [
    'contracts',
    'smoke',
    'lint',
    'check',
    'project-check',
    'distribution',
    'format',
    'types',
    'package',
    'syntax',
    'diff',
    'check-plan',
  ];
  const classes = ['missing-tool', 'permission', 'execution', 'timeout', 'signal', 'exit', 'invalid-plan'];
  if (
    !value ||
    Object.keys(value).sort().join(',') !== 'class,code,stage' ||
    !stages.includes(value.stage) ||
    !classes.includes(value.class)
  )
    return null;
  const code = value.code;
  if (
    code !== null &&
    !['ENOENT', 'EACCES', 'EPERM'].includes(code) &&
    !(Number.isInteger(code) && code >= 0 && code <= 255)
  )
    return null;
  return { stage: value.stage, class: value.class, code };
}

export function releaseFailureReason(value) {
  const failure = safeReleaseFailure(value);
  return failure
    ? `Проверка выпуска ${failure.stage} не пройдена: класс ${failure.class}, код ${failure.code ?? 'не установлен'}; доставки не было.`
    : null;
}
