import { ordinaryContract, LOCAL_CODE_PROFILE } from './ordinary-execution.mjs';
import { readOrdinaryBrief } from './ordinary-tracker-admission.mjs';
import { isDeepStrictEqual } from 'node:util';

// Изолированный вход контроллера. Планировщик его не включает.
export async function startOrdinaryReconciliation({ client, tracker, claimIdentity, branch, ...context }) {
  const profile = ordinaryContract(context);
  const { task, attempt } = context;
  const admission = attempt.ordinaryAdmission;
  if (
    profile.profile !== LOCAL_CODE_PROFILE ||
    task.cancelRequested ||
    task.status !== 'running' ||
    attempt.executorId !== admission.executorId ||
    !isDeepStrictEqual(task.attempts.at(-1), attempt)
  )
    throw new Error('Нет текущей обычной попытки');
  const brief = await readOrdinaryBrief({ tracker, task, attempt, profile });
  const started = await client.startExact(
    {
      devId: task.devId,
      queueId: task.id,
      generation: task.queueGeneration,
      project: task.project,
      attempt: attempt.number,
      claimIdentity,
      baseRev: admission.trackerRev,
      holder: 'ocworker',
      executorId: admission.executorId,
      profileId: admission.profileId,
    },
    branch,
  );
  if (started.state !== 'started') throw new Error('Нет точной квитанции запуска');
  return { brief, receipt: started.receipt };
}

// Только локальный результат без доставки. Читаем полное хранилище закрытого контура.
export function localControllerRecord(store, binding, invocation) {
  const { start } = binding;
  const task = store.get(start.queueId);
  const attempt = task?.attempts.at(-1);
  const result = store.attemptResult(start.queueId, start.attempt);
  const release = store.attemptRelease(start.queueId, start.attempt);
  if (
    !task ||
    task.devId !== start.devId ||
    task.project !== start.project ||
    task.queueGeneration !== start.generation ||
    task.status !== 'completed' ||
    attempt?.number !== start.attempt ||
    attempt.ordinaryAdmission?.queueId !== start.queueId ||
    task.cancelRequested ||
    task.notBefore ||
    attempt.ordinaryAdmission.profileId !== LOCAL_CODE_PROFILE ||
    attempt.ordinaryAdmission.devId !== start.devId ||
    attempt.ordinaryAdmission.generation !== start.generation ||
    attempt.ordinaryAdmission.trackerRev + 1 !== start.committedRev ||
    attempt.ordinaryAdmission.project !== start.project ||
    attempt.executorId !== 'freellmapi' ||
    attempt.ordinaryAdmission.executorId !== attempt.executorId ||
    !isDeepStrictEqual(attempt.startReceipt, start) ||
    attempt.invocation !== invocation ||
    attempt.outcome !== 'completed' ||
    attempt.pilot ||
    attempt.recovery ||
    task.recovery ||
    result?.outcome !== 'completed' ||
    result.result?.ok !== true ||
    result.result?.warning ||
    release?.ready !== false ||
    release.checks !== 'not-run' ||
    release.delivery !== 'pilot-hold' ||
    result.result.ordinaryReview !== 'ordinary-review.json' ||
    store.list().some((other) => other.devId === start.devId && other.id !== task.id)
  )
    return null;
  const issuedAt = Date.now();
  return {
    binding,
    invocation,
    issuedAt,
    validUntil: issuedAt + 30000,
    outcome: 'success',
    released: true,
    exclusiveTerminal: true,
  };
}
