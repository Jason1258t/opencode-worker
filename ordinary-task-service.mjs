import { createTaskServiceClient } from './task-service-client.mjs';

// Ограниченный режим: одна очередь, один проект, только профили ordinaryFree.
export function ordinaryTaskService(config, env) {
  const source = config.ordinaryTaskService;
  if (
    !source ||
    typeof source !== 'object' ||
    Object.keys(source).sort().join(',') !== 'project,refPrefix,url' ||
    !/^tfc:[\w.-]+\/[\w.-]+:$/.test(source.refPrefix) ||
    env.TFC_PACK_TOKEN ||
    env.TFC_PACK_URL
  )
    throw Error('Нужен единственный источник ordinaryTaskService без ключей Pack');
  const { project, refPrefix, url } = source;
  const taskService = createTaskServiceClient({ url, token: env.OCW_TASK_TOKEN, project, instanceId: 'freellmapi' });
  const ref = (id) => {
    if (!Number.isSafeInteger(id) || id < 1) throw Error('Неверный номер задачи');
    return refPrefix + id;
  };
  function row(task) {
    if (ref(task._externalDevId) !== task.id) throw Error('Чужая задача TaskService');
    return {
      ...task,
      id: task._externalDevId,
      status: { open: 'todo', claimed: 'doing', 'in-progress': 'doing', finished: 'done' }[task.state] ?? task.state,
      assignee: task.executor,
    };
  }
  return {
    taskService,
    ref,
    siteUrl: config.trackerSiteUrl,
    enabled: true,
    async queued() {
      const tasks = await taskService.queued({ limit: 1000 });
      if (tasks.length >= 1000 || new Set(tasks.map((t) => t.id)).size !== tasks.length)
        throw Error('Не подтверждена полная очередь TaskService');
      return tasks.map((t) => {
        if (!Number.isSafeInteger(t.queueGeneration) || t.queueGeneration < 1 || t.workerMayTake !== true)
          throw Error('Нет допуска в очередь TaskService');
        return row(t);
      });
    },
    async request(method, path) {
      const id = /^tasks\/(\d+)$/.exec(path)?.[1];
      if (method !== 'GET' || !id) throw Error('Операция недоступна для очереди ordinaryTaskService');
      return { task: row(await taskService.get(ref(Number(id)))) };
    },
    async note(id, text) {
      return taskService.note(await taskService.get(ref(id)), text);
    },
  };
}

export function fenceOrdinarySource(store, source) {
  const name = 'ordinary-task-service';
  const marker = store.db.prepare('SELECT value FROM settings WHERE key=?').get(name);
  const value = source && JSON.stringify([source.url, source.project, source.refPrefix]);
  if (marker && marker.value !== value) throw Error('Для смены источника требуется отдельный stateDir');
  if (!marker && source) {
    if (store.list().length) throw Error('ordinaryTaskService требует отдельный stateDir');
    store.db.prepare('INSERT INTO settings VALUES (?,?)').run(name, value);
  }
}
