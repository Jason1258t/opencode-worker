import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from '../worker.mjs';
import { loadConfig } from '../config.mjs';
import { createApi } from '../api.mjs';
import { createControl } from '../worker-control.mjs';
import { startOperatorControl } from '../operator-control.mjs';
import { ordinaryTaskService } from '../ordinary-task-service.mjs';
import { createTfcPlansTracker } from '../tracker-tfc-plans.mjs';

function fixture(t) {
  const stateDir = mkdtempSync('/tmp/ocw-panel-');
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const file = join(stateDir, 'config.json');
  const raw = {
    stateDir,
    environmentFile: join(stateDir, 'worker.env'),
    token: 'x'.repeat(40),
    model: '',
    projects: { fixture: { repo: stateDir } },
  };
  writeFileSync(raw.environmentFile, '');
  return (patch) => {
    writeFileSync(file, JSON.stringify({ ...raw, ...patch }));
    return loadConfig(file);
  };
}

test('Ядро Worker не импортирует реализацию трекера', () => {
  const core = readFileSync(new URL('../worker.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(core, /tracker-tfc-plans|TfcPlansTracker/);
});

test('Проверка канала и трекера предшествует открытию очереди', (t) => {
  const config = fixture(t);
  const legacy = config();
  assert.equal(legacy.strictDirectPanel, false);
  assert.throws(() => config({ strictDirectPanel: 'false' }), /strictDirectPanel/);
  const directChannel = { workerId: 'main' };
  const pack = createTfcPlansTracker({ url: 'https://pack.invalid', token: 'test', agentName: 'OCWorker' });
  const strict = config({ strictDirectPanel: true });
  for (const settings of [legacy, strict]) {
    assert.throws(() => new Worker(settings, {}, undefined, pack, { directChannel }), /снимку трекера/);
  }
  const noName = { ...legacy, agentName: undefined };
  for (const agentName of [undefined, null, '', '  ', 'oCwOrKeR']) {
    const tracker = createTfcPlansTracker({ url: 'https://pack.invalid', token: 'test', agentName });
    assert.equal(tracker.enabled, true);
    assert.throws(() => new Worker(noName, {}, undefined, tracker, { directChannel }), /снимку трекера/);
    assert.throws(
      () => new Worker({ ...legacy, agentName: 'Other' }, {}, undefined, tracker, { directChannel }),
      /снимку трекера/,
    );
  }
  const independent = { requiresAdmissionSnapshot: () => true };
  assert.throws(() => new Worker(legacy, {}, undefined, independent, { directChannel }), /снимку трекера/);
  assert.throws(() => new Worker(strict, {}), /прямой канал/);
  assert.equal(existsSync(join(legacy.stateDir, 'queue.db')), false);
  const source = { project: 'fixture', url: 'https://ocw.invalid', refPrefix: 'tfc:pack/pack:' };
  const ordinaryFree = {
    profile: 'ordinary-local-code-v1',
    dataPolicy: 'public-source-and-card',
    route: 'auto:ocworker-free',
    sourceCommit: 'a'.repeat(40),
    requiredTools: ['read', 'edit'],
    files: ['src/public.ts'],
  };
  const addressed = config({
    strictDirectPanel: true,
    ordinaryTaskService: source,
    freellmapiEnabled: true,
    freellmapiKey: 'f'.repeat(20),
    projects: { fixture: { repo: legacy.stateDir, ordinaryFree } },
  });
  const taskService = ordinaryTaskService(addressed, { OCW_TASK_TOKEN: 'test' });
  assert.throws(
    () => ordinaryTaskService(addressed, { OCW_TASK_TOKEN: 'test', TFC_PACK_TOKEN: 'test' }),
    /без ключей Pack/,
  );
  const other = config({ agentName: 'Other' });
  for (const [settings, tracker, channel] of [
    [legacy, pack, null],
    [legacy, null, directChannel],
    [strict, createTfcPlansTracker({ url: 'https://pack.invalid' }), directChannel],
    [addressed, taskService, directChannel],
    [
      other,
      createTfcPlansTracker({ url: 'https://pack.invalid', token: 'test', agentName: other.agentName }),
      directChannel,
    ],
  ]) {
    const worker = new Worker(settings, {}, undefined, tracker, { directChannel: channel });
    worker.store.close();
  }
});

test('Служба отклоняет несовместимый источник из файла и окружения процесса до queue.db', (t) => {
  const config = fixture(t);
  for (const strictDirectPanel of [false, true]) {
    const settings = config({ strictDirectPanel });
    const key = join(settings.stateDir, 'test-token');
    writeFileSync(key, 'fixture');
    writeFileSync(settings.environmentFile, 'TFC_PACK_URL=https://pack.invalid\n');
    const result = spawnSync(process.execPath, ['serve.mjs', settings.file], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 5000,
      env: {
        HOME: settings.stateDir,
        OCW_WSS_URL: 'wss://127.0.0.1/ocw/events',
        OCW_WSS_TOKEN_FILE: key,
        TFC_PACK_TOKEN: 'test',
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /несовместим с запуском по снимку трекера/);
    assert.equal(existsSync(join(settings.stateDir, 'queue.db')), false);
  }
});

async function post(address, path, headers = {}) {
  const destination = typeof address === 'string' ? { socketPath: address } : { host: '127.0.0.1', port: address.port };
  const req = request({ ...destination, path, method: 'POST', headers, agent: false });
  req.end();
  const [res] = await once(req, 'response');
  res.resume();
  await once(res, 'end');
  return res.statusCode;
}

test('Старое управление → строгая панель → откат с сохранением пауз и квитанций', async (t) => {
  const config = fixture(t);
  const ts = Date.now();
  const fields = (version, id = 'legacy', executor = '') => [
    null,
    id,
    'main',
    executor,
    '',
    '',
    version,
    ts,
    ts + 30000,
    'admin',
  ];
  let prior;
  for (const mode of ['legacy', 'strict', 'rollback']) {
    const strictDirectPanel = mode === 'strict';
    const settings = config({ strictDirectPanel });
    const directChannel = { workerId: 'main' };
    const worker = new Worker(settings, {}, undefined, null, { directChannel });
    worker.publishSnapshot = async () => {};
    const { store } = worker;
    const control = createControl(worker, 'main');
    directChannel.control = control;
    const server = createApi(worker);
    const headers = { authorization: 'Bearer ' + settings.token, 'x-forwarded-for': '127.0.0.1' };
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let operator;
    try {
      const http = (path) => post(server.address(), path, headers);
      if (mode === 'legacy') {
        assert.equal(await http('/executors/main/pause'), 200);
        assert.equal(store.executorPaused('main'), true);
        prior = fields(control.version());
        assert.equal(control.invoke('PauseExecutor', prior)[1], 3);
        continue;
      }
      assert.equal(store.paused(), true);
      assert.equal(store.executorPaused('main'), true);
      assert.equal(control.invoke('GetCommandResult', prior)[4], 1);
      if (mode === 'rollback') {
        assert.equal(await http('/resume'), 200);
        assert.equal(control.invoke('ResumeExecutor', fields(control.version(), 'old', 'main'))[1], 3);
        assert.equal(store.paused(), false);
        assert.equal(store.executorPaused('main'), false);
        continue;
      }
      for (const path of ['/admin/update', '/admin/self-update']) assert.equal(await http(path), 403);
      for (const path of ['/update/acquire', '/update/restore']) assert.equal(await http(path), 404);
      const version = control.version();
      assert.equal(control.invoke('PauseExecutor', prior)[5], 'missing_epoch');
      for (const action of ['pause', 'resume']) {
        for (const target of ['', 'main', 'freellmapi']) {
          assert.equal(await http(target ? '/executors/' + target + '/' + action : '/' + action), 403);
          const method = action === 'pause' ? 'PauseExecutor' : 'ResumeExecutor';
          const cmd = fields(version, 'test', target);
          for (const payload of [undefined, Buffer.alloc(0), Buffer.from('{}')]) {
            cmd[11] = payload;
            assert.equal(control.invoke(method, cmd)[5], 'missing_epoch');
          }
        }
      }
      assert.equal(await http('/run'), 403);
      assert.equal(await http('/schedule'), 403);
      assert.equal(await post(server.address(), '/pause'), 401);
      assert.equal(control.version(), version);
      assert.equal(store.db.prepare('select count(*) n from control_receipts').get().n, 1);
      const cmd = fields(version, 'strict');
      cmd[11] = Buffer.from(JSON.stringify({ expectedWorkerEpoch: control.workerEpoch - 1 }));
      assert.equal(control.invoke('ResumeExecutor', cmd)[5], 'stale_epoch');
      cmd[11] = Buffer.from(JSON.stringify({ expectedWorkerEpoch: control.workerEpoch }));
      assert.equal(control.invoke('ResumeExecutor', cmd)[1], 3);
      assert.equal(store.paused(), false);
      chmodSync(settings.stateDir, 0o750);
      await assert.rejects(startOperatorControl(settings.stateDir, directChannel), /закрытый/);
      chmodSync(settings.stateDir, 0o700);
      operator = await startOperatorControl(settings.stateDir, directChannel);
      const local = (path) => post(operator.address(), path);
      assert.equal(await local('/run'), 403);
      assert.equal(await local('/pause'), 200);
      assert.equal(store.paused(), true);
      assert.equal(await local('/executors/main/resume'), 200);
      assert.equal(store.executorPaused('main'), false);
      assert.equal(await local('/executors/main/pause'), 200);
      assert.equal(await local('/resume'), 200);
      assert.equal(await local('/pause'), 200);
      assert.ok(control.version() > version);
    } finally {
      operator?.close();
      server.close();
      store.close();
    }
  }
});

test('TaskService принимает очередь без POST до захвата и не возвращает снятые задания в трекер', async (t) => {
  const settings = fixture(t)({
    strictDirectPanel: true,
    ordinaryTaskService: { project: 'fixture', url: 'https://ocw.invalid', refPrefix: 'tfc:pack/pack:' },
  });
  const calls = [];
  const tracker = { siteUrl: 'https://example.invalid', note: async (...args) => calls.push(args) };
  const worker = new Worker(settings, {}, undefined, tracker, { directChannel: {} });
  t.after(() => worker.store.close());
  const rows = [41, 42].map((id) => ({
    id,
    project: 'fixture',
    title: 'Документ',
    body: 'Проверить',
    kind: 'docs',
    area: 'public-docs-review',
    status: 'queued',
    workerMayTake: true,
    queueGeneration: 1,
    queuedAt: Date.now(),
  }));
  await worker.adoptTrackerQueue(rows);
  assert.equal(worker.store.list().length, 2);
  await worker.adoptTrackerQueue([]);
  for (const task of worker.store.list()) {
    assert.equal(task.status, 'cancelled');
    assert.equal(task.attempts.length, 0);
    assert.ok(!task.trackerOutcome);
  }
  assert.deepEqual(calls, []);
  await worker.adoptTrackerQueue(rows);
  assert.equal(worker.store.list().length, 2);
  await worker.adoptTrackerQueue(rows.map((row) => ({ ...row, queueGeneration: 2 })));
  assert.equal(worker.store.list().filter((x) => x.status === 'pending').length, 2);
});
