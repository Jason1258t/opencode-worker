import { createHash } from 'node:crypto';

const tag = (p) =>
  createHash('sha256')
    .update(JSON.stringify([p.queueId, p.generation, p.model, p.fromTier, p.toTier, p.expiresAt]))
    .digest('hex')
    .slice(0, 24);

function matchingQueue(row, p) {
  return (
    row?.id === p.devId &&
    row.project === p.project &&
    row.status === 'queued' &&
    row.workerMayTake === true &&
    row.queueGeneration === p.generation &&
    Number.isSafeInteger(row.rev) &&
    row.rev >= 1 &&
    !row.claimId &&
    !row.assignee
  );
}

/** One POST is called by the durable coordinator only after writing notice-pending.
 * Successful HTTP/POST body is not evidence; explicit independent GET verifies observation. */
export function createTierTransitionTracker(tracker, { author } = {}) {
  if (!tracker || typeof author !== 'string' || !author.trim())
    throw new TypeError('trusted tracker and author required');
  const get = (p) => tracker.request('GET', `tasks/${p.devId}?notes=20`);
  function noticeText(p) {
    return (
      `Явное решение о тире NVIDIA: ${p.fromTier} → ${p.toTier} (${p.model}). ` +
      `Доступ допускается только для ещё не начатой задачи. [tier-transition:${tag(p)}]`
    );
  }
  return {
    async notify(p) {
      const before = await get(p);
      if (!matchingQueue(before?.task, p)) return null;
      const text = noticeText(p);
      if (before.notes?.some((n) => n.text === text)) return null; // No blind replay of an old marker.
      await tracker.note(p.devId, text);
      const after = await get(p);
      if (!matchingQueue(after?.task, p) || after.task.rev !== before.task.rev) return null;
      const matches = (after.notes ?? []).filter(
        (n) =>
          n.task === p.devId &&
          n.kind === 'note' &&
          n.author === author &&
          n.text === text &&
          Number.isSafeInteger(n.id) &&
          n.id > 0,
      );
      return matches.length === 1 ? { id: matches[0].id, rev: after.task.rev } : null;
    },
    async verifyNotice(receipt, p) {
      if (!Number.isSafeInteger(receipt?.id) || !Number.isSafeInteger(receipt?.rev)) return false;
      const current = await get(p);
      return (
        matchingQueue(current?.task, p) &&
        current.task.rev === receipt.rev &&
        (current.notes ?? []).filter(
          (n) =>
            n.id === receipt.id &&
            n.task === p.devId &&
            n.kind === 'note' &&
            n.author === author &&
            n.text === noticeText(p),
        ).length === 1
      );
    },
  };
}
