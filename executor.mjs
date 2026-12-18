import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, git } from './process.mjs';

const runner = fileURLToPath(new URL('./runner.mjs', import.meta.url));
export class Executor {
  constructor(config) {
    this.config = config;
  }
  async inspect(unit) {
    const { stdout, code } = await run(
      'systemctl',
      [
        '--user',
        'show',
        unit,
        '--property=LoadState,ActiveState,SubState,Result,ExecMainStatus,ExecMainPID,ExecMainCode,ControlGroup,MemoryCurrent,MemoryHigh,MemoryMax,FreezerState,ActiveEnterTimestamp,InactiveEnterTimestamp,StateChangeTimestamp',
      ],
      { allowFailure: true, timeout: 10000 },
    );
    if (code) throw new Error('Не удалось получить состояние systemd');
    return Object.fromEntries(
      stdout
        .trim()
        .split('\n')
        .map((l) => {
          const i = l.indexOf('=');
          return [l.slice(0, i), l.slice(i + 1)];
        }),
    );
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
  async start(task, attempt, project) {
    const c = this.config;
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
      ...(attempt.pilot && { RuntimeMaxSec: '5min' }),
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
      ReadWritePaths: (attempt.pilot ? [attempt.dir] : [project.repo, attempt.dir, c.agentHome]).join(' '),
      ...(attempt.pilot && { ReadOnlyPaths: project.repo }),
      InaccessiblePaths: [
        path.dirname(c.file),
        `/run/user/${process.getuid()}/bus`,
        `/run/user/${process.getuid()}/systemd/private`,
        path.join(c.stateDir, 'queue.db'),
        path.join(c.stateDir, 'queue.db-wal'),
        path.join(c.stateDir, 'queue.db-shm'),
        path.join(c.stateDir, 'queue.db.lock'),
        path.join(c.stateDir, 'client.json'),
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
      `--working-directory=${attempt.pilot ? attempt.dir : project.repo}`,
      ...Object.entries(properties).map(([k, v]) => `--property=${k}=${v}`),
      process.execPath,
      runner,
      path.join(attempt.dir, 'input.json'),
    ];
    await run('systemd-run', args, { timeout: 15000 });
  }
  async stop(unit) {
    // Остановка работает и для замороженного unit; systemd размораживает его перед SIGTERM.
    await run('systemctl', ['--user', 'stop', unit], { timeout: 25000 });
    const state = await this.inspect(unit);
    if (['active', 'activating', 'deactivating'].includes(state.ActiveState))
      throw new Error('Процессы задачи ещё работают');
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
  async mode(unit, mode, policy = {}) {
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
          'MemoryMax=infinity',
          `MemorySwapMax=${mode === 'normal' ? 'infinity' : this.config.memorySwapMax}`,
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
