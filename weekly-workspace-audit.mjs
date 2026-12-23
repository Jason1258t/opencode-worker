import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { recordedProjectWorktrees } from './registered-worktrees.mjs';

const execute = promisify(execFile);
const week = 7 * 86400000;

// Распознаём дубликаты шире, чем разрешаем запуск. Варианты пути не должны
// переводить прежнее задание в обычный запуск внешней команды.
function isWorkspaceJob(job) {
  return Boolean(
    job.everyMs &&
    typeof job.cwd === 'string' &&
    (job.command === process.execPath || ['node', 'nodejs'].includes(path.basename(job.command ?? ''))) &&
    Array.isArray(job.args) &&
    !job.args.includes('--repair-main') &&
    job.args.some(
      (arg) =>
        typeof arg === 'string' && path.resolve(job.cwd, arg) === path.resolve(job.cwd, 'scripts/workspaces.mjs'),
    ),
  );
}

export function usesWeeklyAudit(job, id) {
  // Защита действует и до первого прохода, включая перезапуск с удалённым ID.
  // Не меняем аргументы и не полагаемся на наличие предыдущего отчёта.
  return Boolean((id && job.id === id) || (isWorkspaceJob(job) && (id || job.args.includes('--apply'))));
}

// Только существующее задание. При несовпадении контракта не запускать исходную команду с --apply.
export function checkWeeklyJob(job, jobs, { projects, weeklyWorkspaceAuditJobId }) {
  const workspaceJobs = jobs.filter((j) => ['scheduled', 'running'].includes(j.status) && isWorkspaceJob(j));
  if (
    !weeklyWorkspaceAuditJobId ||
    job.id !== weeklyWorkspaceAuditJobId ||
    workspaceJobs.length !== 1 ||
    workspaceJobs[0] !== job ||
    job.everyMs !== week ||
    !['node', process.execPath].includes(job.command) ||
    path.resolve(job.cwd, job.args[0]) !== path.resolve(job.cwd, 'scripts/workspaces.mjs') ||
    !(
      isDeepStrictEqual(job.args.slice(1), ['--json']) ||
      isDeepStrictEqual(job.args.slice(1), ['--apply', '--remote', '--json'])
    ) ||
    !Object.values(projects).some((p) => p.repo === job.cwd)
  )
    throw new Error('Для аудита нужно одно известное еженедельное задание workspaces');
}

async function git(repo, deadline, ...args) {
  const timeout = Math.min(5000, deadline - Date.now());
  if (timeout <= 0) throw new Error('Время аудита истекло');
  const { stdout, stderr } = await execute(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', repo, ...args],
    {
      timeout,
      killSignal: 'SIGKILL',
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
    },
  );
  if (stderr.trim()) throw new Error('Git не подтвердил полноту проверки');
  return stdout;
}

async function inspectTree(repo, fields, owners, known, base, deadline) {
  const dir = fields[0].slice('worktree '.length);
  const ref = fields.find((f) => f.startsWith('branch '))?.slice(7);
  const sha = fields.find((f) => f.startsWith('HEAD '))?.slice(5);
  if (
    !ref ||
    !sha ||
    fields.some((f) => /^(locked|prunable|bare)\b/.test(f)) ||
    !known.some((entry) => path.join(repo, entry.child) === dir && entry.branch === ref)
  )
    return 'protected';
  const matches = owners.filter(({ attempt }) => attempt.worktree === dir || 'refs/heads/' + attempt.branch === ref);
  if (matches.length !== 1) return 'protected';
  const [{ task, attempt }] = matches;
  if (['pending', 'blocked', 'running'].includes(task.status)) return 'active';
  if (['failed', 'cancelled'].includes(task.status) || attempt.recovery || task.recovery || attempt.result?.resumeable)
    return 'resumable';
  if (task.status !== 'completed' || task.cleanupError) return 'protected';
  return inspectCheckout(repo, dir, ref, sha, base, deadline);
}

export async function inspectCheckout(repo, dir, ref, sha, base, deadline) {
  const read = (...args) => git(dir, deadline, ...args);
  if (
    fs.realpathSync(dir) !== dir ||
    !fs.lstatSync(path.join(dir, '.git')).isFile() ||
    (await read('rev-parse', '--path-format=absolute', '--git-common-dir')).trimEnd() !== path.join(repo, '.git') ||
    (await read('symbolic-ref', 'HEAD')).trimEnd() !== ref ||
    (await read('rev-parse', 'HEAD')).trimEnd() !== sha
  )
    return 'protected';
  // Локальные clean/process-фильтры могут запускать команды даже из git status.
  if (/^filter\..+\.(clean|process)$/m.test(await read('config', '--name-only', '--list'))) return 'protected';
  // У подмодуля собственная конфигурация фильтров. Не входить в него даже при смене индекса.
  // Только обычные записи индекса. S и строчные метки скрывают изменения от status.
  const index = await read('ls-files', '-v', '--stage', '-z');
  if (index.split('\0').some((entry) => entry && (!entry.startsWith('H ') || entry.startsWith('H 160000 '))))
    return 'protected';
  if (
    await read(
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=normal',
      '--ignored=matching',
      '--ignore-submodules=all',
    )
  )
    return 'dirty';
  try {
    await git(repo, deadline, 'merge-base', '--is-ancestor', sha, base);
    return 'cleanMerged';
  } catch (error) {
    if (error.code === 1 && !error.killed && error.stderr?.trim() === '') return 'unmerged';
    throw error;
  }
}

// Только агрегаты: ни пути, ни ветки, ни stderr Git не попадают в schedule.json.
export async function auditProjects(projects, tasks, end) {
  const rows = [];
  const seen = new Map();
  const entriesByProject = Object.entries(projects);
  for (const [project, { repo }] of entriesByProject) {
    // Один медленный клон не должен расходовать время остальных проектов.
    const now = Date.now();
    const deadline = now + Math.floor((end - now) / (entriesByProject.length - rows.length));
    const row = { project };
    rows.push(row);
    try {
      const root = fs.realpathSync(repo);
      if (seen.has(root)) {
        row.aliasOf = seen.get(root);
        continue;
      }
      seen.set(root, project);
      if (!fs.lstatSync(path.join(root, '.git')).isDirectory()) throw new Error('Нет основного клона');
      const read = (...args) => git(root, deadline, ...args);
      const base = (await read('rev-parse', '--verify', 'refs/heads/main^{commit}')).trim();
      const list = await read('worktree', 'list', '--porcelain', '-z');
      const entries = list
        .split('\0\0')
        .filter(Boolean)
        .map((block) => block.split('\0'));
      if (entries[0]?.[0] !== 'worktree ' + root) throw new Error('Неизвестный клон');
      const aliases = Object.keys(projects).filter((key) => projects[key].repo === repo);
      const related = tasks.filter((task) => aliases.includes(task.project));
      const known = aliases.flatMap((key) => recordedProjectWorktrees(related, key, root));
      const owners = related.flatMap((task) => task.attempts.map((attempt) => ({ task, attempt })));
      row.counts = {};
      for (const fields of entries.slice(1)) {
        let reason;
        try {
          reason = await inspectTree(root, fields, owners, known, base, deadline);
        } catch {
          reason = 'unavailable';
        }
        row.counts[reason] = (row.counts[reason] ?? 0) + 1;
      }
    } catch {
      row.error = 'unavailable';
    }
  }
  return {
    dryRun: true,
    projects: rows,
    complete: rows.length > 0 && rows.every((row) => !row.error && !row.counts?.unavailable),
  };
}

// Повторная сверка локальной копии перед отдельно разрешённой операцией менеджера.
export { git as workspaceGit };

// Прямой контроллер не владеет расписанием системного таймера.
export function externalWeekly(config) {
  return config.strictDirectPanel === true && Boolean(config.weeklyWorkspaceAuditJobId);
}

function readPrivateJson(file, uid) {
  if (fs.realpathSync(file) !== file) throw Error('Подмена пути расписания');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== uid || st.nlink !== 1 || st.mode & 0o022 || st.size > 1048576)
      throw Error('Недоверенный источник расписания');
    const data = Buffer.alloc(st.size + 1);
    if (fs.readSync(fd, data) !== st.size) throw Error('Расписание изменилось');
    return JSON.parse(data.subarray(0, st.size).toString());
  } finally {
    fs.closeSync(fd);
  }
}

export function weeklySnapshotJob(config, scheduler, read = readPrivateJson) {
  const id = config.weeklyWorkspaceAuditJobId;
  if (!id) return null;
  try {
    let source = config;
    let jobs = scheduler?.list() ?? [];
    if (externalWeekly(config)) {
      if (jobs.some((j) => ['scheduled', 'running'].includes(j.status) && usesWeeklyAudit(j, id))) return null;
      source = read('/etc/ocw-direct/weekly.json', 0);
      if (
        source.weeklyWorkspaceAuditJobId !== id ||
        source.stateDir !== '/var/lib/ocworker/control' ||
        source.stateDir === config.stateDir
      )
        return null;
      const store = read(source.stateDir + '/schedule.json', process.getuid());
      if (store.version !== 1) return null;
      jobs = store.jobs;
    }
    const matches = jobs.filter((j) => j.id === id);
    if (matches.length !== 1) return null;
    const [job] = matches;
    checkWeeklyJob(job, jobs, source);
    if (externalWeekly(config)) {
      if (job.kind || job.args.length !== 2 || job.args[1] !== '--json') return null;
      const audit = job.lastResult?.audit;
      if (
        audit &&
        (!Array.isArray(audit.projects) ||
          !isDeepStrictEqual(audit.projects.map((p) => p.project).sort(), Object.keys(source.projects).sort()))
      )
        return { ...job, lastResult: null };
    }
    return job;
  } catch {
    return null;
  }
}
