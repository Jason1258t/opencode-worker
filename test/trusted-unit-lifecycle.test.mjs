import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { TrustedUnitLifecycle } from '../trusted-unit-lifecycle.mjs';
import { Executor } from '../executor.mjs';

const task = { id: '2b7b370c-4bd2-4028-80a3-9101c90b917e', project: 'tfc-plans', devId: 982, queueGeneration: 3 };
const attempt = { number: 1, unit: 'ocw-2b7b370c4bd2402880a39101c90b917e-1.service' };
const state = {
  Id: attempt.unit,
  LoadState: 'loaded',
  RemainAfterExit: 'yes',
  InvocationID: 'a'.repeat(32),
  ExecMainPID: '123',
  ExecMainStartTimestampMonotonic: '456',
  MainPID: '0',
  ActiveState: 'active',
  SubState: 'exited',
  Result: 'success',
  ExecMainCode: '1',
  ExecMainStatus: '0',
};
const rule = { fixtureId: 'freellmapi-mobile', manifestSha256: 'b'.repeat(64) };

test('Защищённая запись сохраняет привязку и identity после пересоздания контроллера', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE attempt_results (task_id TEXT, number INTEGER, outcome TEXT)');
  let authorized = true,
    bootId = 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    stops = 0;
  const controller = () => new TrustedUnitLifecycle(db, () => (authorized ? rule : null), { bootId: () => bootId });
  try {
    const first = controller();
    assert.equal(first.prepare(task, attempt), true);
    assert.equal(first.success(task, attempt, state, false), false);
    assert.equal(first.bind(task, attempt, state), true);
    const restarted = controller();
    assert.equal(restarted.success(task, attempt, state, false), true);
    for (const patch of [
      { InvocationID: 'd'.repeat(32) },
      { ExecMainPID: '999' },
      { ExecMainStartTimestampMonotonic: '457' },
      { LoadState: 'not-found' },
      { Result: 'exit-code' },
      { ExecMainStatus: '1' },
      { ExecMainCode: '2' },
      { MainPID: '123' },
      { SubState: 'running' },
      { RemainAfterExit: 'no' },
    ])
      assert.equal(restarted.success(task, attempt, { ...state, ...patch }, false), false);
    assert.equal(restarted.success({ ...task, cancelRequested: true }, attempt, state, false), false);
    assert.equal(restarted.success({ ...task, queueGeneration: 4 }, attempt, state, false), false);
    assert.equal(restarted.success(task, attempt, state, true), false);
    assert.equal(restarted.success(task, attempt, state, null), false);
    authorized = false;
    assert.equal(restarted.success(task, attempt, state, false), false);
    authorized = true;
    bootId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    assert.equal(restarted.success(task, attempt, state, false), false);
    bootId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const executor = { inspect: async () => state, runnerPresence: async () => false, stop: async () => stops++ };
    assert.equal(await restarted.cleanup(task, attempt, executor), false);
    db.prepare('INSERT INTO attempt_results VALUES (?,?,?)').run(task.id, attempt.number, 'completed');
    assert.equal(
      await restarted.cleanup(task, attempt, {
        ...executor,
        inspect: async () => ({ ...state, InvocationID: 'd'.repeat(32) }),
      }),
      false,
    );
    assert.equal(stops, 0);
    authorized = false;
    assert.equal(await restarted.cleanup(task, attempt, executor), true);
    assert.equal(await controller().cleanup(task, attempt, executor), true);
    assert.equal(stops, 1);
  } finally {
    db.close();
  }
});

test('Намерение cleanup сохраняется до stop и восстанавливается после исчезновения unit', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE attempt_results (task_id TEXT, number INTEGER, outcome TEXT)');
  const life = () => new TrustedUnitLifecycle(db, () => rule, { bootId: () => 'cccccccc-cccc-cccc-cccc-cccccccccccc' });
  try {
    const original = life();
    original.prepare(task, attempt);
    original.bind(task, attempt, state);
    db.prepare('INSERT INTO attempt_results VALUES (?,?,?)').run(task.id, 1, 'completed');
    assert.equal(
      await life().cleanup(task, attempt, {
        inspect: async () => ({
          Id: attempt.unit,
          LoadState: 'not-found',
          ActiveState: 'inactive',
          SubState: 'dead',
          MainPID: '0',
        }),
        runnerPresence: () => false,
        stop: async () => {
          throw new Error('Без intent нельзя останавливать');
        },
      }),
      false,
      'Исчезновение unit без durable cleanup intent не подтверждает уборку',
    );
    let stops = 0;
    await assert.rejects(
      life().cleanup(task, attempt, {
        inspect: async () => state,
        runnerPresence: () => false,
        stop: async () => {
          stops++;
          throw new Error('Потерян ответ stop');
        },
      }),
    );
    const absent = {
      Id: attempt.unit,
      LoadState: 'not-found',
      ActiveState: 'inactive',
      SubState: 'dead',
      MainPID: '0',
    };
    assert.equal(
      await life().cleanup(task, attempt, {
        inspect: async () => absent,
        runnerPresence: () => false,
        stop: async () => {
          throw new Error('Повтор запрещён');
        },
      }),
      true,
    );
    assert.equal(stops, 1);
  } finally {
    db.close();
  }
});

test('Startup подтверждается ограниченно и не усыновляется новым контроллером', async () => {
  for (const mode of ['first-read', 'false-bind', 'lost-reply', 'restart-gap']) {
    const db = new DatabaseSync(':memory:');
    const make = () =>
      new TrustedUnitLifecycle(db, () => rule, { bootId: () => 'cccccccc-cccc-cccc-cccc-cccccccccccc' });
    try {
      const original = make();
      original.prepare(task, attempt);
      let reads = 0;
      const executor = {
        inspect: async () => {
          if (++reads === 1 && mode === 'first-read') throw Error('temporary');
          return state;
        },
        startEvidence: (_a, _s, acknowledged) => (mode === 'lost-reply' ? !acknowledged : acknowledged),
      };
      if (mode === 'restart-gap') {
        const restarted = make();
        assert.equal(restarted.bind(task, attempt, state), false);
        assert.equal(await restarted.confirmStart(task, attempt, executor, true), false);
        assert.equal(restarted.row(task, attempt).identity, null);
      } else {
        if (mode === 'false-bind') {
          const bind = original.bind.bind(original);
          let first = true;
          original.bind = (...args) => {
            if (first) {
              first = false;
              return false;
            }
            return bind(...args);
          };
        }
        assert.equal(await original.confirmStart(task, attempt, executor, mode !== 'lost-reply'), true);
        assert.equal(original.success(task, attempt, state, false), true);
      }
    } finally {
      db.close();
    }
  }
});

test('Startup evidence требует точную единственную ExecStart и живое доказательство при потерянном ответе', () => {
  const executor = new Executor({}, { runnerPath: '/fixture/runner.mjs' });
  const sample = { dir: '/fixture/attempt' };
  const command = `{ path=${process.execPath} ; argv[]=${process.execPath} /fixture/runner.mjs /fixture/attempt/input.json ; ignore_errors=no ; }`;
  const observed = { ExecStart: command, MainPID: '0', ExecMainPID: '123' };
  assert.equal(executor.startEvidence(sample, observed, true), true);
  assert.equal(executor.startEvidence(sample, observed, false), false);
  for (const ExecStart of [
    '',
    command.replace(`path=${process.execPath}`, 'path=/foreign/node'),
    command.replace('/fixture/runner.mjs', '/foreign/runner.mjs'),
    command + command,
  ])
    assert.equal(executor.startEvidence(sample, { ...observed, ExecStart }, true), false);
});
