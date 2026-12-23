// Собственный планировщик воркера: разовые и повторяющиеся задания.
// Задания хранятся в <stateDir>/schedule.json (атомарная запись, 0600),
// выполняются циклом serve.mjs от имени пользователя воркера. Каждое задание
// перед запуском проходит проверку protected-paths (как и `ocw run`).
import { auditProjects, checkWeeklyJob, externalWeekly, usesWeeklyAudit } from './weekly-workspace-audit.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runScoped } from './process.mjs';
import { checkCommand } from './protected-paths.mjs';
import { LATEST_VERSION, VERSION_PATTERN } from './version.mjs';

const STORE_VERSION = 1;
const MAX_JOBS = 200;
const MAX_OUTPUT = 8000;
const truncate = (s, n) => (typeof s === 'string' && s.length > n ? `…${s.slice(-n)}` : (s ?? ''));

/** Вид задания обновления Open Code CLI: его выполняет владелец установки, не worker. */
export const OPENCODE_UPDATE_KIND = 'opencode-update';
/** Статусы задания обновления: ждёт владельца → версия установлена (ждёт анализа). */
export const OPENCODE_UPDATE_STATUSES = { queued: 'queued-owner', applied: 'applied' };

// Проверяем исходный список до смены running: прерванные дубликаты тоже запрещают восстановление.
function interruptedAudit(jobs, config, now) {
  const id = config.weeklyWorkspaceAuditJobId;
  if (!id) return null;
  const matches = jobs.filter((job) => job.id === id);
  if (matches.length !== 1) return null;
  const [job] = matches;
  if (
    job.status !== 'running' ||
    !Number.isSafeInteger(job.lastRunAt) ||
    job.lastRunAt <= 0 ||
    job.lastRunAt > now ||
    !Number.isSafeInteger(job.runs) ||
    job.runs < 1 ||
    job.kind ||
    !Array.isArray(job.args) ||
    job.args.length !== 2 ||
    job.args[1] !== '--json'
  )
    return null;
  try {
    checkWeeklyJob(job, jobs, config);
    return job;
  } catch {
    return null;
  }
}

export class Scheduler {
  constructor(config, listTasks) {
    this.listTasks = listTasks;
    this.config = config;
    this.file = path.join(config.stateDir, 'schedule.json');
    this.running = false;
    this.jobs = this.load();
    // Задания, оставшиеся в 'running' после падения службы, считаем прерванными.
    const now = Date.now();
    const audit = interruptedAudit(this.jobs, config, now);
    let dirty = false;
    for (const job of this.jobs) {
      if (job.status === 'running') {
        job.status = 'failed';
        job.lastError = 'прервано перезапуском службы воркера';
        if (job === audit) {
          // Не догоняем пропущенные проходы и не выдаём прошлый отчёт за результат прерванного.
          const periods = Math.floor((now - job.lastRunAt) / job.everyMs) + 1;
          job.runAt = job.lastRunAt + periods * job.everyMs;
          job.status = 'scheduled';
          job.updatedAt = now;
          job.lastResult = { startedAt: job.lastRunAt, finishedAt: now, code: 1, error: job.lastError };
        }
        dirty = true;
      }
    }
    if (dirty) this.save();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw?.jobs)) return raw.jobs;
      return [];
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw new Error(`Не удалось прочитать ${this.file}: ${e.message}`);
    }
  }

  save() {
    const finished = this.jobs.filter(
      (j) =>
        j.status === 'done' ||
        j.status === 'failed' ||
        j.status === 'cancelled' ||
        j.status === OPENCODE_UPDATE_STATUSES.applied,
    );
    if (finished.length > MAX_JOBS) {
      const drop = new Set(finished.slice(0, finished.length - MAX_JOBS).map((j) => j.id));
      this.jobs = this.jobs.filter((j) => !drop.has(j.id));
    }
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: STORE_VERSION, jobs: this.jobs }, null, 2), {
      mode: 0o600,
    });
    fs.renameSync(tmp, this.file);
  }

  list() {
    return [...this.jobs].sort((a, b) => (a.runAt ?? 0) - (b.runAt ?? 0));
  }

  get(id) {
    return this.jobs.find((j) => j.id === id) ?? null;
  }

  /**
   * @param {{command: string, args?: string[], cwd?: string, at?: number|string, everyMs?: number|null, timeoutMs?: number}} input
   * `at` — время запуска (мс epoch или ISO-строка); по умолчанию «как можно скорее».
   * `everyMs` — интервал повторения (мин. 60 с); без него задание разовое.
   */
  add(input) {
    if (!input || typeof input.command !== 'string' || !input.command.trim())
      throw new Error('Нужна команда для запланированного задания');
    const args = input.args ?? [];
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))
      throw new Error('Аргументы должны быть массивом строк');
    const cwd = input.cwd ?? this.config.stateDir;
    if (!path.isAbsolute(cwd)) throw new Error('cwd должен быть абсолютным путём');
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Каталог ${cwd} не существует`);
    const timeoutMs = input.timeoutMs ?? this.config.scheduleJobTimeoutMs ?? 1800000;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 24 * 3600 * 1000)
      throw new Error('timeoutMs: от 1000 до 86400000 мс');
    const everyMs = input.everyMs ?? null;
    if (everyMs !== null && (!Number.isFinite(everyMs) || everyMs < 60000))
      throw new Error('Интервал повторения — не меньше 60 секунд');
    let runAt = Date.now();
    if (input.at !== undefined && input.at !== null) {
      const parsed = typeof input.at === 'number' ? input.at : Date.parse(String(input.at));
      if (!Number.isFinite(parsed)) throw new Error(`Неверная дата запуска: ${input.at}`);
      runAt = Math.max(Date.now(), parsed); // прошедшее время — выполнить как можно скорее
    }
    const verdict = checkCommand({ command: input.command, args, cwd });
    if (!verdict.ok) throw new Error(`Команда отклонена: ${verdict.error}`);
    const job = {
      id: `sch-${crypto.randomBytes(6).toString('hex')}`,
      command: input.command,
      args,
      cwd,
      createdAt: Date.now(),
      runAt,
      everyMs,
      timeoutMs,
      status: 'scheduled',
      runs: 0,
      lastRunAt: null,
      lastResult: null,
      lastError: null,
    };
    if (externalWeekly(this.config) && usesWeeklyAudit(job, this.config.weeklyWorkspaceAuditJobId))
      throw Error('Еженедельную проверку выполняет системный таймер');
    this.jobs.push(job);
    this.save();
    return job;
  }

  cancel(id) {
    const job = this.get(id);
    if (!job) return null;
    if (job.status === 'running') throw new Error('Задание уже выполняется; остановить его нельзя');
    // Задание обновления Open Code CLI ждёт владельца установки — его тоже можно отменить.
    if (!['scheduled', OPENCODE_UPDATE_STATUSES.queued].includes(job.status)) return job; // идемпотентно
    job.status = 'cancelled';
    job.lastError = null;
    job.updatedAt = Date.now();
    this.save();
    return job;
  }

  /** Префикс установки Open Code CLI (каталог `npm --prefix`): из пути к бинарнику или запасной. */
  toolsPrefix() {
    const binary = this.config.opencode ?? '';
    const dir = path.dirname(binary);
    return path.basename(dir) === 'bin' ? path.dirname(dir) : '/opt/ocw-tools';
  }

  /**
   * Задание обновления Open Code CLI. Его выполняет владелец установки: worker от имени ocworker
   * не может поставить пакет в /opt/ocw-tools (нужен root), поэтому он только ставит задание в очередь.
   */
  addOpencodeUpdate({ targetVersion, installedVersion = null, reason = 'manual', requestedBy = 'api' } = {}) {
    const target = String(targetVersion ?? '').trim();
    if (!target) throw new Error('Нужна целевая версия Open Code CLI');
    if (target !== LATEST_VERSION && !VERSION_PATTERN.test(target))
      throw new Error('Целевая версия Open Code CLI: semver (например, 2.1.4) или тег latest');
    const prefix = this.toolsPrefix();
    const now = Date.now();
    const job = {
      id: `sch-${crypto.randomBytes(6).toString('hex')}`,
      kind: OPENCODE_UPDATE_KIND,
      status: OPENCODE_UPDATE_STATUSES.queued,
      command: 'npm',
      args: ['install', '--prefix', prefix, '--global', `@opencode/cli@${target}`],
      cwd: this.config.stateDir,
      createdAt: now,
      updatedAt: now,
      runAt: now,
      everyMs: null,
      timeoutMs: this.config.scheduleJobTimeoutMs ?? 1800000,
      runs: 0,
      lastRunAt: null,
      lastResult: null,
      lastError: null,
      targetVersion: target,
      installedVersion,
      reason,
      requestedBy,
      // Требуется root: выполняет владелец установки, не worker.
      requiresRoot: true,
      ownerCommand: `npm install --prefix ${prefix} --global @opencode/cli@${target}`,
      analysis: {
        devTaskId: 611,
        required: true,
        steps: [
          'Проверить совместимость обновлённого Open Code CLI с кодом OCW (runner, model, session, журналы).',
          'Проверить, не требует ли правки закрепление версии CLI в install.sh/setup-tools.sh.',
          'Проверить инфраструктуру: unit ocw, пути /opt/ocw-tools, права и таймеры.',
          'Записать итог анализа в dev-задачу #611 через трекер.',
        ],
      },
    };
    this.jobs.push(job);
    this.save();
    return job;
  }

  /** Все задания обновления Open Code CLI (по статусу — если задан). */
  opencodeUpdates(status = null) {
    return this.jobs.filter((j) => j.kind === OPENCODE_UPDATE_KIND && (!status || j.status === status));
  }

  /** Ждущее задание обновления для целевой версии — чтобы не ставить одно и то же дважды. */
  findOpencodeUpdate(targetVersion) {
    return (
      this.jobs.find(
        (j) =>
          j.kind === OPENCODE_UPDATE_KIND &&
          j.status === OPENCODE_UPDATE_STATUSES.queued &&
          j.targetVersion === targetVersion,
      ) ?? null
    );
  }

  /** Версия установлена — задание закрывается, дальше идёт анализ совместимости. */
  markOpencodeUpdateApplied(id, { version = null } = {}) {
    const job = this.get(id);
    if (!job || job.kind !== OPENCODE_UPDATE_KIND) return null;
    job.status = OPENCODE_UPDATE_STATUSES.applied;
    job.updatedAt = Date.now();
    job.lastResult = { at: job.updatedAt, version, note: 'версия установлена; требуется анализ совместимости' };
    job.lastError = null;
    this.save();
    return job;
  }

  /** Выполнить все задания, срок которых наступил. Вызывается циклом serve.mjs. */
  async runDue() {
    if (this.running) return;
    this.running = true;
    try {
      const due = this.jobs.filter((j) => j.status === 'scheduled' && j.runAt <= Date.now());
      for (const job of due) await this.runJob(job);
    } finally {
      this.running = false;
    }
  }

  async runJob(job) {
    // Задание обновления Open Code CLI выполняет владелец установки: worker от имени ocworker
    // не может поставить пакет в /opt/ocw-tools (нужен root). Самостоятельно оно не выполняется.
    if (job.kind === OPENCODE_UPDATE_KIND) {
      job.lastError = 'Задание выполняет владелец установки (нужен root): npm install воркер не запускает';
      job.updatedAt = Date.now();
      this.save();
      return job;
    }
    // Повторная проверка на момент запуска: файл заданий мог измениться с момента создания.
    const verdict = checkCommand({ command: job.command, args: job.args, cwd: job.cwd });
    job.status = 'running';
    job.lastRunAt = Date.now();
    job.runs += 1;
    this.save();
    if (!verdict.ok) {
      job.status = 'failed';
      job.lastError = `Команда отклонена при запуске: ${verdict.error}`;
      job.lastResult = null;
      this.afterRun(job);
      return;
    }
    try {
      if (usesWeeklyAudit(job, this.config.weeklyWorkspaceAuditJobId)) {
        if (externalWeekly(this.config)) throw Error('Еженедельную проверку выполняет системный таймер');
        checkWeeklyJob(job, this.jobs, this.config);
        let tasks;
        try {
          tasks = this.listTasks();
        } catch {
          throw new Error('Состояние попыток недоступно');
        }
        const report = await auditProjects(this.config.projects, tasks, job.lastRunAt + job.timeoutMs);
        job.lastResult = {
          startedAt: job.lastRunAt,
          finishedAt: Date.now(),
          code: report.complete ? 0 : 1,
          audit: report,
        };
        job.lastError = report.complete ? null : 'Не все рабочие деревья удалось проверить';
        job.status = report.complete ? 'done' : 'failed';
        this.afterRun(job);
        return;
      }
      // Задание — во временном scope: потомки не остаются в cgroup API (dev #751).
      const result = await runScoped(job.command, job.args, {
        timeout: job.timeoutMs,
        cwd: job.cwd,
        allowFailure: true,
      });
      job.lastResult = {
        startedAt: job.lastRunAt,
        finishedAt: Date.now(),
        code: result.code,
        signal: result.signal ?? null,
        timedOut: result.timedOut === true,
        stdout: truncate(result.stdout, MAX_OUTPUT),
        stderr: truncate(result.stderr, 4000),
      };
      job.lastError = result.timedOut ? `Таймаут ${Math.round(job.timeoutMs / 1000)} с` : null;
      job.status = !result.timedOut && result.code === 0 ? 'done' : 'failed';
    } catch (e) {
      job.status = 'failed';
      job.lastError = e.message;
      job.lastResult = { startedAt: job.lastRunAt, finishedAt: Date.now(), code: null, error: e.message };
    }
    this.afterRun(job);
  }

  afterRun(job) {
    if (job.everyMs) {
      job.status = 'scheduled';
      job.runAt = Date.now() + job.everyMs;
    }
    this.save();
  }
}
