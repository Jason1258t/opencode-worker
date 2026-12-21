import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Executor } from '../executor.mjs';
import { TrustedUnitLifecycle } from '../trusted-unit-lifecycle.mjs';

const runnerPath = fileURLToPath(new URL('./ordinary-unit-editor.mjs', import.meta.url));

export async function launchUnit(t, store, task, attempt, receipt, invocation, control) {
  assert.equal(process.platform, 'linux');
  assert.notEqual(process.getuid(), 0);
  assert.equal(receipt.queueId, task.id);
  assert.equal(receipt.generation, task.queueGeneration);
  assert.equal(receipt.attempt, attempt.number);
  const input = { profile: 'ordinary-unit-fixture', receipt, invocation };
  const bytes = JSON.stringify(input);
  const rule = {
    fixtureId: input.profile,
    manifestSha256: createHash('sha256')
      .update(bytes)
      .update(await readFile(runnerPath))
      .digest('hex'),
  };
  const lifecycle = new TrustedUnitLifecycle(store.db, () => rule);
  const executor = new Executor(
    {
      file: join(control, 'config.json'),
      stateDir: control,
      cpuQuota: '100%',
      trustedScreenshotCanary: { runtimeSeconds: 15, memoryMiB: 512, swapMiB: 0 },
    },
    { runnerPath },
  );
  const workspace = join(attempt.dir, 'edit');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'value.js'), 'export const value = 1;');
  await writeFile(join(attempt.dir, 'input.json'), bytes);
  assert.ok(lifecycle.prepare(task, attempt));
  await executor.start(task, attempt, { repo: dirname(runnerPath) }, { retainResult: true });
  assert.ok(await lifecycle.confirmStart(task, attempt, executor, true));
  const identity = JSON.parse(lifecycle.row(task, attempt).identity);
  t.after(async () => {
    const state = await executor.inspect(attempt.unit);
    if (lifecycle.identity(state) === JSON.stringify(identity)) await executor.stop(attempt.unit);
  });
  return { executor, trustedUnits: lifecycle, unitProof: { dir: attempt.dir, identity } };
}

// Наблюдатель получает состояние от systemd по своей шине, без доступа к объекту контроллера.
export async function observeUnit(start, invocation) {
  const { dir, identity } = start.unitProof;
  const unit = 'ocw-' + start.receipt.queueId.replaceAll('-', '') + '-' + start.receipt.attempt + '.service';
  const attempt = { dir, unit };
  const executor = new Executor({}, { runnerPath });
  const inspect = async () => {
    const state = await executor.inspect(unit);
    assert.equal(state.Id, unit);
    assert.equal(state.LoadState, 'loaded');
    assert.equal(state.ActiveState, 'active');
    assert.equal(state.RemainAfterExit, 'yes');
    assert.equal(state.ExitType, 'cgroup');
    assert.match(state.InvocationID, /^[a-f0-9]{32}$/);
    assert.deepEqual([unit, state.InvocationID, state.ExecMainPID, state.ExecMainStartTimestampMonotonic], identity);
    return state;
  };
  const live = await inspect();
  assert.equal(live.SubState, 'running');
  assert.ok(executor.startEvidence(attempt, live, false));
  const input = { profile: 'ordinary-unit-fixture', receipt: start.receipt, invocation };
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'input.json'), 'utf8')), input);
  await writeFile(join(dir, 'grant.tmp'), JSON.stringify({ ...input, systemd: live.InvocationID }), { flag: 'wx' });
  await rename(join(dir, 'grant.tmp'), join(dir, 'release.json'));
  for (let i = 0; i < 100; i++) {
    const state = await inspect();
    if (state.SubState === 'exited' && executor.runnerPresence(attempt, state) === false) {
      assert.deepEqual(
        [state.MainPID, state.Result, state.ExecMainCode, state.ExecMainStatus],
        ['0', 'success', '1', '0'],
      );
      const result = JSON.parse(await readFile(join(dir, 'result.json'), 'utf8'));
      assert.deepEqual(result, { ok: true, ordinaryReview: 'ordinary-review.json', systemd: live.InvocationID });
      return identity;
    }
    await delay(50);
  }
  throw Error('Нет подтверждения выхода службы');
}
