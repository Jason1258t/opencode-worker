import { ENGINEERING_PROFILE, validateEngineeringScope } from './src/common/index.mjs';
// Изолированный клиент контракта task-service/v1. Не заменяет допуск исполнителя.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const version = 'task-service/v1';
const maxBytes = 8 * 1024 * 1024;
function valid(condition) {
  if (!condition) throw Error('Неверные данные TaskService v1');
}
function taskPath(id) {
  valid(typeof id === 'string' && id.trim() && id !== '.' && id !== '..' && id !== 'capabilities');
  return '/tasks/' + encodeURIComponent(id);
}
function task(value, id, project) {
  valid(
    value?.apiVersion === version &&
      Number.isSafeInteger(value.rev) &&
      value.rev > 0 &&
      typeof value.state === 'string',
  );
  taskPath(value.id);
  valid((!id || id === value.id) && value.project === project);
  return value;
}
async function readJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    valid(size <= maxBytes);
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  valid(value?.apiVersion === version && !value.error && value.ok !== false);
  return value;
}

// Точные протокольные сочетания; это не runtime или разрешение исполнения.
export function isTaskServiceInvocationScope(executorId, profileId) {
  return (
    (executorId === 'freellmapi' && profileId === 'ordinary-local-code-v1') ||
    (['main', 'freellmapi'].includes(executorId) && ['bounded-docs-review-v1', ENGINEERING_PROFILE].includes(profileId))
  );
}

function taskServiceTransport({ url, token, timeoutMs = 10000, readRetries = 0 }) {
  const base = new URL(url);
  valid(
    (base.protocol === 'https:' || (base.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(base.hostname))) &&
      base.pathname === '/' &&
      !base.username &&
      !base.password &&
      !base.search &&
      !base.hash,
  );
  valid(typeof token === 'string' && token.trim());
  valid(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000);
  valid(Number.isInteger(readRetries) && readRetries >= 0 && readRetries <= 2);
  async function once(path, method = 'GET', body) {
    let status;
    try {
      const response = await fetch(base.origin + path, {
        method,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: method === 'GET' && readRetries > 0 ? 'manual' : 'error',
        headers: { Authorization: 'Bearer ' + token, 'Task-Service-Version': 'v1', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      status = response.status;
      if (!response.ok) {
        await response.body?.cancel();
        throw Error();
      }
      return await readJson(response);
    } catch (error) {
      const code = error?.cause?.code;
      const transportClass = status
        ? 'http-or-response'
        : error?.name === 'TimeoutError' || error?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT'
          ? 'timeout'
          : ['ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND'].includes(code)
            ? 'network'
            : 'unknown';
      throw Object.assign(Error('Ошибка TaskService ' + method + (status ? ' HTTP ' + status : '')), {
        statusCode: status,
        delivery: method === 'GET' ? 'read' : 'unknown',
        transportClass,
      });
    }
  }
  return async function call(path, method = 'GET', body) {
    for (let n = 0; ; n++) {
      try {
        return await once(path, method, body);
      } catch (error) {
        // Retry only independent read transport failure or HTTP 5xx. Auth,
        // conflicts, malformed HTTP200 and every mutation remain single-shot.
        if (
          method !== 'GET' ||
          n >= readRetries ||
          !(error.statusCode === undefined || (error.statusCode >= 500 && error.statusCode < 600))
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 300 * (n + 1)));
      }
    }
  };
}

// One canonical queue read, not a series of independently filtered project reads.
// This capability has no mutation methods and never relaxes a project-bound client.
export function createTaskServiceQueueReader(options) {
  const call = taskServiceTransport(options);
  return {
    async get(id) {
      const row = await call(taskPath(id));
      return task(row, id, row.project);
    },
    async openPage(offset = 0) {
      const limit = 200;
      valid(Number.isSafeInteger(offset) && offset >= 0);
      const page = await call('/tasks?' + new URLSearchParams({ state: 'open', sort: 'created_at', limit, offset }));
      valid(Array.isArray(page.tasks) && page.tasks.length <= limit && page.count === page.tasks.length);
      return page.tasks.map((row) => {
        task(row, null, row.project);
        valid(row.state === 'open');
        return row;
      });
    },
    async queued() {
      const limit = 1000;
      const page = await call(
        '/tasks?' + new URLSearchParams({ state: 'queued', sort: 'queued_at', limit, offset: 0 }),
      );
      valid(Array.isArray(page.tasks) && page.count === page.tasks.length && page.tasks.length < limit);
      return page.tasks.map((row) => {
        task(row, null, row.project);
        valid(row.state === 'queued');
        return row;
      });
    },
  };
}

export function createTaskServiceClient({ project, instanceId, ...options }) {
  valid([project, instanceId].every((x) => typeof x === 'string' && x.trim()));
  const call = taskServiceTransport(options);
  const get = async (id) => task(await call(taskPath(id)), id, project);
  async function write(id, op, body, method = 'POST') {
    try {
      return task(await call(taskPath(id) + op, method, body), id, project);
    } catch (error) {
      error.delivery = 'unknown';
      throw error;
    }
  }
  function lease(current) {
    task(current, null, project);
    valid(
      ['claimed', 'in-progress'].includes(current.state) &&
        typeof current.claimId === 'string' &&
        current.claimId &&
        current.claimExpiresAt > Date.now(),
    );
    return current.claimId;
  }
  async function admission(
    ref,
    devId,
    recovery,
    {
      queueId,
      generation,
      attempt,
      claimIdentity,
      expectedRev,
      executorId,
      profileId,
      branch,
      note,
      invocation,
      engineeringScope,
    },
  ) {
    const path = taskPath(ref);
    valid(Number.isSafeInteger(devId) && devId > 0 && ref.endsWith(':' + devId));
    valid(Number.isSafeInteger(expectedRev) && expectedRev > 0 && Number.isSafeInteger(expectedRev + 1));
    valid(Number.isSafeInteger(generation) && generation > 0);
    valid(Number.isSafeInteger(attempt) && attempt > 0 && uuid.test(queueId) && uuid.test(claimIdentity));
    valid([executorId, profileId].every((v) => typeof v === 'string' && v.trim()));
    if (invocation !== undefined)
      valid(
        typeof invocation === 'string' && uuid.test(invocation) && isTaskServiceInvocationScope(executorId, profileId),
      );
    const body = {
      invocation,
      queueId,
      generation,
      attempt,
      claimIdentity,
      project,
      expectedRev,
      executorId,
      profileId,
      branch,
      note,
    };
    if (profileId === ENGINEERING_PROFILE) {
      valid(invocation !== undefined);
      body.engineeringScope = validateEngineeringScope({ ...body, engineeringScope }, devId);
    } else valid(engineeringScope === undefined);
    let result;
    if (recovery === 'consume') {
      valid(invocation !== undefined);
      result = await call(path + '/reconcile-launch', 'POST', body);
      valid(result.launch?.invocation === invocation && result.launch.claimIdentity === claimIdentity);
    } else if (recovery) result = await call(path + '/inspect-start', 'POST', body);
    else {
      try {
        result = await call(path + '/start', 'POST', body);
      } catch (error) {
        // Не повторяем запись после потери ответа. Запрос квитанции заново проверяет паузу.
        if (error.statusCode >= 300 && error.statusCode < 500 && error.statusCode !== 408) throw error;
        result = await call(path + '/start-receipt', 'POST', body);
      }
    }
    const { task: row, startReceipt: r } = result;
    if (
      (recovery === true ? result.recoveryOnly !== true : Object.hasOwn(result, 'recoveryOnly')) ||
      (branch !== undefined && row?.branch !== branch) ||
      !r ||
      Object.keys(r).sort().join(',') !==
        'attempt,claimIdentity,committedRev,devId,generation,holder,project,queueId,schema,state' ||
      r.schema !== 1 ||
      r.state !== 'current' ||
      r.devId !== devId ||
      r.project !== project ||
      r.queueId !== queueId ||
      r.generation !== generation ||
      r.attempt !== attempt ||
      r.claimIdentity !== claimIdentity ||
      r.committedRev !== expectedRev + 1 ||
      r.holder !== 'ocworker' ||
      row?.id !== devId ||
      row.rev !== r.committedRev ||
      row.status !== 'doing' ||
      row.assignee !== r.holder ||
      row.project !== project ||
      row.queueGeneration !== generation
    )
      throw Object.assign(Error('Не подтверждён точный запуск TaskService'), {
        delivery: 'unknown',
        code: 'ORDINARY_ADMISSION_INVALID_RECEIPT',
      });
    return recovery === true ? { recoveryOnly: true, startReceipt: r } : result;
  }
  return {
    get,
    capabilities: () => call('/tasks/capabilities'),
    async queued({ limit = 100, offset = 0 } = {}) {
      valid(Number.isSafeInteger(limit) && limit > 0 && Number.isSafeInteger(offset) && offset >= 0);
      const page = await call(
        '/tasks?' + new URLSearchParams({ state: 'queued', sort: 'queued_at', project, limit, offset }),
      );
      valid(Array.isArray(page.tasks) && page.tasks.length <= limit);
      return page.tasks.map((row) => {
        task(row, null, project);
        valid(row.state === 'queued');
        return row;
      });
    },
    async create({ title, body, kind, priority, idempotencyKey }) {
      valid(typeof idempotencyKey === 'string' && idempotencyKey);
      return task(
        await call('/tasks', 'POST', { title, body, kind, priority, idempotencyKey, project, state: 'open' }),
        null,
        project,
      );
    },
    queue(current) {
      task(current, null, project);
      valid(current.state === 'open' && current.workerMayTake === true);
      return write(current.id, '', { expectedRev: current.rev, state: 'queued' }, 'PATCH');
    },
    prepareDependencies(current, { projects, idempotencyKey }) {
      task(current, null, project);
      valid(Array.isArray(projects) && projects.includes(project) && idempotencyKey);
      return write(current.id, '/prepare', {
        expectedRev: current.rev,
        projects,
        executor: instanceId,
        idempotencyKey,
      });
    },
    note(current, text) {
      task(current, null, project);
      valid(typeof text === 'string' && text.trim());
      return call(taskPath(current.id) + '/journal', 'POST', { kind: 'note', text });
    },
    async start(current, params) {
      task(current, null, project);
      valid(
        current.state === 'queued' &&
          current.workerMayTake === true &&
          current.rev === params.expectedRev &&
          current.queueGeneration === params.generation,
      );
      return admission(current.id, current._externalDevId, false, params);
    },
    consumeLaunch(ref, devId, params) {
      return admission(ref, devId, 'consume', params);
    },
    inspectStart(ref, devId, params) {
      return admission(ref, devId, true, params);
    },
    // Аренда v1 не подтверждает право запуска кода.
    async claim(current, { claimId, claimTtl = 600000, idempotencyKey }) {
      task(current, null, project);
      valid(
        current.state === 'queued' &&
          current.workerMayTake === true &&
          (!current.executor || current.executor === instanceId),
      );
      valid(typeof claimId === 'string' && claimId && idempotencyKey && Number.isSafeInteger(claimTtl) && claimTtl > 0);
      const row = await write(current.id, '/claim', { claimId, claimTtl, instanceId, idempotencyKey });
      valid(lease(row) === claimId);
      return row;
    },
    async heartbeat(current, { claimTtl = 600000, idempotencyKey }) {
      valid(idempotencyKey && Number.isSafeInteger(claimTtl) && claimTtl > 0);
      const claimId = lease(current);
      const row = await write(current.id, '/heartbeat', { claimId, claimTtl, idempotencyKey });
      valid(lease(row) === claimId);
      return row;
    },
    async finish(current, { report, idempotencyKey }) {
      valid(typeof report === 'string' && report.trim() && idempotencyKey);
      const row = await write(current.id, '/finish', { claimId: lease(current), result: report, idempotencyKey });
      valid(row.state === 'finished' && !row.claimId);
      return row;
    },
    async release(current, { idempotencyKey }) {
      valid(idempotencyKey);
      const row = await write(current.id, '/release', { claimId: lease(current), idempotencyKey });
      valid(['open', 'released'].includes(row.state) && !row.claimId);
      return row;
    },
  };
}
