import { spawn } from 'node:child_process';

let runImpl = (command, args, options = {}) => {
  return new Promise((resolve, reject) => {
    const { timeout = 0, allowFailure, ...spawnOptions } = options;
    // У каждой команды своя группа: таймаут снимает также clone/ssh/index-pack и унаследованные ими pipes.
    const grouped = process.platform !== 'win32';
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...spawnOptions,
      detached: grouped,
    });
    let timedOut = false,
      killed = false,
      closed = null,
      escalation;
    const stop = (signal) => {
      try {
        if (grouped) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (e) {
        if (e.code !== 'ESRCH') reject(e);
      }
    };
    const finish = () => {
      if (!closed || (timedOut && !killed)) return;
      const { code, signal } = closed;
      if ((!timedOut && code === 0) || allowFailure)
        resolve({ stdout, stderr, code, signal, ...(timedOut ? { timedOut: true } : {}) });
      else
        reject(
          new Error(
            `${command}: ${timedOut ? `таймаут ${timeout} мс` : (signal ?? code)}: ${stderr.trim().slice(-1000)}`,
          ),
        );
    };
    const timer =
      timeout && child.pid
        ? setTimeout(() => {
            timedOut = true;
            stop('SIGTERM');
            escalation = setTimeout(() => {
              stop('SIGKILL');
              killed = true;
              finish();
            }, 1000);
          }, timeout)
        : null;
    let stdout = '',
      stderr = '';
    child.stdout?.on('data', (d) => {
      stdout = (stdout + d).slice(-2000000);
    });
    child.stderr?.on('data', (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      clearTimeout(escalation);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      closed = { code, signal };
      finish();
    });
  });
};

export const run = Object.assign((command, args, options = {}) => runImpl(command, args, options), {
  /** Подменить реализацию run (например, счётчиком вызовов git/ls-remote в контрактах). */
  setImplementation(impl) {
    runImpl = impl;
  },
  /** Текущая реализация run (для восстановления после подмены в тестах). */
  getImplementation() {
    return runImpl;
  },
});

export const git = (repo, ...args) => run('git', ['-C', repo, ...args], { timeout: 120000 });

let scopeCounter = 0;
let scopeProbe = null;

/** Доступен ли пользовательский systemd (ленивая проверка, один раз на процесс). */
function userSystemdAvailable() {
  if (process.platform !== 'linux') return Promise.resolve(false);
  scopeProbe ??= run('systemctl', ['--user', 'is-active', '--quiet', 'default.target'], {
    timeout: 5000,
    allowFailure: true,
  })
    .then((r) => r.code === 0)
    .catch(() => false);
  return scopeProbe;
}

/**
 * Изолированный запуск: команда и все её потомки живут во временном scope-юните systemd, а не в
 * cgroup вызывающего процесса. Потомки (демоны, MCP-серверы) могут пережить саму команду, но
 * остаются в scope: по завершении или таймауту scope останавливается целиком — systemctl stop
 * снимает весь cgroup, включая отсоединившихся (setsid) потомков. Так тяжёлый или «текущий»
 * процесс не попадает в ограниченный unit вызывающего (например, opencode serve --service и его
 * MCP-процессы не оказываются в cgroup API воркера — см. dev #751).
 * Возвращает результат run() c признаком scoped: true/false. Вне Linux или без доступного
 * пользовательского systemd — обычный run() (изоляция недоступна, семантика ошибок та же).
 */
export async function runScoped(command, args, options = {}) {
  if (!(await userSystemdAvailable())) {
    const result = await run(command, args, options);
    return { ...result, scoped: false };
  }
  const unit = `ocw-run-${process.pid.toString(36)}${(++scopeCounter).toString(36)}-${Date.now().toString(36)}`;
  const scopeArgs = [
    '--user',
    '--scope',
    '--quiet',
    `--unit=${unit}`,
    // Остановка scope не должна ждать 90 с, если потомок игнорирует SIGTERM.
    '--property=TimeoutStopSec=10s',
    '--',
    command,
    ...args,
  ];
  try {
    const result = await run('systemd-run', scopeArgs, options);
    return { ...result, scoped: true };
  } catch (e) {
    // systemd-run не найден — команда гарантированно не стартовала, безопасно запустить без scope.
    if (e?.code === 'ENOENT') return { ...(await run(command, args, options)), scoped: false };
    throw e;
  } finally {
    // Юнит, уже убранный systemd после выхода команды без потомков, даёт неуспешный stop — это
    // нормально. Уцелевшие потомки снимаются вместе с cgroup. Суффикс .scope обязателен:
    // без него systemctl подставит .service и промахнётся.
    await run('systemctl', ['--user', 'stop', `${unit}.scope`], { timeout: 20000, allowFailure: true });
  }
}

/**
 * Версия установленной команды: запуск с `--version` и разбор версии из вывода.
 * Вывод Open Code CLI — просто число (например, `2.1.4`), поэтому берём первый
 * найденный семвер. Команда не найдена или версия не распознана — version: null.
 */
export async function commandVersion(
  command,
  { args = ['--version'], cwd, env, timeout = 20000, scoped = false } = {},
) {
  try {
    const result = await (scoped ? runScoped : run)(command, args, {
      timeout,
      cwd,
      env,
      allowFailure: true,
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
    const match = output.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
    return { version: match ? match[0] : null, output, code: result.code ?? null };
  } catch (e) {
    return { version: null, output: '', code: null, error: e.message };
  }
}
