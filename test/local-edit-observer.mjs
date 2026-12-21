import { hosted, hostedChannel } from './ordinary-hosted-channel.mjs';
import { observeHosted } from './ordinary-hosted-unit.mjs';
import { inspectAcceptance } from './ordinary-acceptance.mjs';
import { observeUnit } from './ordinary-unit-proof.mjs';
// Отдельный одноразовый наблюдатель. Секрет подписи не пересекает границу процесса.
import { localEditModel } from './ordinary-linux-model.mjs';
import { generateKeyPairSync, sign, createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { prepareDisposableRole, dropFixtureRole, editorProcesses } from './ordinary-linux-role.mjs';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { verifyOrdinaryEdits } from '../ordinary-execute.mjs';
import { open, mkdtemp, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const linux = process.env.OCW_ORDINARY_DISPOSABLE === '1';
if (linux) prepareDisposableRole();
const direct = linux && process.env.OCW_DIRECT_EDITOR === '1';
const runner =
  linux && !direct
    ? fork(new URL('./ordinary-linux-edit.mjs', import.meta.url), [], { uid: 10483, gid: 10483, env: {}, execArgv: [] })
    : null;
if (linux) dropFixtureRole(10482);
const ipc = hosted ? await hostedChannel(true) : process;
const isolated = linux || Boolean(hosted);
const privateMarker = hosted ? join(hosted, 'witness', 'marker') : linux ? '/tmp/observer-only' : undefined;
if (isolated) await writeFile(privateMarker, 'fixture', { mode: 0o600, flag: 'wx' });
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const invocation = randomUUID();
ipc.send({ privateMarker, invocation, key: publicKey.export({ format: 'pem', type: 'spki' }) });
const [start] = await once(ipc, 'message');
const workspace = start.unitProof
  ? join(start.unitProof.dir, 'edit')
  : linux
    ? '/tmp/ordinary-result'
    : await realpath(await mkdtemp(join(tmpdir(), 'edit-observer-')));
try {
  const before = 'export const value = 1;';
  const file = 'value.js';
  const expected = 'export const value = 2;';
  assert.equal(createHash('sha256').update(before).digest('hex'), start.digest);
  assert.equal(start.input, before);
  assert.match(start.commit, /^[a-f0-9]{40}$/);
  let child, native, calls, systemd;
  if (hosted) {
    assert.equal(start.scenario, 'hosted');
    await assert.rejects(readFile(start.queue), { code: 'EACCES' });
    await assert.rejects(open(start.packFile, 'r+'), (error) => ['EACCES', 'EROFS'].includes(error.code));
    ({ native, systemd, calls } = await observeHosted(start, invocation));
    assert.deepEqual(editorProcesses(), []);
    child = { status: 0, stderr: '' };
  } else if (start.unitProof) {
    assert.equal(start.scenario, 'systemd');
    assert.equal(linux, false);
    systemd = await observeUnit(start, invocation);
    child = { status: 0, stderr: '' };
  } else if (linux) {
    await assert.rejects(readFile(start.queue), { code: 'EACCES' });
    await assert.rejects(open(start.packFile, 'r+'), { code: 'EACCES' });
    let status;
    if (direct) {
      assert.equal(start.scenario, 'opencode');
      assert.ok(!start.gateway && !start.runner);
      assert.deepEqual(editorProcesses(), [start.pid]);
      let identity;
      const model = await localEditModel('.', start.key, async () => {
        // Проверяем живого потомка редактора на каждом запросе, независимо от result.json.
        const pids = editorProcesses();
        assert.ok(pids.includes(start.pid));
        const children = (await readFile('/proc/' + start.pid + '/task/' + start.pid + '/children', 'utf8'))
          .trim()
          .split(/\s+/);
        assert.equal(children.length, 1);
        const pid = Number(children[0]);
        assert.ok(pids.includes(pid));
        const proc = '/proc/' + pid;
        const command = await readFile(proc + '/cmdline', 'utf8');
        assert.equal(
          command,
          [process.execPath, '/opt/fixture/worker/runner.mjs', '/tmp/editor-private/input.json', ''].join('\0'),
        );
        const stat = await readFile(proc + '/stat', 'utf8');
        const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
        assert.match(started, /^[1-9][0-9]*$/);
        identity ??= [pid, started];
        assert.deepEqual([pid, started], identity);
      });
      ipc.send({ url: model.url });
      start.receipt = (await once(ipc, 'message'))[0].receipt;
      assert.deepEqual(editorProcesses(), []);
      native = JSON.parse(await readFile('/tmp/ordinary-native.json', 'utf8'));
      calls = model.finish();
      status = 0;
    } else {
      assert.deepEqual(editorProcesses(), [runner.pid]);
      const exited = once(runner, 'exit');
      runner.send({ scenario: start.scenario, workspace, queue: start.queue, pack: start.packFile, privateMarker });
      const [code, signal] = await exited;
      assert.equal(signal, null);
      status = code;
    }
    if (editorProcesses().length) {
      await new Promise((resolve, reject) => {
        ipc.send({ held: true, reason: 'editor-active' }, (error) => (error ? reject(error) : resolve()));
      });
      ipc.disconnect();
      process.exit(0);
    }
    child = { status, stderr: '' };
  } else {
    await writeFile(join(workspace, file), before);
    // Фиксированный локальный исполнитель без модели, учётных данных или внешней доставки.
    child = spawnSync(
      process.execPath,
      [
        '--permission',
        '--allow-fs-write=' + workspace,
        '-e',
        start.scenario === 'failed'
          ? "require('node:fs').writeFileSync('value.js','export const value = 0;');process.exitCode=7"
          : start.scenario === 'partial'
            ? "require('node:fs').writeFileSync('value.js','export const value = 3;')"
            : "require('node:fs').writeFileSync('value.js','export const value = 2;')",
      ],
      { cwd: workspace, env: {}, timeout: 5000 },
    );
  }
  assert.ok([0, 7].includes(child.status), child.stderr.toString());
  const review = await verifyOrdinaryEdits({
    workspace,
    commit: start.commit,
    inputs: new Map([[file, createHash('sha256').update(before).digest('hex')]]),
  });
  const content = review.changes[0].content;
  const outcome =
    child.status === 7 && content === 'export const value = 0;'
      ? 'failed'
      : child.status === 0 && content === 'export const value = 3;'
        ? 'partial'
        : child.status === 0 && content === expected
          ? 'success'
          : null;
  assert.ok(outcome);
  if (hosted || start.scenario === 'opencode') {
    assert.equal(calls, 3);
    assert.deepEqual(native?.artifact, review);
    const { ordinaryReview, sourceRevision, changed } = native.result;
    if (hosted) assert.deepEqual(native.result, { ordinaryReview, sourceRevision, changed });
    if (linux) {
      assert.equal(native.result.ok, true);
      assert.equal(native.result.agentStarted, true);
      assert.ok(native.result.sessionId);
      assert.deepEqual(native.result.provenance, {
        queueId: start.receipt.queueId,
        queueGeneration: start.receipt.generation,
        attemptNumber: start.receipt.attempt,
        rootSessionId: native.result.sessionId,
      });
    }
    assert.deepEqual(
      { ordinaryReview, sourceRevision, changed },
      {
        ordinaryReview: 'ordinary-review.json',
        sourceRevision: start.commit,
        changed: ['value.js'],
      },
    );
  }
  ipc.send({ review, execution: native?.result, calls });
  let approved, ticket;
  if (outcome === 'success') {
    const [request] = await once(ipc, 'message');
    approved = await inspectAcceptance(start, invocation, request.reportId, review, false);
    if (!approved || (isolated && editorProcesses().length !== 0)) {
      await new Promise((resolve, reject) => ipc.send({ held: true }, (error) => (error ? reject(error) : resolve())));
      ipc.disconnect();
      process.exit(0);
    }
    const issuedAt = Date.now();
    const scope = { ...approved, issuedAt, validUntil: issuedAt + 10000 };
    ticket = { scope, signature: sign(null, Buffer.from(JSON.stringify(scope)), privateKey).toString('base64') };
    ipc.send(ticket);
  }
  const [binding] = await once(ipc, 'message');
  assert.deepEqual(binding.start, start.receipt);
  const db = new DatabaseSync(start.packFile, { readOnly: true });
  const report = db
    .prepare("select text from notes where id=? and task_id=? and kind='report'")
    .get(binding.reportId, start.receipt.devId);
  const saved =
    ticket &&
    db
      .prepare('select * from ordinary_check_receipt where claim=? and invocation=?')
      .get(start.receipt.claimIdentity, invocation);
  db.close();
  const bytes = JSON.stringify(review);
  const text = 'ordinary-review.json sha256 ' + createHash('sha256').update(bytes).digest('hex');
  if (
    (isolated && editorProcesses().length !== 0) ||
    (approved &&
      (saved?.operator !== 'operator-fixture' ||
        saved.task_id !== start.receipt.devId ||
        saved.payload !== JSON.stringify(ticket.scope) ||
        Buffer.from(saved.signature).toString('base64') !== ticket.signature ||
        saved.recorded_at < ticket.scope.issuedAt ||
        saved.recorded_at >= ticket.scope.validUntil ||
        binding.reportId !== approved.reportId ||
        !(await inspectAcceptance(start, invocation, binding.reportId, review, true)))) ||
    report?.text !== text ||
    (await readFile(start.artifact, 'utf8')) !== bytes
  )
    ipc.send({ held: true });
  else {
    const issuedAt = Date.now();
    const record = {
      binding,
      invocation,
      issuedAt,
      validUntil: issuedAt + 30000,
      outcome,
      artifact: review,
      systemd,
      acceptedCheck: approved,
      isolation: isolated
        ? { editorUid: 10483, remaining: 0, externalNetwork: false, modelCalls: calls ?? 0 }
        : undefined,
      noIrreversibleEffect: true,
      acceptance: outcome === 'success' ? 'verified' : 'incomplete',
      requiredDelivery: outcome === 'success' ? 'verified' : 'none-pending',
      safeRemainder: outcome !== 'success',
    };
    const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'witness', record });
    ipc.send({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') });
  }
} finally {
  if (!linux && !start.unitProof) await rm(workspace, { recursive: true, force: true });
  ipc.disconnect();
}
