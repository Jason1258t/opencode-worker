import { ENGINEERING_PROFILE, validateEngineeringScope } from './src/common/index.mjs';
import { createTaskServiceClient, isTaskServiceInvocationScope } from './task-service-client.mjs';
import { createTerminalReconciliation } from './terminal-reconciliation.mjs';
import { isDeepStrictEqual } from 'node:util';

// Только для изолированного контроллера #1048. У runner нет доступа к контроллеру и источнику свидетельств.
// readTrustedLaunch читает защищённую запись живого запуска под отдельной учётной записью.
export async function registerTaskServiceAdmission({
  controller,
  taskService,
  readTrustedLaunch,
  readLaunchAuthorization,
}) {
  const before = structuredClone(await readTrustedLaunch());
  if (!before?.launch || !before?.request) throw Error('Нет доверенной записи запуска');
  const { ref, devId, launch, request } = before;
  const { queueId, generation, attempt, project, claimIdentity, expectedRev, executorId, profileId } = request;
  if (
    !Number.isSafeInteger(expectedRev + 1) ||
    expectedRev < 1 ||
    !Number.isSafeInteger(devId) ||
    devId < 1 ||
    launch.admission?.project !== project ||
    launch.admission.devId !== devId ||
    launch.admission.generation !== generation ||
    launch.admission.attempt !== attempt ||
    !ref.endsWith(':' + devId)
  )
    throw Error('Неверная привязка запуска');
  const inspection = await taskService.inspectStart(ref, devId, structuredClone(request));
  const expected = {
    schema: 1,
    state: 'current',
    holder: 'ocworker',
    devId,
    project,
    queueId,
    generation,
    attempt,
    claimIdentity,
    committedRev: expectedRev + 1,
  };
  if (
    !isDeepStrictEqual(inspection, { recoveryOnly: true, startReceipt: expected }) ||
    !isDeepStrictEqual(before, await readTrustedLaunch())
  )
    throw Error('Свидетельство запуска изменилось');
  // Сам контроллер вновь сверяет неизменяемую область, срок, идентификаторы systemd и номер попытки.
  const launchAuthorization =
    profileId === ENGINEERING_PROFILE && readLaunchAuthorization ? await readLaunchAuthorization(before) : undefined;
  return controller.recordAdmission({
    launch,
    startReceipt: expected,
    queuedRev: expectedRev,
    executorId,
    profileId,
    ...(launchAuthorization && { launchAuthorization }),
  });
}

// Контроллер получает только операции сверки. Маршрутов запуска или повторного захвата здесь нет.
export function createTaskServiceReconciliation({ url, token, ref, devId, request }) {
  const { project, queueId, generation, attempt, claimIdentity, expectedRev, executorId } = request;
  const binding = structuredClone(request);
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (
    ![devId, generation, attempt, expectedRev].every((x) => Number.isSafeInteger(x) && x > 0) ||
    ![queueId, claimIdentity].every((x) => typeof x === 'string' && uuid.test(x)) ||
    typeof ref !== 'string' ||
    !/^tfc:[\w.-]+\/[\w.-]+:\d+$/.test(ref) ||
    !ref.endsWith(':' + devId)
  )
    throw Error('Неверная область контроллера');
  const { inspectStart } = createTaskServiceClient({ url, token, project, instanceId: executorId, timeoutMs: 3000 });
  const base = new URL(url).origin;
  const path = '/tasks/' + encodeURIComponent(ref) + '/';
  const prefix = 'tasks/' + devId + '/';
  const invalid = () => {
    throw Error('Запрос вне области сверки');
  };
  async function send(method, endpoint, payload) {
    let target;
    if (method === 'GET' && endpoint === 'worker/reconciliation-capability')
      target = '/tasks/reconciliation-capability';
    else {
      if (!endpoint.startsWith(prefix)) invalid();
      const resource = endpoint.slice(prefix.length);
      if (method === 'GET') {
        if (
          ![
            'reconciliation-fence?claimIdentity=' + claimIdentity,
            'reconciliation-control?claimIdentity=' + claimIdentity,
          ].includes(resource) &&
          !(
            resource.startsWith('reconcile-receipt?completionId=') &&
            uuid.test(resource.slice('reconcile-receipt?completionId='.length))
          )
        )
          invalid();
      } else if (
        method !== 'POST' ||
        !['reconciliation-arm', 'reconciliation-revoke', 'reconcile-attempt-ordered'].includes(resource) ||
        payload?.claimIdentity !== claimIdentity ||
        payload.queueId !== queueId ||
        payload.generation !== generation ||
        payload.attempt !== attempt ||
        payload.baseRev !== expectedRev + 1
      )
        invalid();
      target = path + resource;
    }
    return exchange(base, token, method, target, payload);
  }
  const { negotiate, readFence, readReceipt, deliver, revoke } = createTerminalReconciliation({
    enabled: true,
    orderedControl: true,
    send,
  });
  const scoped = (fn, isIntent) => async (input) => {
    if (
      input?.devId !== devId ||
      input.queueId !== queueId ||
      input.claimIdentity !== claimIdentity ||
      input.generation !== generation ||
      input.attempt !== attempt ||
      (isIntent
        ? input.baseRev !== expectedRev + 1
        : input.committedRev !== expectedRev + 1 || input.holder !== 'ocworker' || input.project !== project)
    )
      invalid();
    return fn(structuredClone(input));
  };
  return {
    negotiate,
    readFence: scoped(readFence, false),
    readReceipt: scoped(readReceipt, true),
    deliver: scoped(deliver, true),
    revoke: scoped(revoke, false),
    async inspectStart(taskRef, id, params) {
      if (taskRef !== ref || id !== devId || !isDeepStrictEqual(binding, params)) invalid();
      return inspectStart(ref, devId, binding);
    },
  };
}

async function exchange(base, token, method, target, payload) {
  const response = await fetch(base + target, {
    method,
    signal: AbortSignal.timeout(3000),
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, 'Task-Service-Version': 'v1', 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > 16384) throw Error('Слишком большой ответ сверки');
    chunks.push(chunk);
  }
  return { status: response.status, body: size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null };
}

function factoryScope(executorId, profileId, admissionNote) {
  if (
    !isTaskServiceInvocationScope(executorId, profileId) ||
    (['bounded-docs-review-v1', ENGINEERING_PROFILE].includes(profileId) &&
      (typeof admissionNote !== 'string' ||
        !admissionNote.trim() ||
        admissionNote.trim() !== admissionNote ||
        admissionNote.includes('\0') ||
        Buffer.byteLength(admissionNote) > 1024))
  )
    throw Error('Неверная фиксированная область запуска');
}

// Только изолированный профиль PR82. Авторизацию каждой операции проверяет сервер.
export function createOrdinaryTaskServiceReconciliation({
  url,
  token,
  launch,
  project,
  refPrefix,
  executorId = 'freellmapi',
  profileId = 'ordinary-local-code-v1',
  admissionNote,
  engineeringRequest,
}) {
  factoryScope(executorId, profileId, admissionNote);
  const engineering = profileId === ENGINEERING_PROFILE;
  if (
    engineering
      ? !engineeringRequest ||
        engineeringRequest.project !== project ||
        engineeringRequest.executorId !== executorId ||
        engineeringRequest.note !== admissionNote ||
        engineeringRequest.profileId !== profileId
      : engineeringRequest !== undefined
  )
    throw Error('Неверный инженерный scope');
  const controller = createTaskServiceClient({ url, token, project, instanceId: executorId });
  if (typeof refPrefix !== 'string' || !/^tfc:[\w.-]+\/[\w.-]+:$/.test(refPrefix))
    throw Error('Неверная область TaskService');
  const base = new URL(url).origin;
  async function send(method, endpoint, payload) {
    if (method === 'GET' && endpoint === 'worker/reconciliation-capability') {
      const response = await exchange(base, token, method, '/tasks/reconciliation-capability');
      return response.body?.reconciliation?.admittedLaunch === 'invocation-v1' ? response : { status: 404 };
    }
    const match = /^tasks\/([1-9]\d*)\/(.+)$/.exec(endpoint);
    if (!match || !Number.isSafeInteger(Number(match[1]))) throw Error('Неверная задача');
    const [, id, resource] = match;
    const allowed =
      method === 'POST'
        ? [
            'reconciliation-evidence',
            'reconciliation-stop-evidence',
            'reconciliation-arm',
            'reconciliation-revoke',
            ...(engineering ? ['reconciliation-no-start'] : []),
            'reconcile-attempt-ordered',
          ].includes(resource)
        : method === 'GET' &&
          /^(?:(?:reconciliation-fence|reconciliation-control)\?claimIdentity|reconcile-receipt\?completionId)=[a-f0-9-]{36}$/.test(
            resource,
          );
    if (!allowed) throw Error('Запрос вне протокола v3');
    return exchange(base, token, method, '/tasks/' + encodeURIComponent(refPrefix + id) + '/' + resource, payload);
  }
  const protocol = createTerminalReconciliation({
    enabled: true,
    orderedControl: true,
    exclusiveLaunch: true,
    signedEvidence: true,
    engineeringEvidence: engineering,
    send,
  });
  function params(x, branch, invocation) {
    if (
      x.project !== project ||
      x.holder !== 'ocworker' ||
      !Number.isSafeInteger(x.devId) ||
      x.devId < 1 ||
      typeof branch !== 'string' ||
      !branch.trim() ||
      branch.trim() !== branch ||
      typeof invocation !== 'string'
    )
      invalid();
    const request = {
      queueId: x.queueId,
      generation: x.generation,
      attempt: x.attempt,
      claimIdentity: x.claimIdentity,
      expectedRev: x.baseRev,
      executorId,
      profileId,
      ...(admissionNote !== undefined && { note: admissionNote }),
      branch,
      invocation,
      ...(engineering && { engineeringScope: validateEngineeringScope(engineeringRequest, x.devId) }),
    };
    if (engineering && !isDeepStrictEqual({ ...request, project }, engineeringRequest)) invalid();
    return request;
  }
  function invalid() {
    throw Error('Неверная область запуска v3');
  }
  return {
    ...protocol,
    async neverStart(devId, request) {
      if (!engineering || !isDeepStrictEqual(request, engineeringRequest)) invalid();
      validateEngineeringScope(request, devId);
      try {
        const cap = await send('GET', 'worker/reconciliation-capability');
        if (cap.status !== 200 || cap.body?.reconciliation?.noStartFence !== 'never-admitted-v1')
          return { state: 'unknown' };
        const { claimIdentity, invocation } = request;
        const response = await send('POST', 'tasks/' + devId + '/reconciliation-no-start', {
          claimIdentity,
          invocation,
        });
        const value = response.body;
        if (
          response.status !== 200 ||
          !isDeepStrictEqual(value, {
            state: 'never-admitted',
            claimIdentity,
            invocation,
            recordedAt: value?.recordedAt,
          }) ||
          !Number.isSafeInteger(value.recordedAt) ||
          value.recordedAt <= 0
        )
          return { state: 'unknown' };
        return value;
      } catch {
        // The server fence is create-once and idempotent on this EXACT claim.
        // A lost response must not be interpreted as a committed fence.
        return { state: 'unknown' };
      }
    },
    async readStart(x) {
      try {
        const result = await controller.inspectStart(refPrefix + x.devId, x.devId, params(x, x.branch, x.invocation));
        return result.startReceipt;
      } catch {
        return null;
      }
    },
    async startExclusive(expected, branch, invocation, saveAdmission) {
      const x = structuredClone(expected);
      if (x.executorId !== executorId || x.profileId !== profileId || typeof saveAdmission !== 'function')
        return { state: 'rejected' };
      const request = params(x, branch, invocation);
      if ((await protocol.negotiate()) !== 'v3') return { state: 'disabled' };
      const ref = refPrefix + x.devId;
      try {
        return await launch(ref, x.devId, request, saveAdmission);
      } catch {
        /* Нет разрешения на исполнение после неопределённого ответа. */
      }
      return { state: 'unknown' };
    },
  };
}

// На стенде соединяется с контроллером в памяти. В рабочем процессе нужен отдельный канал.
export function createTaskServiceLauncher({
  url,
  token,
  project,
  executorId = 'freellmapi',
  profileId = 'ordinary-local-code-v1',
  admissionNote,
  engineeringRequest,
}) {
  factoryScope(executorId, profileId, admissionNote);
  const launcher = createTaskServiceClient({
    url,
    token,
    project,
    instanceId: executorId,
    ...(profileId === ENGINEERING_PROFILE && { readRetries: 1 }),
  });
  async function phase(name, action) {
    try {
      return await action();
    } catch (error) {
      // Preserve only closed diagnostic fields; the service logger never
      // exposes response bodies, URL/query, authorization or arbitrary errors.
      const safe = new Error('TaskService launcher held');
      safe.launchPhase = name;
      if (Number.isSafeInteger(error?.statusCode)) safe.statusCode = error.statusCode;
      if (['timeout', 'network', 'unknown', 'http-or-response'].includes(error?.transportClass))
        safe.transportClass = error.transportClass;
      throw safe;
    }
  }
  return async (ref, devId, params, saveAdmission) => {
    const request = structuredClone(params);
    if (
      request.executorId !== executorId ||
      (profileId === ENGINEERING_PROFILE
        ? !isDeepStrictEqual(request, engineeringRequest)
        : engineeringRequest !== undefined) ||
      request.profileId !== profileId ||
      (admissionNote !== undefined && request.note !== admissionNote) ||
      typeof saveAdmission !== 'function'
    )
      return { state: 'rejected' };
    const current = await phase('preflight-read', () => launcher.get(ref));
    if (current._externalDevId !== devId || !request.invocation) return { state: 'rejected' };
    const { startReceipt: receipt } = await phase('start-write-or-readback', () => launcher.start(current, request));
    if ((await saveAdmission(Object.freeze(receipt))) !== true) return { state: 'held' };
    const granted = await phase('consume-write-or-readback', () => launcher.consumeLaunch(ref, devId, request));
    if (!isDeepStrictEqual(granted.startReceipt, receipt)) return { state: 'held' };
    return { state: 'started', receipt };
  };
}
