import { createTaskServiceClient } from './task-service-client.mjs';
import { createTerminalReconciliation } from './terminal-reconciliation.mjs';
import { isDeepStrictEqual } from 'node:util';

// Только для изолированного контроллера #1048. У runner нет доступа к контроллеру и источнику свидетельств.
// readTrustedLaunch читает защищённую запись живого запуска под отдельной учётной записью.
export async function registerTaskServiceAdmission({ controller, taskService, readTrustedLaunch }) {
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
  return controller.recordAdmission({ launch, startReceipt: expected, queuedRev: expectedRev, executorId, profileId });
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
