import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalEngineeringJson, engineeringDestination, engineeringDescriptor } from '../src/common/index.mjs';
import {
  createTrustedEngineeringGit,
  assertEngineeringBranchAbsent,
} from '../src/delivery/trusted-engineering-git.mjs';
import {
  attestTrustedEngineeringEffect,
  executeTrustedEngineering,
  prepareTrustedEngineering,
  verifyTrustedEngineeringReceipt,
} from '../src/delivery/trusted-engineering-effect.mjs';

const hash = (v) => createHash('sha256').update(v).digest('hex');
const keys = () => generateKeyPairSync('ed25519');
const pub = (key) => key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const run = (argv, { cwd, stdin, indexPath } = {}) =>
  execFileSync('git', argv, {
    cwd,
    input: stdin,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      ...(indexPath && { GIT_INDEX_FILE: indexPath }),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
const txt = (argv, cwd) => run(argv, { cwd }).toString().trim();
const before = 'export const value = 1;\n';
function setup(t, name, id) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ocw-git-effect-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git'),
    writerPath = join(root, 'writer.git'),
    readerPath = join(root, 'reader.git'),
    seed = join(root, 'seed'),
    intentDirectory = join(root, 'intent'),
    scratch = join(root, 'scratch');
  for (const d of [intentDirectory, scratch, seed]) mkdirSync(d, { mode: 0o700 });
  txt(['init', '--bare', '--initial-branch=main', remote], root);
  txt(['init', '--initial-branch=main'], seed);
  writeFileSync(join(seed, 'example.mjs'), before);
  writeFileSync(join(seed, 'untouched.mjs'), 'export const intact = true;\n');
  txt(['add', '.'], seed);
  txt(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base'], seed);
  const sourceCommit = txt(['rev-parse', 'HEAD'], seed);
  txt(['remote', 'add', 'origin', remote], seed);
  txt(['push', 'origin', 'main'], seed);
  txt(['clone', '--bare', remote, writerPath], root);
  txt(['clone', '--bare', remote, readerPath], root);
  chmodSync(writerPath, 0o700);
  chmodSync(readerPath, 0o700);
  const project = name,
    repository = 'fixture/' + name,
    invocation = randomUUID(),
    queueId = randomUUID(),
    claimIdentity = randomUUID(),
    generation = 3,
    attempt = 1,
    expectedRev = 5,
    executorId = 'main',
    profileId = 'bounded-engineering-v1',
    taskRef = 'tfc:pack/pack:' + id,
    files = ['example.mjs'];
  const destinationRef = engineeringDestination({ project, devId: id, generation, attempt, invocation });
  const branch = destinationRef.slice('refs/heads/'.length);
  const descriptor = {
    schema: 1,
    profileId,
    taskRef,
    project,
    repository,
    sourceCommit,
    destinationRef,
    executorId,
    queueId,
    generation,
    attempt,
    expectedRev,
    claimIdentity,
    invocation,
    files,
  };
  const engineeringScope = {
    sourceCommit,
    repository,
    destinationRef,
    scopeSha256: hash(canonicalEngineeringJson(descriptor)),
  };
  const request = {
    profileId,
    project,
    queueId,
    generation,
    attempt,
    expectedRev,
    executorId,
    claimIdentity,
    invocation,
    branch,
    engineeringScope,
  };
  const [operator, controller, authority, processWitness, semantic] = Array.from({ length: 5 }, keys);
  const pairScope = [
    'admission',
    'controller',
    'operator',
    id,
    project,
    branch,
    queueId,
    generation,
    attempt,
    expectedRev,
    invocation,
    sourceCommit,
    null,
    'value changed',
    pub(operator),
    pub(controller),
    pub(authority),
    pub(processWitness),
    engineeringScope,
  ];
  const context = {
    request,
    devId: id,
    taskRef,
    files,
    scopeHash: 'a'.repeat(64),
    pairScope,
    reportId: 10,
    requiredChecks: ['contract-check', 'semantic-value'],
  };
  const content = 'export const value = ' + (id + 1) + ';\n';
  const artifact = {
    sourceCommit,
    changes: [{ file: 'example.mjs', before: hash(before), after: hash(content), content }],
  };
  const writer = createTrustedEngineeringGit({
    route: { repository, remote, checkout: writerPath, scratch },
    runGit: run,
  });
  const reader = createTrustedEngineeringGit({
    route: { repository, remote, checkout: readerPath },
    runGit: run,
    readOnly: true,
  });
  const semanticCheck = {
    async run({ artifact, expected }) {
      assert.equal(artifact.changes[0].content, content); // actual fixture semantic criterion
      return {
        binding: expected,
        proof: sign(null, Buffer.from(JSON.stringify(expected)), semantic.privateKey).toString('base64'),
      };
    },
    async verify({ binding, proof }) {
      return verify(null, Buffer.from(JSON.stringify(binding)), semantic.publicKey, Buffer.from(proof, 'base64'));
    },
  };
  const current = async (c) => {
    assert.deepEqual(c, context);
    return true;
  };
  const prepare = () => prepareTrustedEngineering({ context, artifact, writer, semanticCheck, current });
  const approve = (prepared) => {
    const issuedAt = Date.now(),
      scope = { ...prepared.checkScope, issuedAt, validUntil: issuedAt + 10000 };
    const operatorSignature = sign(
      null,
      Buffer.from(JSON.stringify(['ordinary-operator-v1', pairScope[2], pairScope[1], branch, scope])),
      operator.privateKey,
    ).toString('base64');
    return { scope, operatorSignature };
  };
  const execute = (prepared, approval, overrides = {}) =>
    executeTrustedEngineering({
      context,
      artifact,
      prepared,
      approval,
      writer,
      semanticCheck,
      current,
      intentDirectory,
      controllerKey: controller.privateKey,
      readAndAttest: (args) =>
        attestTrustedEngineeringEffect({ ...args, readOnly: reader, authorityKey: authority.privateKey }),
      ...overrides,
    });
  return {
    root,
    remote,
    context,
    artifact,
    writer,
    reader,
    prepare,
    approve,
    execute,
    sourceCommit,
    destinationRef,
    controller,
    intentDirectory,
  };
}
for (const [name, id] of [
  ['repo-a', 10],
  ['repo-b', 11],
]) {
  test('real isolated Git delivery and independent readback ' + name, async (t) => {
    const f = setup(t, name, id);
    const prepared = await f.prepare(),
      approval = f.approve(prepared);
    assert.equal(txt(['for-each-ref', '--format=%(refname)', 'refs/heads/ocw'], f.remote), '');
    const result = await f.execute(prepared, approval);
    assert.equal(result.state, 'verified', JSON.stringify(result));
    assert.deepEqual(
      verifyTrustedEngineeringReceipt({
        context: f.context,
        artifact: f.artifact,
        prepared,
        approval,
        receipt: result.receipt,
      }),
      prepared.effect,
    );
    const persisted = JSON.parse(readFileSync(join(f.intentDirectory, f.context.request.invocation + '.json')));
    assert.equal(
      verify(
        null,
        Buffer.from(JSON.stringify(persisted.record)),
        f.controller.publicKey,
        Buffer.from(persisted.signature, 'base64'),
      ),
      true,
    );
    assert.equal(txt(['rev-parse', 'refs/heads/main'], f.remote), f.sourceCommit);
    assert.equal(txt(['rev-parse', f.destinationRef], f.remote), prepared.effect.resultCommit);
    assert.equal(txt(['diff', '--name-only', f.sourceCommit, prepared.effect.resultCommit], f.remote), 'example.mjs');
    assert.equal((await f.execute(prepared, approval)).reason, 'prior-intent');
  });
}
test('real lost push reply is held, never retried, no witness', async (t) => {
  const f = setup(t, 'loss', 20),
    prepared = await f.prepare(),
    approval = f.approve(prepared);
  let pushes = 0,
    reads = 0;
  const writer = {
    ...f.writer,
    async createOnly(v) {
      pushes++;
      await f.writer.createOnly(v);
      throw Error('response lost');
    },
  };
  const overrides = {
    writer,
    readAndAttest: async () => {
      reads++;
      throw Error();
    },
  };
  assert.deepEqual(await f.execute(prepared, approval, overrides), { state: 'held', reason: 'push-outcome-unknown' });
  assert.equal(txt(['rev-parse', f.destinationRef], f.remote), prepared.effect.resultCommit);
  assert.deepEqual(await f.execute(prepared, approval, overrides), { state: 'held', reason: 'prior-intent' });
  assert.equal(pushes, 1);
  assert.equal(reads, 0);
});
test('wrong repository, base, branch, artifact and signatures never push', async (t) => {
  const f = setup(t, 'wrong', 30),
    prepared = await f.prepare(),
    approval = f.approve(prepared);
  const bads = [
    {
      writer: {
        ...f.writer,
        inspectRepository: async (d) => ({
          ...(await f.writer.inspectRepository(d)),
          originRepository: 'fixture/foreign',
        }),
      },
    },
    {
      writer: {
        ...f.writer,
        inspectRepository: async (d) => ({ ...(await f.writer.inspectRepository(d)), baseCommit: '0'.repeat(40) }),
      },
    },
    { context: { ...f.context, request: { ...f.context.request, branch: 'main' } } },
    { artifact: { ...f.artifact, changes: [{ ...f.artifact.changes[0], after: '0'.repeat(64) }] } },
    { controllerKey: keys().privateKey },
  ];
  for (const overrides of bads) assert.equal((await f.execute(prepared, approval, overrides)).state, 'held');
  assert.equal(
    (await f.execute(prepared, { ...approval, operatorSignature: approval.operatorSignature.replace(/^./, '!') }))
      .state,
    'held',
  );
  assert.equal(txt(['for-each-ref', '--format=%(refname)', 'refs/heads/ocw'], f.remote), '');
});
test('effect authority wrong or no independent readback cannot produce accepted receipt', async (t) => {
  const f = setup(t, 'authority', 40),
    prepared = await f.prepare(),
    approval = f.approve(prepared);
  const result = await f.execute(prepared, approval, {
    readAndAttest: async () => ({ record: {}, signature: 'fake', checkSignature: 'fake' }),
  });
  assert.equal(result.reason, 'independent-readback-unverified');
  assert.equal(txt(['rev-parse', f.destinationRef], f.remote), prepared.effect.resultCommit);
  assert.equal((await f.execute(prepared, approval)).reason, 'prior-intent');
});

test('never-dispatched reader proves exact remote branch absence twice and rejects real existing ref', async (t) => {
  const f = setup(t, 'stop-absence', 50);
  const descriptor = engineeringDescriptor({
    taskRef: f.context.taskRef,
    devId: f.context.devId,
    request: f.context.request,
    files: f.context.files,
  });
  assert.equal(await assertEngineeringBranchAbsent(f.reader, descriptor), true);
  await assert.rejects(assertEngineeringBranchAbsent(f.writer, descriptor));
  await assert.rejects(assertEngineeringBranchAbsent(f.reader, { ...descriptor, repository: 'fixture/foreign' }));
  // Local bare remote only: prove existence cannot be renamed as no-effect.
  txt(['update-ref', f.destinationRef, f.sourceCommit], f.remote);
  await assert.rejects(assertEngineeringBranchAbsent(f.reader, descriptor));
  assert.equal(txt(['rev-parse', f.destinationRef], f.remote), f.sourceCommit);
});
