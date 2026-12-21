import { createHash, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';

export const criterion = 'В value.js изменено только значение экспорта value с 1 на 2';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Только для локального контракта с одним известным пунктом. Код из правки не исполняется.
export function acceptanceScope(receipt, invocation, reportId, review, commit) {
  const content = 'export const value = 2;';
  const expected = {
    sourceCommit: commit,
    changes: [{ file: 'value.js', before: digest('export const value = 1;'), after: digest(content), content }],
  };
  if (!isDeepStrictEqual(review, expected)) return null;
  return {
    protocol: 'ordinary-check-fixture-v1',
    receipt,
    invocation,
    reportId,
    commit,
    artifact: digest(JSON.stringify(expected)),
    num: 1,
    criterion,
  };
}

export async function inspectAcceptance(start, invocation, reportId, review, done) {
  const scope = acceptanceScope(start.receipt, invocation, reportId, review, start.commit);
  if (!scope || digest(await readFile(start.artifact)) !== scope.artifact) return null;
  const db = new DatabaseSync(start.packFile, { readOnly: true });
  try {
    return currentAcceptance(db, scope, done) ? scope : null;
  } finally {
    db.close();
  }
}

function currentAcceptance(db, scope, done) {
  const r = scope.receipt;
  const rows = db
    .prepare(
      `select l.receipt, k.num,k.text,k.done,n.text as report
    from ordinary_launch l
    join worker_start_receipt s on s.task_id=l.task_id and s.identity=l.claim and s.principal=l.principal
    join tasks t on t.id=s.task_id and t.rev=s.committed_rev and t.project=s.project
      and t.assignee=s.holder and t.queue_generation=s.generation and t.status='doing'
      and t.claim_id is null and t.claim_expires_at is null and t.claim_ttl is null
      and t.branch='feat/fixture' and s.principal='controller-uid-fixture'
    join worker_reconcile_control c on c.task_id=t.id and c.start_identity=s.identity and c.principal=s.principal
    join checks k on k.task_id=t.id and k.removed_at is null
    join notes n on n.task_id=t.id and n.id=? and n.kind='report'
    where t.id=? and s.queue_id=? and s.generation=? and s.attempt=? and s.identity=?
      and s.holder=? and s.committed_rev=? and s.project=? and l.invocation=? and l.consumed>0
      and l.closed is null and c.revoked_at is null and c.completion_id is null`,
    )
    .all(
      scope.reportId,
      r.devId,
      r.queueId,
      r.generation,
      r.attempt,
      r.claimIdentity,
      r.holder,
      r.committedRev,
      r.project,
      scope.invocation,
    );
  const [row] = rows;
  return (
    rows.length === 1 &&
    isDeepStrictEqual(JSON.parse(row.receipt), r) &&
    row.num === 1 &&
    row.text === criterion &&
    row.done === Number(done) &&
    row.report === 'ordinary-review.json sha256 ' + scope.artifact
  );
}

export function acceptsCheck(db, key, scope, approval) {
  if (!scope || !approval?.signature || !isDeepStrictEqual(scope, approval.scope)) return false;
  return (
    verify(null, Buffer.from(JSON.stringify(scope)), key, Buffer.from(approval.signature, 'base64')) &&
    currentAcceptance(db, scope, false)
  );
}
