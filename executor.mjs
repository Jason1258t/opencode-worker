import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, git } from './process.mjs';
import { validateScreenshotCanaryLimits } from './trusted-screenshot.mjs';

const runner = fileURLToPath(new URL('./runner.mjs', import.meta.url));
export class Executor {
  constructor(config, { runnerPath = runner } = {}) {
    this.config = config;
    this.runnerPath = runnerPath;
  }
  async inspect(unit) {
    const { stdout, code, signal, timedOut } = await run(
      'systemctl',
      [
        '--user',
        'show',
        unit,
        '--property=Id,LoadState,ActiveState,SubState,Result,ExecMainStatus,MainPID,ExecMainPID,ExecMainCode,ControlGroup,MemoryCurrent,MemoryHigh,MemoryMax,MemorySwapMax,RuntimeMaxUSec,ExitType,FreezerState,ActiveEnterTimestamp,InactiveEnterTimestamp,StateChangeTimestamp,InvocationID,ExecMainStartTimestampMonotonic,RemainAfterExit,ExecStart',
      ],
      { allowFailure: true, timeout: 10000 },
    );
    const state = Object.fromEntries(
      stdout.split('\n').flatMap((line) => {
        const i = line.indexOf('=');
        return i > 0 ? [[line.slice(0, i), line.slice(i + 1).trim()]] : [];
      }),
    );
    // show может вернуть код 1 с явным отрицательным ответом о ненайденном unit.
    const notFound = state.LoadState === 'not-found' && state.ActiveState === 'inactive' && state.SubState === 'dead';
    if (timedOut || signal || (code !== 0 && !(code === 1 && notFound)))
      throw new Error('Не удалось получить состояние systemd');
    return state;
  }
  /** true: процесс есть, false: /proc просмотрен, null: нет надёжного наблюдения. */
  runnerPresence(attempt, state) {
    if (process.platform !== 'linux') return null;
    const input = path.join(attempt.dir, 'input.json');
    try {
      const controlGroup = state.ControlGroup || attempt.unitControlGroup;
      if (controlGroup?.startsWith('/')) {
        const group = path.resolve('/sys/fs/cgroup', `.${controlGroup}`, 'cgroup.events');
        if (!group.startsWith('/sys/fs/cgroup/')) return null;
        try {
          const populated = /^populated ([01])$/m.exec(fs.readFileSync(group, 'utf8'));
          if (!populated) return null;
          if (populated[1] === '1') return true;
        } catch (e) {
          if (e.code !== 'ENOENT') return null;
        }
      }
      for (const pid of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        const dir = `/proc/${pid}`;
        try {
          if (fs.statSync(dir).uid !== process.getuid()) continue;
          if (fs.readFileSync(`${dir}/cmdline`, 'utf8').split('\0').includes(input)) return true;
        } catch (e) {
          if (!['ENOENT', 'ESRCH'].includes(e.code)) return null;
        }
      }
      return false;
    } catch {
      return null;
    }
  }
  /** Системный журнал unit: причина завершения видна по записи systemd, а не по догадкам. */
  async journal(unit, { lines = 2000 } = {}) {
    const { stdout } = await run(
      'journalctl',
      ['--user', '-u', unit, '--output=short-iso', '--no-pager', '-n', String(lines)],
      { allowFailure: true, timeout: 20000 },
    );
    return stdout;
  }
  /** Сохранить системный журнал unit в каталог попытки: артефакт для разбора после сбоя. */
  async captureJournal(unit, dir) {
    const text = await this.journal(unit);
    if (!text.trim()) return null;
    const file = path.join(dir, 'system.log');
    fs.writeFileSync(file, text, { mode: 0o600 });
    return file;
  }
  /** Только положительное наблюдение фиксированной команды собственного запуска. */
  startEvidence(attempt, state, acknowledged) {
    const expected = [process.execPath, this.runnerPath, path.join(attempt.dir, 'input.json')];
    if (expected.some((value) => /[\s;{}\\]/.test(value))) return false;
    if (
      (state.ExecStart?.match(/\bpath=/g) ?? []).length !== 1 ||
      (state.ExecStart?.match(/argv\[\]=/g) ?? []).length !== 1
    )
      return false;
    const binary = /\bpath=([^;]+);/.exec(state.ExecStart ?? '')?.[1]?.trim();
    if (binary !== process.execPath) return false;
    const argv = /(?:^|;\s*)argv\[\]=([^;]+);/.exec(state.ExecStart ?? '')?.[1]?.trim();
    if (argv !== expected.join(' ')) return false;
    if (acknowledged) return true;
    if (!/^[1-9][0-9]*$/.test(String(state.MainPID ?? '')) || state.MainPID !== state.ExecMainPID) return false;
    try {
      return (
        JSON.stringify(fs.readFileSync(`/proc/${state.MainPID}/cmdline`, 'utf8').split('\0').filter(Boolean)) ===
        JSON.stringify(expected)
      );
    } catch {
      return false;
    }
  }
  async start(task, attempt, project, { retainResult = false } = {}) {
    const c = this.config;
    const isolatedLocal = attempt.pilot || attempt.ordinaryAdmission;
    const limits = retainResult ? validateScreenshotCanaryLimits(c.trustedScreenshotCanary) : null;
    if (retainResult && !limits) throw new Error('Доверенный снимок требует разрешённых лимитов canary');
    const properties = {
      Slice: 'ocw.slice',
      CPUWeight: 20,
      CPUQuota: c.cpuQuota,
      MemoryHigh: 'infinity',
      MemoryMax: 'infinity',
      MemorySwapMax: 'infinity',
      IOWeight: 10,
      TasksMax: 512,
      OOMPolicy: 'kill',
      KillMode: 'control-group',
      TimeoutStopSec: '15s',
      ...(isolatedLocal && { RuntimeMaxSec: '5min' }),
      ...(limits && {
        RemainAfterExit: 'yes',
        // Keep the hard systemd deadline active until the last runner child exits.
        ExitType: 'cgroup',
        RuntimeMaxSec: limits.runtimeSeconds + 's',
        TimeoutStartSec: '15s',
        MemoryMax: limits.memoryMiB + 'M',
        MemorySwapMax: String(limits.swapMiB * 1048576),
      }),
      Nice: 10,
      IOSchedulingClass: 'best-effort',
      IOSchedulingPriority: 7,
      ProtectSystem: 'strict',
      ProtectHome: 'read-only',
      PrivateTmp: 'yes',
      NoNewPrivileges: 'yes',
      RestrictSUIDSGID: 'yes',
      ProtectKernelTunables: 'yes',
      PrivateUsers: 'yes',
      ProtectControlGroups: 'yes',
      ReadWritePaths: (isolatedLocal ? [attempt.dir] : [project.repo, attempt.dir, c.agentHome]).join(' '),
      ...(isolatedLocal && { ReadOnlyPaths: project.repo }),
      InaccessiblePaths: [
        path.dirname(c.file),
        `/run/user/${process.getuid()}/bus`,
        `/run/user/${process.getuid()}/systemd/private`,
        path.join(c.stateDir, 'queue.db'),
        path.join(c.stateDir, 'queue.db-wal'),
        path.join(c.stateDir, 'queue.db-shm'),
        path.join(c.stateDir, 'queue.db.lock'),
        path.join(c.stateDir, 'client.json'),
        '/run/ocw-screenshot/capture.sock',
      ]
        .map((p) => '-' + p)
        .join(' '),
    };
    if (c.disk) {
      properties.IOReadBandwidthMax = `${c.disk} ${c.ioReadMax}`;
      properties.IOWriteBandwidthMax = `${c.disk} ${c.ioWriteMax}`;
    }
    const args = [
      '--user',
      `--unit=${attempt.unit}`,
      '--service-type=exec',
      '--quiet',
      `--working-directory=${isolatedLocal ? attempt.dir : project.repo}`,
      ...Object.entries(properties).map(([k, v]) => `--property=${k}=${v}`),
      process.execPath,
      this.runnerPath,
      path.join(attempt.dir, 'input.json'),
    ];
    await run('systemd-run', args, { timeout: 15000 });
  }
  async stop(unit) {
    // Остановка работает и для замороженного unit; systemd размораживает его перед SIGTERM.
    await run('systemctl', ['--user', 'stop', unit], { timeout: 25000 });
    const state = await this.inspect(unit);
    if (['active', 'activating', 'deactivating', 'reloading', 'refreshing'].includes(state.ActiveState))
      throw new Error('Процессы задачи ещё работают');
    if (
      state.MainPID !== '0' ||
      !['loaded', 'not-found'].includes(state.LoadState) ||
      !['inactive', 'failed'].includes(state.ActiveState) ||
      !['dead', 'failed'].includes(state.SubState)
    )
      throw new Error('systemd не подтвердил остановку процессов задачи');
    // Дерево дочерних инструментов: systemd останавливает всю cgroup, но если процесс пережил stop —
    // добиваем его явно, иначе следующая попытка стартует поверх старой.
    if (state.ControlGroup && fs.existsSync('/sys/fs/cgroup' + state.ControlGroup + '/cgroup.events')) {
      const events = fs.readFileSync('/sys/fs/cgroup' + state.ControlGroup + '/cgroup.events', 'utf8');
      if (/populated 1/.test(events)) {
        await run('systemctl', ['--user', 'kill', '--kill-whom=all', '--signal=SIGKILL', unit], {
          allowFailure: true,
          timeout: 15000,
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        const after = fs.readFileSync('/sys/fs/cgroup' + state.ControlGroup + '/cgroup.events', 'utf8');
        if (/populated 1/.test(after)) throw new Error('В cgroup остались дочерние процессы');
      }
    }
  }
  async mode(unit, mode, policy = {}, { retainResult = false } = {}) {
    if (mode === 'critical') {
      await run('systemctl', ['--user', 'freeze', unit], { timeout: 10000 });
    } else {
      await run('systemctl', ['--user', 'thaw', unit], { timeout: 10000 });
      await run(
        'systemctl',
        [
          '--user',
          'set-property',
          '--runtime',
          unit,
          `MemoryHigh=${policy.highMiB == null ? 'infinity' : policy.highMiB + 'M'}`,
          // Retained units keep the hard limits actually applied at launch, even across a config change.
          ...(retainResult
            ? []
            : ['MemoryMax=infinity', `MemorySwapMax=${mode === 'normal' ? 'infinity' : this.config.memorySwapMax}`]),
          `CPUQuota=${mode === 'normal' ? this.config.cpuQuota : this.config.busyCpuQuota}`,
          `CPUWeight=${mode === 'normal' ? 20 : 1}`,
          `IOWeight=${mode === 'normal' ? 10 : 1}`,
        ],
        { timeout: 10000 },
      );
    }
  }
}

export async function archiveAndRemove(project, attempt) {
  if (!fs.existsSync(attempt.worktree)) return { removed: true, alreadyRemoved: true };
  const repo = project.repo;
  const { stdout } = await git(repo, 'worktree', 'list', '--porcelain');
  if (
    !stdout
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .some((l) => {
        try {
          return fs.realpathSync(l.slice(9)) === fs.realpathSync(attempt.worktree);
        } catch {
          return false;
        }
      })
  )
    throw new Error('Каталог не является зарегистрированным worktree этой попытки');
  const top = (await git(attempt.worktree, 'rev-parse', '--show-toplevel')).stdout.trim();
  if (fs.realpathSync(top) !== fs.realpathSync(attempt.worktree)) throw new Error('Worktree изменён извне');
  const archive = path.join(attempt.dir, 'cancelled-worktree.tar.gz');
  // Включает ignored и untracked: отмена не должна терять незакоммиченные файлы.
  await run('tar', ['-czf', archive, '--exclude=./.git', '-C', attempt.worktree, '.'], { timeout: 120000 });
  const head = (await git(attempt.worktree, 'rev-parse', 'HEAD')).stdout.trim();
  const ref = `refs/ocw/archive/${attempt.unit}`;
  await git(repo, 'update-ref', ref, head);
  await git(repo, 'bundle', 'create', path.join(attempt.dir, 'commits.bundle'), ref);
  await git(repo, 'worktree', 'remove', '--force', '--force', attempt.worktree);
  return { removed: true, archive, head, ref };
}
