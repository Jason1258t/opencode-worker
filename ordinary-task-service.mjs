import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  loadEngineeringMigration,
  migrationMarker,
  migrationDigest,
  registeredPreviousReady,
} from './src/common/index.mjs';
import { createTaskServiceClient, createTaskServiceQueueReader } from './task-service-client.mjs';

const validProject = (project) => typeof project === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(project);

export function ordinaryProjectNames(source) {
  if (
    !source ||
    typeof source !== 'object' ||
    Array.isArray(source) ||
    !/^tfc:[\w.-]+\/[\w.-]+:$/.test(source.refPrefix) ||
    typeof source.url !== 'string'
  )
    throw Error('Неверный источник ordinaryTaskService');
  const keys = Object.keys(source).sort().join(',');
  if (keys === 'project,refPrefix,url' && validProject(source.project)) return [source.project];
  if (
    ((keys === 'observeOnly,projects,refPrefix,url' && source.observeOnly === true) ||
      (keys === 'engineering,projects,refPrefix,url' && source.engineering === true)) &&
    Array.isArray(source.projects) &&
    source.projects.length > 1 &&
    source.projects.length <= 100 &&
    source.projects.every(validProject) &&
    new Set(source.projects).size === source.projects.length
  )
    return [...source.projects].sort();
  throw Error('Неверные проекты ordinaryTaskService');
}

// Retain the exact marker of the existing single-project queue. Expanding it
// requires a different stateDir; never reinterpret an old admission or attempt.
export function ordinarySourceMarker(source) {
  if (!source) return undefined;
  const projects = ordinaryProjectNames(source);
  return JSON.stringify([
    source.url,
    source.project ?? projects,
    source.refPrefix,
    ...(source.observeOnly ? ['observe-only'] : source.engineering ? ['engineering-v1'] : []),
  ]);
}

export function validateOrdinaryProjects(config) {
  const source = config.ordinaryTaskService;
  const projects = ordinaryProjectNames(source);
  if (
    (!source.project && !config.strictDirectPanel) ||
    JSON.stringify(projects) !== JSON.stringify(Object.keys(config.projects).sort())
  )
    throw Error('Нужны WSS и точный реестр проектов TaskService');
  if (source.project && !config.projects[source.project]?.ordinaryFree)
    throw Error('Нужны WSS и единственный проект ordinaryFree');
  if (
    source.engineering &&
    (!config.nvidiaUnlimitedAdmission || Object.values(config.projects).some((p) => p.ordinaryFree !== undefined))
  )
    throw Error('Нужны отдельные инженерные профили и NVIDIA');
  return projects;
}

export function ordinaryTaskService(config, env) {
  const source = config.ordinaryTaskService;
  const projects = ordinaryProjectNames(source);
  if (env.TFC_PACK_TOKEN || env.TFC_PACK_URL)
    throw Error('Нужен единственный источник ordinaryTaskService без ключей Pack');
  const { refPrefix, url } = source;
  const taskService = source.project
    ? createTaskServiceClient({ url, token: env.OCW_TASK_TOKEN, project: source.project, instanceId: 'freellmapi' })
    : null;
  const queueReader = taskService ?? createTaskServiceQueueReader({ url, token: env.OCW_TASK_TOKEN });
  const ref = (id) => {
    if (!Number.isSafeInteger(id) || id < 1) throw Error('Неверный номер задачи');
    return refPrefix + id;
  };
  function row(task) {
    if (ref(task._externalDevId) !== task.id) throw Error('Чужая задача TaskService');
    if (!source.project && task.project !== null && !validProject(task.project))
      throw Error('Неверный проект карточки TaskService');
    return {
      ...task,
      id: task._externalDevId,
      status: { open: 'todo', claimed: 'doing', 'in-progress': 'doing', finished: 'done' }[task.state] ?? task.state,
      assignee: task.executor,
      ...(source.observeOnly &&
        projects.includes(task.project) &&
        !task.blockedReason && {
          blockedReason: 'Режим наблюдения: для запуска нужен отдельный допуск TaskService',
        }),
    };
  }
  return {
    taskService,
    ...(source.engineering && {
      projectClient(project, token, instanceId) {
        if (!projects.includes(project) || !['main', 'freellmapi'].includes(instanceId))
          throw Error('Не подтверждён проект TaskService');
        return createTaskServiceClient({ url, token, project, instanceId });
      },
    }),
    ref,
    siteUrl: config.trackerSiteUrl,
    enabled: true,
    async queued() {
      const tasks = await queueReader.queued({ limit: 1000 });
      if (tasks.length >= 1000 || new Set(tasks.map((t) => t.id)).size !== tasks.length)
        throw Error('Не подтверждена полная очередь TaskService');
      const rows = tasks.map((t) => {
        if (!Number.isSafeInteger(t.queueGeneration) || t.queueGeneration < 1 || t.workerMayTake !== true)
          throw Error('Нет допуска в очередь TaskService');
        return row(t);
      });
      if (!source.project) {
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i],
            prev = rows[i - 1];
          if (
            !Number.isSafeInteger(r.queuedAt) ||
            r.queuedAt <= 0 ||
            (prev && (prev.queuedAt > r.queuedAt || (prev.queuedAt === r.queuedAt && prev.id >= r.id)))
          )
            throw Error('Не подтверждён общий порядок очереди TaskService');
        }
      }
      return rows;
    },
    async request(method, path) {
      const id = /^tasks\/(\d+)$/.exec(path)?.[1];
      if (method !== 'GET' || !id) throw Error('Операция недоступна для очереди ordinaryTaskService');
      return { task: row(await queueReader.get(ref(Number(id)))) };
    },
    async note(id, text) {
      // The global reader must not infer the destination of a historical write
      // from the latest task project. Supervised reconciliation owns delivery.
      if (!taskService) throw Error('Для записи нужен точный профиль допуска TaskService');
      return taskService.note(await taskService.get(ref(id)), text);
    },
  };
}

// Before constructing Store, refuse any existing directory except one already
// initialized by this exact observation configuration. Never touch old queue DBs.
export function preflightOrdinaryObservation(config, migrationPath) {
  const source = config.ordinaryTaskService;
  if (!source?.observeOnly && !source?.engineering) return;
  const dir = config.stateDir;
  const migration = source.engineering
    ? loadEngineeringMigration(migrationPath, {
        stateDir: dir,
        uid: process.getuid(),
        sourceMarker: ordinarySourceMarker(source),
        queueTtlMs: config.queueOrderTtlMs,
      })
    : null;
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info) {
    if (migration) throw Error('Инженерный stateDir должен быть инициализирован миграцией');
    return;
  }
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw Error('Для наблюдения нужен отдельный закрытый каталог');
  const filename = join(dir, 'queue.db');
  if (!existsSync(filename)) {
    if (migration || readdirSync(dir).length) throw Error('Для наблюдения нужен отдельный пустой каталог');
    return;
  }
  const database = lstatSync(filename);
  if (!database.isFile() || database.uid !== process.getuid() || database.nlink !== 1)
    throw Error('База наблюдения не подтверждена');
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const get = (key) => db.prepare('select value from settings where key=?').get(key)?.value;
    if (migration) {
      if (get(migrationMarker) !== migration.digest) throw Error('Инженерная миграция не совпадает');
      const sql = db.prepare('select id,project,dev_id,status,created,data,queue_at from tasks').all();
      const postAudit = migration.records();
      if (
        migration.gate.seed.some((s) => !sql.some((r) => r.id === s.queueId)) ||
        new Set(sql.map((r) => JSON.stringify([r.dev_id, JSON.parse(r.data).queueGeneration]))).size !== sql.length
      )
        throw Error('Инженерная очередь имеет постороннюю историю');
      for (const { key, value } of db
        .prepare("select key,value from settings where key like 'post-audit-origin:%'")
        .all()) {
        const p = postAudit.find((p) => key === 'post-audit-origin:' + p.seed.queueId);
        if (!p || value !== p.seed.proofSha256 || !sql.some((r) => r.id === p.seed.queueId))
          throw Error('Post-audit origin held');
      }
      for (const row of sql) {
        const post = postAudit.find((p) => p.seed.queueId === row.id);
        const seed = migration.gate.seed.find((s) => s.queueId === row.id) ?? post?.seed;
        const t = JSON.parse(row.data);
        if (t.migrationRegistrationClosure) {
          const successor = postAudit.find(
            (p) => p.proof.predecessor?.registrationOnly?.finalEnvelope.record.candidate.request.queueId === t.id,
          );
          if (
            !successor ||
            !sql.some((r) => r.id === successor.seed.queueId) ||
            !registeredPreviousReady(t, successor.proof.predecessor.registrationOnly) ||
            t.status !== 'cancelled'
          )
            throw Error('Registered-only successor held');
        }
        if (post?.proof.predecessor?.registrationOnly) {
          const old = sql.find(
            (r) => r.id === post.proof.predecessor.registrationOnly.finalEnvelope.record.candidate.request.queueId,
          );
          if (
            !old ||
            old.status !== 'cancelled' ||
            !registeredPreviousReady(JSON.parse(old.data), post.proof.predecessor.registrationOnly)
          )
            throw Error('Registered-only successor held');
        }
        let heldPost = false;
        if (post) {
          const saved = db
            .prepare('select value from settings where key=?')
            .get('post-audit-origin:' + post.seed.queueId)?.value;
          const attempted =
            t.attempts?.length === 1 &&
            t.attempts[0]?.number === 1 &&
            t.attempts[0]?.supervisedId &&
            t.attempts[0]?.ordinaryAdmission?.profileId === 'bounded-engineering-v1' &&
            t.attempts[0]?.ordinaryAdmission?.queueId === seed.queueId &&
            t.attempts[0]?.ordinaryAdmission?.devId === seed.devId &&
            t.attempts[0]?.ordinaryAdmission?.project === seed.project &&
            t.attempts[0]?.ordinaryAdmission?.generation === seed.generation &&
            t.attempts[0]?.ordinaryAdmission?.trackerRev === seed.rev;
          heldPost =
            Array.isArray(t.attempts) &&
            t.attempts.length === 0 &&
            t.trackerQueueHold === true &&
            ['pending', 'blocked', 'cancelled'].includes(t.status) &&
            ['text', 'createdAt', 'trackerKind', 'trackerArea'].every(
              (k) => JSON.stringify(t[k]) === JSON.stringify(post.task[k]),
            );
          if (
            saved !== seed.proofSha256 ||
            t.migrationOrigin?.proofSha256 !== seed.proofSha256 ||
            t.migrationOrigin?.kind !== seed.origin ||
            !Array.isArray(t.attempts) ||
            (t.attempts.length ? !attempted : !heldPost && migrationDigest(JSON.stringify(t)) !== seed.taskSha256)
          )
            throw Error('Post-audit origin held');
        }
        if (
          !seed ||
          row.project !== seed.project ||
          row.dev_id !== seed.devId ||
          row.queue_at !== seed.queuedAt ||
          t.id !== seed.queueId ||
          t.project !== seed.project ||
          t.devId !== seed.devId ||
          t.queueGeneration !== seed.generation ||
          ((migration.gate.mode === 'hold' ||
            (migration.gate.globalHold && seed.origin === 'legacy') ||
            (!heldPost &&
              ['pending', 'blocked'].includes(t.status) &&
              Array.isArray(t.attempts) &&
              !t.attempts.length)) &&
            ((migration.gate.mode === 'hold' && get('paused') !== 'true') ||
              migrationDigest(
                JSON.stringify([row.id, row.project, row.dev_id, row.status, row.created, row.data, row.queue_at]),
              ) !== seed.rowSha256))
        )
          throw Error('Инженерная миграция не совпадает');
      }
    }
    if (
      get('ordinary-task-service') !== ordinarySourceMarker(source) ||
      (source.observeOnly &&
        (get('paused') !== 'true' ||
          get('supervised-pool') !== undefined ||
          db
            .prepare('select data from tasks')
            .all()
            .some(({ data }) => {
              const task = JSON.parse(data);
              return task.status === 'running' || task.attempts.length;
            })))
    )
      throw Error('Для наблюдения требуется отдельный stateDir без попыток');
  } finally {
    db.close();
  }
  return migration;
}

export function fenceOrdinarySource(store, source) {
  const name = 'ordinary-task-service';
  const marker = store.getSetting(name);
  const value = ordinarySourceMarker(source);
  if (marker !== undefined && marker !== value) throw Error('Для смены источника требуется отдельный stateDir');
  if (source?.observeOnly && store.list().some((task) => task.status === 'running' || task.attempts.length))
    throw Error('Каталог наблюдения содержит попытки; нужна ручная сверка');
  if (source?.observeOnly && marker && !store.paused()) throw Error('Каталог наблюдения должен оставаться на паузе');
  if (source?.engineering && (marker === undefined || store.getSetting(migrationMarker) === undefined))
    throw Error('Инженерная очередь требует проверенную миграцию');
  if (marker === undefined && source) {
    if (store.list().length) throw Error('ordinaryTaskService требует отдельный stateDir');
    if (source.observeOnly || source.engineering) store.pause(true);
    store.insertSetting(name, value);
  }
}
