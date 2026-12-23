import { isBoundedDocs, isBoundedEngineering, qualifiesBoundedDocs } from './ordinary-execution.mjs';

/**
 * Read the current tracker revision and return the bounded public brief.
 * The caller owns the tracker capability and must not serialize it into an
 * isolated runner's handoff.
 */
export async function readOrdinaryBrief({ tracker, task, attempt, profile, taskService, taskRef }) {
  if (taskService && tracker) throw new Error('ordinaryFree: нужно выбрать единственный источник допуска');
  if (!tracker && !taskService) throw new Error('ordinaryFree: трекер недоступен');
  const current = taskService ? await taskService.get(taskRef) : null;
  const latest = taskService
    ? { ...current, id: current._externalDevId, status: current.state }
    : (await tracker.request('GET', `tasks/${task.devId}`)).task;
  const proof = attempt.ordinaryAdmission;
  if (
    latest?.id !== task.devId ||
    latest.project !== task.project ||
    latest.rev !== proof.trackerRev ||
    !Number.isSafeInteger(latest.rev) ||
    latest.rev < 1 ||
    !Number.isSafeInteger(latest.rev + 1) ||
    latest.queueGeneration !== task.queueGeneration ||
    latest.status !== 'queued' ||
    latest.workerMayTake !== true ||
    (isBoundedDocs(profile) && !qualifiesBoundedDocs(latest)) ||
    (isBoundedEngineering(profile) &&
      (latest.id !== profile.devId ||
        latest.rev !== profile.expectedRev ||
        latest.queueGeneration !== profile.generation ||
        latest.blockedReason))
  )
    throw new Error('ordinaryFree: утверждённая версия карточки устарела');
  const brief = [latest.title, latest.body].filter((x) => typeof x === 'string').join('\n\n');
  if (!brief.trim() || Buffer.byteLength(brief, 'utf8') > 8 * 1024)
    throw new Error('ordinaryFree: нужен краткий публичный текст задачи');
  return { brief, rev: latest.rev, current };
}

export async function claimOrdinaryBrief(args) {
  const { tracker, task, attempt, profile, taskService, claimIdentity } = args;
  if (isBoundedEngineering(profile)) throw Error('Инженерный claim разрешён только supervisor');
  const { brief, rev, current } = await readOrdinaryBrief(args);
  const proof = attempt.ordinaryAdmission;
  // CAS is an explicit, mandatory route version. Old tracker rejects the top-level discriminator.
  const started = taskService
    ? await taskService.start(current, {
        claimIdentity,
        attempt: attempt.number,
        queueId: task.id,
        generation: task.queueGeneration,
        expectedRev: proof.trackerRev,
        executorId: proof.executorId,
        profileId: proof.profileId,
        note: 'Изолированное выполнение кода без публикации.',
      })
    : await tracker.request('POST', `tasks/${task.devId}/start`, {
        executorAdmission: true,
        queueClaim: {
          id: task.id,
          generation: task.queueGeneration,
          admission: {
            devId: task.devId,
            project: task.project,
            rev: proof.trackerRev,
            executorId: proof.executorId,
            profileId: proof.profileId,
          },
        },
        note: 'Изолированное выполнение кода без публикации.',
      });
  // Общая проверка транспорта не связывает ответ с точным проектом и ревизией допуска.
  // Несовпадение после POST не доказывает откат: без повторного claim и выдачи задания.
  const receipt = started?.task;
  if (
    receipt?.id !== task.devId ||
    receipt.project !== task.project ||
    receipt.queueGeneration !== task.queueGeneration ||
    receipt.status !== 'doing' ||
    receipt.rev !== rev + 1 ||
    (isBoundedDocs(profile) && !qualifiesBoundedDocs(receipt))
  )
    throw Object.assign(new Error('ordinaryFree: не подтверждён точный результат захвата'), {
      code: 'ORDINARY_ADMISSION_INVALID_RECEIPT',
      delivery: 'unknown',
    });
  return brief;
}
