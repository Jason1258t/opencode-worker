import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Executor } from '../executor.mjs';
import { TrustedUnitLifecycle } from '../trusted-unit-lifecycle.mjs';

assert.equal(process.platform, 'linux');
assert.notEqual(process.getuid(), 0);
const root = await fs.mkdtemp(path.join(process.env.HOME, 'lifecycle-proof-'));
const config = {
  file: path.join(root, 'control/config.json'),
  stateDir: path.join(root, 'control'),
  agentHome: path.join(root, 'agent'),
  cpuQuota: '100%',
  busyCpuQuota: '50%',
  memorySwapMax: '256M',
  trustedScreenshotCanary: { runtimeSeconds: 15, memoryMiB: 512, swapMiB: 0 },
};
for (const name of ['control', 'agent', 'project']) await fs.mkdir(path.join(root, name));
const runner = path.join(root, 'project/synthetic-runner.mjs');
await fs.writeFile(
  runner,
  `import fs from 'node:fs'; import {spawn} from 'node:child_process';
const input=JSON.parse(fs.readFileSync(process.argv[2]));
setTimeout(()=>{if(input.child) spawn(process.execPath,['-e','setTimeout(()=>{},30000)',process.argv[2]],{stdio:'ignore'}).unref();process.exit(input.code);},input.delay);
`,
);

const executor = new Executor(config, { runnerPath: runner });
const dbPath = path.join(root, 'control/proof.db');
let db = new DatabaseSync(dbPath);
db.exec('CREATE TABLE attempt_results (task_id TEXT, number INTEGER, outcome TEXT)');
const rule = { fixtureId: 'freellmapi-mobile', manifestSha256: 'a'.repeat(64) };
let life = new TrustedUnitLifecycle(db, () => rule);
const created = [];
async function assertKernelMemoryLimits(state) {
  assert.ok(state.ControlGroup?.startsWith('/'));
  const directory = path.resolve('/sys/fs/cgroup', '.' + state.ControlGroup);
  assert.ok(directory.startsWith('/sys/fs/cgroup/'));
  assert.equal((await fs.readFile(path.join(directory, 'memory.max'), 'utf8')).trim(), String(512 * 1048576));
  assert.equal((await fs.readFile(path.join(directory, 'memory.swap.max'), 'utf8')).trim(), '0');
}
async function start(code, retainResult, child = false, mode = 'direct', activeExecutor = executor) {
  const task = { id: randomUUID(), project: 'fixture', devId: 982, queueGeneration: 1 };
  const attempt = { number: 1, unit: `ocw-${task.id.replaceAll('-', '')}-1.service`, dir: path.join(root, task.id) };
  await fs.mkdir(attempt.dir);
  await fs.writeFile(
    path.join(attempt.dir, 'input.json'),
    JSON.stringify({ code, delay: mode === 'lost-reply' ? 1500 : mode === 'long' ? 30000 : 0, child }),
  );
  if (retainResult) assert.ok(life.prepare(task, attempt));
  await activeExecutor.start(task, attempt, { repo: path.join(root, 'project') }, { retainResult });
  created.push(attempt);
  if (retainResult) {
    if (['restart-gap', 'long', 'unbound-child'].includes(mode)) {
      const restarted = new TrustedUnitLifecycle(db, () => rule);
      assert.equal(await restarted.confirmStart(task, attempt, activeExecutor, true), false);
      assert.equal(restarted.row(task, attempt).identity, null);
    } else if (mode === 'first-read' || mode === 'lost-reply') {
      let first = true;
      assert.equal(
        await life.confirmStart(
          task,
          attempt,
          {
            inspect: async (unit) => {
              if (first && mode === 'first-read') {
                first = false;
                throw Error('temporary');
              }
              return executor.inspect(unit);
            },
            startEvidence: (...args) => executor.startEvidence(...args),
          },
          mode !== 'lost-reply',
        ),
        true,
      );
    } else assert.ok(life.bind(task, attempt, await activeExecutor.inspect(attempt.unit)));
  }
  return { task, attempt };
}
try {
  const shortExecutor = new Executor(
    {
      ...config,
      trustedScreenshotCanary: { runtimeSeconds: 4, memoryMiB: 512, swapMiB: 0 },
    },
    { runnerPath: runner },
  );
  const unbounded = await start(0, false, false, 'long', shortExecutor);
  const ordinaryState = await shortExecutor.inspect(unbounded.attempt.unit);
  assert.equal(ordinaryState.RemainAfterExit, 'no');
  assert.equal(ordinaryState.ExitType, 'main');
  assert.equal(ordinaryState.RuntimeMaxUSec, 'infinity');
  assert.equal(ordinaryState.MemoryMax, 'infinity');
  assert.equal(ordinaryState.MemorySwapMax, 'infinity');
  await shortExecutor.stop(unbounded.attempt.unit);

  const bounded = await start(0, true, true);
  await executor.mode(bounded.attempt.unit, 'pressure', { highMiB: 384 }, { retainResult: true });
  await executor.mode(bounded.attempt.unit, 'normal', {}, { retainResult: true });
  const afterMode = await executor.inspect(bounded.attempt.unit);
  assert.equal(afterMode.MemoryMax, String(512 * 1048576));
  assert.equal(afterMode.MemorySwapMax, '0');
  assert.equal(afterMode.ExitType, 'cgroup');
  await assertKernelMemoryLimits(afterMode);
  await executor.stop(bounded.attempt.unit);

  for (const mode of ['long', 'unbound-child']) {
    const sample = await start(0, true, mode === 'unbound-child', mode, shortExecutor);
    const deployed = await shortExecutor.inspect(sample.attempt.unit);
    assert.equal(deployed.MemoryMax, String(512 * 1048576));
    assert.equal(deployed.MemorySwapMax, '0');
    assert.equal(deployed.ExitType, 'cgroup');
    assert.match(deployed.RuntimeMaxUSec, /^4s$/);
    await assertKernelMemoryLimits(deployed);
    assert.equal(shortExecutor.runnerPresence(sample.attempt, deployed), true);
    if (mode === 'unbound-child') {
      // Prove the main runner has exited but its real child keeps the service running.
      const grace = Date.now() + 2000;
      let childState = deployed;
      while (childState.MainPID !== '0' && Date.now() < grace) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        childState = await shortExecutor.inspect(sample.attempt.unit);
      }
      assert.equal(childState.MainPID, '0');
      assert.equal(childState.ActiveState, 'active');
      assert.equal(childState.SubState, 'running');
      assert.equal(shortExecutor.runnerPresence(sample.attempt, childState), true);
    }
    const deadline = Date.now() + 12000;
    let observed;
    do {
      observed = await shortExecutor.inspect(sample.attempt.unit);
      if (observed.Result === 'timeout' && observed.ActiveState === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    // No controller action on the unknown invocation; systemd enforced its own lifetime.
    assert.equal(observed.Result, 'timeout');
    assert.equal(observed.ActiveState, 'failed');
    assert.equal(shortExecutor.runnerPresence(sample.attempt, observed), false);
    assert.equal(life.row(sample.task, sample.attempt).identity, null);
    assert.equal(await life.cleanup(sample.task, sample.attempt, shortExecutor), false);
  }
  const ordinary = await start(0, false);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal((await executor.inspect(ordinary.attempt.unit)).LoadState, 'not-found', 'Обычный быстрый unit выгружен');
  for (const mode of ['first-read', 'lost-reply', 'restart-gap']) {
    const sample = await start(0, true, false, mode);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const observed = await executor.inspect(sample.attempt.unit);
    assert.equal(
      life.success(sample.task, sample.attempt, observed, executor.runnerPresence(sample.attempt, observed)),
      mode !== 'restart-gap',
    );
    db.prepare('INSERT INTO attempt_results VALUES (?,?,?)').run(sample.task.id, 1, 'completed');
    if (mode === 'restart-gap') {
      assert.equal(await life.cleanup(sample.task, sample.attempt, executor), false);
      // Только изолированный владелец фикстуры разбирает unresolved unit, не controller recovery.
      await executor.stop(sample.attempt.unit);
    } else assert.equal(await life.cleanup(sample.task, sample.attempt, executor), true);
  }
  const retained = await start(0, true);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  db.close();
  db = new DatabaseSync(dbPath);
  life = new TrustedUnitLifecycle(db, () => rule);
  const state = await executor.inspect(retained.attempt.unit);
  assert.ok(life.success(retained.task, retained.attempt, state, executor.runnerPresence(retained.attempt, state)));
  assert.equal(
    await life.cleanup(retained.task, retained.attempt, executor),
    false,
    'До durable результата уборка запрещена',
  );
  assert.equal(life.success({ ...retained.task, cancelRequested: true }, retained.attempt, state, false), false);
  assert.equal(life.success(retained.task, retained.attempt, { ...state, InvocationID: 'f'.repeat(32) }, false), false);
  assert.equal(life.success(retained.task, retained.attempt, state, true), false);
  db.prepare('INSERT INTO attempt_results VALUES (?,?,?)').run(retained.task.id, 1, 'completed');
  assert.equal(await life.cleanup(retained.task, retained.attempt, executor), true);
  assert.equal(await life.cleanup(retained.task, retained.attempt, executor), true);
  const interrupted = await start(0, true);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  db.prepare('INSERT INTO attempt_results VALUES (?,?,?)').run(interrupted.task.id, 1, 'completed');
  await assert.rejects(
    life.cleanup(interrupted.task, interrupted.attempt, {
      inspect: (unit) => executor.inspect(unit),
      runnerPresence: (a, s) => executor.runnerPresence(a, s),
      stop: async (unit) => {
        await executor.stop(unit);
        throw new Error('Синтетическое завершение контроллера после stop');
      },
    }),
  );
  db.close();
  db = new DatabaseSync(dbPath);
  life = new TrustedUnitLifecycle(db, () => rule);
  assert.equal(
    await life.cleanup(interrupted.task, interrupted.attempt, executor),
    true,
    'Cleanup intent пережил рестарт',
  );
  const live = await start(0, true, true);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const liveState = await executor.inspect(live.attempt.unit);
  assert.equal(executor.runnerPresence(live.attempt, liveState), true, 'Настоящий потомок остался в cgroup');
  assert.equal(life.success(live.task, live.attempt, liveState, true), false);
  db.prepare('INSERT INTO attempt_results VALUES (?,?,?)').run(live.task.id, 1, 'failed');
  assert.equal(await life.cleanup(live.task, live.attempt, executor), false, 'Cleanup не завершает живого потомка');
  await executor.stop(live.attempt.unit);
  const failed = await start(7, true);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const failure = await executor.inspect(failed.attempt.unit);
  assert.equal(
    life.success(failed.task, failed.attempt, failure, executor.runnerPresence(failed.attempt, failure)),
    false,
  );
  db.prepare('INSERT INTO attempt_results VALUES (?,?,?)').run(failed.task.id, 1, 'failed');
  assert.equal(await life.cleanup(failed.task, failed.attempt, executor), true);
  for (const attempt of created) {
    const observed = await executor.inspect(attempt.unit);
    assert.notEqual(observed.ActiveState, 'active', 'Откат допустим только после drain удержанных units');
  }
  console.log(
    JSON.stringify({
      ok: true,
      ordinaryGc: true,
      retainedAfterRestart: true,
      failureRejected: true,
      cleanupAfterPersist: true,
      firstReadRecovered: true,
      knownLiveLostReplyRecovered: true,
      restartBeforeBindUnresolved: true,
      drainedBeforeRollback: true,
      unboundRunnerAndChildExpired: true,
      resourceUpdatesPreservedCaps: true,
      unrelatedOrdinaryUnitUnchanged: true,
    }),
  );
} finally {
  for (const attempt of created) await executor.stop(attempt.unit).catch(() => {});
  db.close();
  await fs.rm(root, { recursive: true, force: true });
}
