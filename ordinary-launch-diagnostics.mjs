import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

// Оператор читает только копии. Вывод не содержит идентификаторов допуска, подписи или текста задачи.
function read(file, sql, ...params) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}
const uuid = (value) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;

export function diagnoseLaunch(workerFile, queueId, attempt, packFile) {
  const result = { local: 'unknown', remote: 'unknown', execution: 'unknown' };
  if (!uuid(queueId) || !positive(attempt)) return result;
  try {
    const row = read(
      workerFile,
      `select i.claim,i.invocation,i.admission,i.receipt,i.granted,t.dev_id,t.project,t.data,
    s.principal from ordinary_start_intent i join tasks t on i.queue_id=t.id
    left join ordinary_start_scope s on s.claim=i.claim where i.queue_id=? and i.attempt=?`,
      queueId,
      attempt,
    );
    if (!row || !uuid(row.claim) || !uuid(row.invocation) || !positive(row.dev_id)) return result;
    const task = JSON.parse(row.data),
      admission = JSON.parse(row.admission);
    if (
      task.id !== queueId ||
      task.project !== row.project ||
      task.devId !== row.dev_id ||
      !positive(task.queueGeneration) ||
      !positive(admission.trackerRev) ||
      !positive(admission.trackerRev + 1)
    )
      return result;
    if (row.receipt === null && row.granted === 0 && !row.principal) return { ...result, local: 'intent-only' };
    const receipt = JSON.parse(row.receipt);
    if (
      !isDeepStrictEqual(receipt, {
        schema: 1,
        state: 'current',
        devId: row.dev_id,
        queueId,
        generation: task.queueGeneration,
        attempt,
        project: row.project,
        claimIdentity: row.claim,
        holder: 'ocworker',
        committedRev: admission.trackerRev + 1,
      })
    )
      return result;
    if (row.granted === 0 && row.principal === null) result.local = 'receipt-only';
    else if (row.granted === 1 && row.principal) {
      const recorded = task.attempts.find((a) => a.number === attempt);
      if (recorded?.invocation !== row.invocation || !isDeepStrictEqual(recorded.startReceipt, receipt)) return result;
      result.local = 'grant-recorded';
    } else return result;
    if (!packFile) return result;
    const remote = read(
      packFile,
      'select task_id,invocation,principal,receipt,consumed,closed from ordinary_launch where claim=?',
      row.claim,
    );
    if (!remote) return result;
    if (
      remote.task_id !== row.dev_id ||
      remote.invocation !== row.invocation ||
      (row.principal && row.principal !== remote.principal) ||
      !isDeepStrictEqual(JSON.parse(remote.receipt), receipt)
    )
      return { ...result, remote: 'mismatch' };
    if (positive(remote.consumed) && [null, 'committed'].includes(remote.closed)) result.remote = 'consumed';
    if (remote.consumed === 0 && [null, 'unused'].includes(remote.closed)) result.remote = 'unused-at-copy';
  } catch {
    /* Неполные, недоступные и несовместимые копии не подтверждают результат. */
  }
  return result;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , workerFile, id, number, packFile] = process.argv;
  if (!workerFile || !uuid(id) || !positive(Number(number)) || process.argv.length > 6) {
    console.error('Укажите копию queue.db, UUID очереди, номер попытки и при наличии копию dev.db');
    process.exitCode = 2;
  } else console.log(JSON.stringify(diagnoseLaunch(workerFile, id, Number(number), packFile)));
}
