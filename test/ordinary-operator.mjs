// Одноразовый оператор стенда. Читает артефакт самостоятельно, не исполняет его.
import { hosted, hostedChannel } from './ordinary-hosted-channel.mjs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const ipc = hosted ? await hostedChannel(true, 'operator') : process;
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const init = once(ipc, 'message');
const pem = publicKey.export({ format: 'pem', type: 'spki' });
ipc.send(hosted ? { pem, unit: process.env.INVOCATION_ID } : pem);
const [job] = await init;
if (hosted) {
  assert.match(process.env.INVOCATION_ID, /^[a-f0-9]{32}$/);
  assert.equal(await readFile(join(hosted, 'monitor', 'operator-start'), 'utf8'), process.env.INVOCATION_ID);
  assert.equal(job.packFile, join(hosted, 'shared', 'pack', 'dev.db'));
  assert.equal(job.artifact, join(hosted, 'shared', 'ordinary-review.json'));
  assert.deepEqual(JSON.parse(await readFile(join(hosted, 'witness', 'identity.json'), 'utf8')), {
    invocation: job.invocation,
    key: job.witness,
  });
  await assert.rejects(readFile(join(hosted, 'witness', 'marker')), { code: 'EACCES' });
  await assert.rejects(readFile(join(hosted, 'admission', 'runner.json')), { code: 'EACCES' });
}
if (job.linux || hosted) {
  assert.equal(process.getuid(), 10484);
  await assert.rejects(open(job.packFile, 'r+'), (e) => ['EACCES', 'EROFS'].includes(e.code));
  await assert.rejects(readFile(job.queue), { code: 'EACCES' });
}
const request = once(ipc, 'message');
ipc.send('ready');
const [{ scope, signature }] = await request;
function checkInput() {
  const incomplete = scope.protocol === 'ordinary-remainder-v1';
  if (!incomplete) assert.equal(scope.protocol, 'ordinary-check-fixture-v1');
  const r = incomplete ? scope.binding.start : scope.receipt;
  const item = incomplete ? scope.remainder : scope;
  assert.equal(r.devId, job.devId);
  assert.equal(r.project, job.project);
  assert.equal(r.queueId, job.queueId);
  assert.equal(r.generation, job.generation);
  assert.equal(r.attempt, job.attempt);
  assert.equal(r.committedRev, job.baseRev + 1);
  assert.equal(scope.invocation, job.invocation);
  assert.equal(scope.commit, job.commit);
  assert.equal(item.num, 1);
  assert.equal(item.criterion, 'В value.js изменено только значение экспорта value на четырёхзначное чётное число');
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
    .get(job.invocation, r.claimIdentity, incomplete ? scope.binding.reportId : scope.reportId);
  if (incomplete) {
    assert.ok(['partial', 'failed'].includes(scope.outcome));
    assert.equal(item.reason, scope.outcome === 'partial' ? 'handoff' : 'local-validation-failed');
    const saved = db
      .prepare("select payload,signature from ordinary_evidence where role='controller' and completion=? and claim=?")
      .get(scope.binding.completionId, r.claimIdentity);
    assert.ok(verify(null, Buffer.from(saved.payload), createPublicKey(job.controller), saved.signature));
    const { record } = JSON.parse(saved.payload);
    assert.deepEqual(record.binding, scope.binding);
    assert.equal(record.invocation, job.invocation);
    assert.equal(record.outcome, scope.outcome);
    assert.equal(record.exclusiveTerminal, true);
    assert.equal(record.released, true);
    const checks = db.prepare('select num,text,done from checks where task_id=? and removed_at is null').all(r.devId);
    assert.equal(checks.length, 1);
    assert.deepEqual({ ...checks[0] }, { num: 1, text: item.criterion, done: 0 });
  }
  db.close();
  assert.deepEqual(JSON.parse(row.receipt), r);
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const bytes = readFileSync(job.artifact);
  assert.equal(hash(bytes), scope.artifact);
  assert.equal(row.text, 'ordinary-review.json sha256 ' + scope.artifact);
  const review = JSON.parse(bytes);
  if (hosted) {
    const stopped = readFileSync(join(hosted, 'stopped'), 'utf8');
    assert.match(stopped, /^[a-f0-9]{32}$/);
    const state = readFileSync(join(hosted, 'monitor', 'state'), 'utf8').split('\n');
    assert.ok(state.includes('Id=ocw-' + r.queueId.replaceAll('-', '') + '-1.service'));
    assert.ok(state.includes('InvocationID=' + stopped));
    assert.ok(state.includes('SubState=exited'));
    assert.ok(state.includes('Result=success'));
    const output = JSON.parse(readFileSync(join(hosted, 'output', 'execution.json'), 'utf8'));
    assert.equal(output.systemd, stopped);
    assert.deepEqual(output.artifact, review);
    assert.equal(output.result.ok, true);
    assert.equal(output.result.sourceRevision, scope.commit);
    assert.deepEqual(output.result.provenance, {
      queueId: r.queueId,
      queueGeneration: r.generation,
      attemptNumber: r.attempt,
      rootSessionId: output.result.sessionId,
    });
    assert.ok(output.result.sessionId);
  }
  const content = review.changes[0].content;
  const value = Number(content.slice('export const value = '.length, -1));
  if (incomplete) assert.equal(value, scope.outcome === 'partial' ? 3 : 0);
  else assert.ok(Number.isInteger(value) && value >= 1000 && value <= 9998 && value % 2 === 0);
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
  ipc.send(checkInput());
} catch (error) {
  if (hosted) throw error;
  ipc.send({ held: true });
}
ipc.disconnect();
