import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, readEnvironment } from './config.mjs';
import { ordinaryTaskService, ordinarySourceMarker, validateOrdinaryProjects } from './ordinary-task-service.mjs';
import { ordinaryScopeDigest } from './ordinary-execution.mjs';
import { checkBoundedExecutorAdmission } from './bounded-executor-admission.mjs';
import { readRegistrationFile } from './supervised-registration.mjs';
import { selectSupervisedWork } from './supervised-runtime.mjs';
const deny = () => {
  throw Error('Пул не подтверждён');
};

// Динамический выбор предшествует выдаче разрешений. Матрица не выдаёт права на запуск.
export function planPool({ tasks, rows, config, ready, allowed, now, expiresAt }) {
  if (
    !Array.isArray(ready) ||
    ready.length > 2 ||
    new Set(ready.map((x) => x.id)).size !== ready.length ||
    !Array.isArray(allowed) ||
    !allowed.length ||
    allowed.some((x) => !Number.isSafeInteger(x) || x <= 0) ||
    new Set(rows.map((x) => x.id)).size !== rows.length ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now
  )
    deny();
  const candidates = new Map();
  const lanes = ready.map((executor) => {
    const executorId = executor.id;
    return {
      executorId,
      accepts(task) {
        if (!allowed.includes(task.devId) || tasks.some((t) => t.devId === task.devId && t.attempts.length))
          return false;
        const row = rows.find((x) => x.id === task.devId);
        if (!row) return false;
        const project = config.projects[task.project];
        const profile = project?.ordinaryEngineering ?? project?.ordinaryFree;
        if (!profile) return false;
        const grant = {
          version: 1,
          executorId,
          model: executor.model,
          transport: executor.transport,
          scopeDigest: ordinaryScopeDigest(task.project, profile),
          queueId: task.id,
          devId: task.devId,
          project: task.project,
          generation: task.queueGeneration,
          trackerRev: row.rev,
          expiresAt,
        };
        const policy = checkBoundedExecutorAdmission({ config, project, task, row, executor, grant, now });
        if (!policy.ok) return false;
        candidates.set(task.id, { grant, policy });
        return true;
      },
    };
  });
  return selectSupervisedWork(tasks, lanes).map(({ task }) => candidates.get(task.id));
}
async function inspect(file) {
  if (!process.getuid()) deny();
  const config = loadConfig(file);
  if (!config.strictDirectPanel || !config.ordinaryTaskService || config.ordinaryTaskService.observeOnly) deny();
  validateOrdinaryProjects(config);
  const tracker = ordinaryTaskService(config, readEnvironment(config.environmentFile));
  const rows = await tracker.queued();
  const { ready, allowed, expiresAt } = readRegistrationFile('/var/lib/ocw-supervised/window.json', 0, 4096).data;
  const db = new DatabaseSync(join(config.stateDir, 'queue.db'), { readOnly: true });
  try {
    db.exec('BEGIN');
    const get = (k) => db.prepare('select value from settings where key=?').get(k)?.value;
    if (get('paused') !== 'true' || get('ordinary-task-service') !== ordinarySourceMarker(config.ordinaryTaskService))
      deny();
    const tasks = db
      .prepare(
        config.ordinaryTaskService.engineering
          ? 'select data from tasks order by coalesce(queue_at,created),case when queue_at is not null then dev_id end,rowid'
          : 'select data from tasks order by coalesce(queue_at,created),rowid',
      )
      .all()
      .map((row) => JSON.parse(row.data));
    if (tasks.some((x) => x.status === 'running')) deny();
    const version = db.prepare('select version from control_state where id=1').get().version;
    const eligible = ready.filter((x) => get('executor-paused:' + x.id) !== 'true');
    const plans = planPool({ tasks, rows, config, ready: eligible, allowed, expiresAt, now: Date.now() });
    return { taskServiceStateVersion: version + 1, plans };
  } finally {
    db.close();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) deny();
    console.log(JSON.stringify(await inspect(process.argv[2])));
  } catch {
    console.error('Не подтверждён выбор из очереди');
    process.exitCode = 78;
  }
}
