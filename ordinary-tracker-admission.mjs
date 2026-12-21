import { isBoundedDocs, qualifiesBoundedDocs } from './ordinary-execution.mjs';

/**
 * Claim the current tracker revision and return only the bounded public brief.
 * The caller owns the tracker capability and must not serialize it into an
 * isolated runner's handoff.
 */
export async function readOrdinaryBrief({ tracker, task, attempt, profile }) {
  if (!tracker) throw new Error('ordinaryFree: трекер недоступен');
  const { task: latest } = await tracker.request('GET', `tasks/${task.devId}`);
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
    (isBoundedDocs(profile) && !qualifiesBoundedDocs(latest))
  )
    throw new Error('ordinaryFree: утверждённая версия карточки устарела');
  const brief = [latest.title, latest.body].filter((x) => typeof x === 'string').join('\n\n');
  if (!brief.trim() || Buffer.byteLength(brief, 'utf8') > 8 * 1024)
    throw new Error('ordinaryFree: нужен краткий публичный текст задачи');
  return brief;
}

export async function claimOrdinaryBrief({ tracker, task, attempt, profile }) {
  const brief = await readOrdinaryBrief({ tracker, task, attempt, profile });
  const proof = attempt.ordinaryAdmission;
  // CAS is an explicit, mandatory route version. Old tracker rejects the top-level discriminator.
  const started = await tracker.request('POST', `tasks/${task.devId}/start`, {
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
    receipt.rev !== latest.rev + 1 ||
    (isBoundedDocs(profile) && !qualifiesBoundedDocs(receipt))
  )
    throw Object.assign(new Error('ordinaryFree: не подтверждён точный результат захвата'), {
      code: 'ORDINARY_ADMISSION_INVALID_RECEIPT',
      delivery: 'unknown',
    });
  return brief;
}
