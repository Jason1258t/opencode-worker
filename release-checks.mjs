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
