import { readlinkSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Executor } from '../executor.mjs';
import { TrustedUnitLifecycle } from '../trusted-unit-lifecycle.mjs';
import { hosted } from './ordinary-hosted-channel.mjs';
import { observedRunnerModel } from './ordinary-linux-model.mjs';

const path = (...p) => join(hosted, ...p);
const unitName = (id) => 'ocw-' + id.replaceAll('-', '') + '-1.service';
const inputPath = () => path('input', 'input.json');
async function signal(name, value) {
  process.umask(0o022);
  try {
    await writeFile(path('input', name + '.tmp'), value, { flag: 'wx', mode: 0o644 });
  } finally {
    process.umask(0o027);
  }
  await rename(path('input', name + '.tmp'), path('input', name));
}

// Команды управления остаются в оболочке CI. Здесь только чтение системной службы.
class HostedExecutor extends Executor {
  constructor() {
    super({}, { runnerPath: path('worker', 'test', 'ordinary-hosted-editor.mjs') });
  }
  startEvidence(attempt, state) {
    if (!/^[1-9][0-9]*$/.test(state.MainPID) || state.MainPID !== state.ExecMainPID) return false;
    const command = [process.execPath, this.runnerPath, join(attempt.dir, 'input.json')];
    const expected = ['/usr/bin/setpriv', '--reuid=10483', '--regid=10483', '--clear-groups', ...command];
    if (
      (state.ExecStart.match(/argv\[\]=/g) ?? []).length !== 1 ||
      /path=([^;]+)/.exec(state.ExecStart)?.[1]?.trim() !== expected[0] ||
      /argv\[\]=([^;]+)/.exec(state.ExecStart)?.[1]?.trim() !== expected.join(' ')
    )
      return false;
    const proc = '/proc/' + state.MainPID;
    const status = readFileSync(proc + '/status', 'utf8');
    return (
      /^Uid:\s+10483\s+10483\s+10483\s+10483$/m.test(status) &&
      /^Gid:\s+10483\s+10483\s+10483\s+10483$/m.test(status) &&
      /^CapEff:\s+0+$/m.test(status) &&
      /^NoNewPrivs:\s+1$/m.test(status) &&
      readFileSync(proc + '/cmdline', 'utf8') === command.join('\0') + '\0'
    );
  }
  async inspect(unit) {
    assert.match(unit, /^ocw-[a-f0-9]{32}-1\.service$/);
    // Два новых последовательных наблюдения исключают повтор устаревшего снимка.
    const file = path('monitor', 'state');
    let first;
    for (let i = 0; i < 100; i++) {
      const data = await readFile(file, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (data) {
        const state = Object.fromEntries(
          data
            .trim()
            .split('\n')
            .map((line) => [line.split('=')[0], line.slice(line.indexOf('=') + 1)]),
        );
        const seq = Number(state.Sequence);
        assert.equal(state.Id, unit);
        assert.ok(Number.isSafeInteger(seq) && seq > 0);
        first ??= seq;
        assert.ok(seq >= first);
        if (seq > first) {
          assert.ok(seq > (this.lastSequence ?? 0));
          this.lastSequence = seq;
          return state;
        }
      }
      await delay(50);
    }
    throw Error('Нет свежего состояния службы редактора');
  }
  async stop(unit) {
    const state = await this.inspect(unit);
    assert.equal(state.InvocationID, this.invocation);
    assert.equal(state.SubState, 'exited');
    await signal('stop', this.invocation);
    for (let i = 0; i < 100; i++) {
      const stopped = await readFile(path('stopped'), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (stopped === this.invocation) return;
      await delay(100);
    }
    throw Error('Нет подтверждения остановки');
  }
}
function exact(state, unit) {
  assert.deepEqual(
    [
      state.Id,
      state.LoadState,
      state.ActiveState,
      state.PrivateNetwork,
      state.NoNewPrivileges,
      state.RemainAfterExit,
      state.ExitType,
    ],
    [unit, 'loaded', 'active', 'yes', 'yes', 'yes', 'cgroup'],
  );
  assert.match(state.InvocationID, /^[a-f0-9]{32}$/);
  if (state.SubState === 'running') assert.ok(state.ControlGroup.endsWith('/' + unit));
  return [unit, state.InvocationID, state.ExecMainPID, state.ExecMainStartTimestampMonotonic];
}

export async function launchHosted(store, task, attempt, input) {
  assert.equal(attempt.unit, unitName(task.id));
  assert.equal(input.queueId, task.id);
  const bytes = JSON.stringify(input);
  const executor = new HostedExecutor();
  const rule = {
    fixtureId: 'ordinary-hosted',
    manifestSha256: createHash('sha256')
      .update(bytes)
      .update(await readFile(executor.runnerPath))
      .digest('hex'),
  };
  const trustedUnits = new TrustedUnitLifecycle(store.db, () => rule);
  assert.ok(trustedUnits.prepare(task, attempt));
  await signal('input.json', bytes);
  await signal('unit', attempt.unit);
  for (let i = 0; i < 200; i++) {
    try {
      await readFile(path('started'));
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || i === 199) throw error;
    }
    await delay(100);
  }
  const state = await executor.inspect(attempt.unit);
  const identity = exact(state, attempt.unit);
  executor.invocation = state.InvocationID;
  const launch = { ...attempt, dir: path('input') };
  assert.ok(await trustedUnits.confirmStart(task, launch, executor, false));
  assert.deepEqual(JSON.parse(trustedUnits.row(task, attempt).identity), identity);
  async function checkLaunch() {
    const live = await executor.inspect(attempt.unit);
    assert.deepEqual(exact(live, attempt.unit), identity);
    assert.equal(live.SubState, 'running');
    assert.ok(executor.startEvidence(launch, live, false));
  }
  return { executor, trustedUnits, checkLaunch, unitProof: { dir: path('output'), identity } };
}

export async function observeHosted(start, invocation) {
  const executor = new HostedExecutor();
  const unit = unitName(start.queueId);
  const state = await executor.inspect(unit);
  const identity = exact(state, unit);
  assert.deepEqual(identity, start.unitProof.identity);
  assert.equal(state.SubState, 'running');
  assert.ok(executor.startEvidence({ dir: path('input') }, state, false));
  assert.match(readFileSync('/proc/' + state.MainPID + '/status', 'utf8'), /^Uid:\s+10483\s+10483\s+10483\s+10483$/m);
  const input = {
    queueId: start.queueId,
    invocation,
    queue: start.queue,
    pack: start.packFile,
    brief: start.brief,
    profile: start.profile,
    digest: start.digest,
    input: start.input,
  };
  assert.deepEqual(JSON.parse(await readFile(inputPath(), 'utf8')), input);
  const model = await observedRunnerModel(
    Number(state.MainPID),
    start.key,
    path('worker', 'runner.mjs'),
    path('output', 'private', 'input.json'),
  );
  await writeFile(
    path('grant', 'release.tmp'),
    JSON.stringify({
      ...input,
      systemd: state.InvocationID,
      url: model.url,
      key: model.key,
      network: readlinkSync('/proc/self/ns/net'),
    }),
    { mode: 0o644, flag: 'wx' },
  );
  await rename(path('grant', 'release.tmp'), path('grant', 'release.json'));
  for (let i = 0; i < 400; i++) {
    const current = await executor.inspect(unit);
    assert.deepEqual(exact(current, unit), identity);
    if (current.SubState === 'exited' && executor.runnerPresence({ dir: path('input') }, current) === false) {
      assert.deepEqual(
        [current.MainPID, current.Result, current.ExecMainCode, current.ExecMainStatus],
        ['0', 'success', '1', '0'],
      );
      const native = JSON.parse(await readFile(path('output', 'execution.json'), 'utf8'));
      assert.equal(native.systemd, state.InvocationID);
      return { native, systemd: identity, calls: model.finish() };
    }
    await delay(100);
  }
  throw Error('Редактор не завершён');
}
