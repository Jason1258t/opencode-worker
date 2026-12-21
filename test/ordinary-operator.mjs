// Одноразовый оператор стенда. Читает артефакт самостоятельно, не исполняет его.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const init = once(process, 'message');
process.send(publicKey.export({ format: 'pem', type: 'spki' }));
const [job] = await init;
if (job.linux) {
  assert.equal(process.getuid(), 10484);
  await assert.rejects(open(job.packFile, 'r+'), { code: 'EACCES' });
  await assert.rejects(readFile(job.queue), { code: 'EACCES' });
}
const request = once(process, 'message');
process.send('ready');
const [{ scope, signature }] = await request;
function checkInput() {
  const { receipt: r } = scope;
  assert.equal(r.devId, job.devId);
  assert.equal(r.project, job.project);
  assert.equal(r.queueId, job.queueId);
  assert.equal(r.generation, job.generation);
  assert.equal(r.attempt, job.attempt);
  assert.equal(r.committedRev, job.baseRev + 1);
  assert.equal(scope.invocation, job.invocation);
  assert.equal(scope.commit, job.commit);
  assert.equal(scope.num, 1);
  assert.equal(scope.criterion, 'В value.js изменено только значение экспорта value на четырёхзначное чётное число');
  assert.ok(
    verify(null, Buffer.from(JSON.stringify(scope)), createPublicKey(job.witness), Buffer.from(signature, 'base64')),
  );
  const db = new DatabaseSync(job.packFile, { readOnly: true });
  const row = db
    .prepare(
      `select l.receipt,n.text from ordinary_launch l join notes n on l.task_id=n.task_id
  where l.invocation=? and l.claim=? and l.consumed>0 and l.closed is null and l.principal='controller-uid-fixture'
  and n.kind='report' and n.id=?`,
    )
    .get(job.invocation, r.claimIdentity, scope.reportId);
  db.close();
  assert.deepEqual(JSON.parse(row.receipt), r);
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const bytes = readFileSync(job.artifact);
  assert.equal(hash(bytes), scope.artifact);
  assert.equal(row.text, 'ordinary-review.json sha256 ' + scope.artifact);
  const review = JSON.parse(bytes);
  const content = review.changes[0].content;
  const value = Number(content.slice('export const value = '.length, -1));
  assert.ok(Number.isInteger(value) && value >= 1000 && value <= 9998 && value % 2 === 0);
  assert.equal(content, 'export const value = ' + value + ';');
  assert.deepEqual(review, {
    sourceCommit: job.commit,
    changes: [{ file: 'value.js', before: hash('export const value = 1;'), after: hash(content), content }],
  });
  assert.ok(Date.now() < scope.validUntil);
  const payload = JSON.stringify([
    'ordinary-operator-v1',
    'operator-fixture',
    'controller-uid-fixture',
    'feat/fixture',
    scope,
  ]);
  return sign(null, Buffer.from(payload), privateKey).toString('base64');
}
try {
  process.send(checkInput());
} catch {
  process.send({ held: true });
}
process.disconnect();
