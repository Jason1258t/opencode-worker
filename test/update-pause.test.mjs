import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../store.mjs';
import { createControl } from '../worker-control.mjs';
import { startOperatorControl } from '../operator-control.mjs';

async function fixture(t) {
  const dir = realpathSync(mkdtempSync('/tmp/up-'));
  mkdirSync(join(dir, '.config/ocw'), { recursive: true });
  const config = (strictDirectPanel) =>
    writeFileSync(join(dir, '.config/ocw/config.json'), JSON.stringify({ stateDir: dir, strictDirectPanel }));
  config(true);
  let server, store, control;
  async function close() {
    if (server) await new Promise((r) => server.close(r));
    store?.close();
  }
  t.after(async () => {
    await close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function restart() {
    await close();
    store = new Store(join(dir, 'queue.db'));
    control = createControl({ store, config: { strictDirectPanel: true }, publishSnapshot: async () => {} }, 'main');
    server = await startOperatorControl(dir, { control, workerId: 'main' });
    return control;
  }
  await restart();
  async function call(owner, epoch = control.workerEpoch) {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../update-pause.mjs', import.meta.url)), dir, dir, owner ? 'restore' : 'acquire'],
      { env: { HOME: dir } },
    );
    let out = '',
      err = '';
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (err += b));
    child.stdin.end(
      (owner ? owner + '\n' : '') +
        JSON.stringify({
          updatePauseEpoch: epoch || undefined,
          stopping: false,
          paused: store.paused(),
          socketPath: '/ignored',
        }),
    );
    const [code] = await once(child, 'close');
    if (code !== 0) {
      assert.match(err, /нужна проверка/);
      assert.equal(out, '');
      return null;
    }
    return out;
  }
  return {
    dir,
    restart,
    call,
    config,
    get store() {
      return store;
    },
    get control() {
      return control;
    },
  };
}

test('Смена выпуска и откат с живой базой сохраняют только собственную паузу', async (t) => {
  const f = await fixture(t);
  const old = f.control;
  const id = await f.call();
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(f.store.paused(), true);
  await f.restart();
  assert.equal(await f.call(id, old.workerEpoch), null);
  assert.equal(await f.call('0'.repeat(32)), null);
  assert.equal(f.store.paused(), true);
  await f.restart();
  assert.equal(await f.call(id), 'restored');
  assert.equal(f.store.paused(), false);
  assert.equal(await f.call(id), null);
});
test('Исходная пауза, потеря квитанции и повторная пауза оператора', async (t) => {
  const f = await fixture(t);
  f.store.pause(true);
  const version = f.control.version();
  assert.equal(await f.call(), 'preserved');
  assert.equal(f.control.version(), version);
  f.store.pause(false);
  const id = await f.call();
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(await f.call(), 'preserved');
  f.store.pause(true);
  await f.restart();
  assert.equal(await f.call(id), null);
  assert.equal(f.store.paused(), true);
});
test('Ошибка SQLite отменяет запись, несовместимая эпоха и старый протокол закрыты', async (t) => {
  const f = await fixture(t);
  f.store.db.exec(
    "CREATE TRIGGER broken BEFORE INSERT ON settings WHEN NEW.key='update-pause' BEGIN SELECT RAISE(ABORT,'test'); END",
  );
  assert.equal(await f.call(), null);
  assert.equal(f.store.paused(), false);
  assert.equal(await f.call(null, '../../fake'), null);
  assert.equal(await f.call(null, 0), null);
  f.config(false);
  assert.equal(await f.call(), null);
  assert.equal(await f.call(null, 0), 'legacy');
  assert.equal(await f.call('a'.repeat(32), 0), null);
});
test('Функции shell без запуска обновления, реальных команд службы и сети', () => {
  const script = readFileSync(new URL('../update.sh', import.meta.url), 'utf8');
  const funcs = script.slice(script.indexOf('acquire_update_pause()'), script.indexOf('restart_api()'));
  const run = (reply, commands) => {
    const result = spawnSync(
      'bash',
      [
        '-c',
        funcs +
          `
 SCRIPT_DIR=/unused WORKER_HOME=/unused CONTROL_DIR=/unused PAUSED_BEFORE=0 PAUSED_SET=0 STRICT_PAUSE=0
 log(){ :; }
 api_pause(){ echo pause; return "$pause_rc"; }
 api_resume(){ echo resume; }
 api_status_safe(){ echo '{}'; }
 run_as_worker(){ cat >/dev/null; echo "$reply"; }
 pause_rc=0
 ` +
          commands,
      ],
      { env: { reply, PATH: '/bin:/usr/bin' }, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(run('legacy', 'acquire_update_pause X && restore_update_pause'), 'pause\nresume');
  assert.equal(run('legacy', 'pause_rc=1; ! acquire_update_pause X && restore_update_pause'), 'pause');
  assert.equal(run('preserved', 'acquire_update_pause X && restore_update_pause'), '');
  assert.equal(
    run('b'.repeat(32), 'acquire_update_pause X && reply=invalid && ! restore_update_pause && restore_update_pause'),
    '',
  );
  assert.equal(run('invalid', '! acquire_update_pause X && restore_update_pause'), '');
});

test('Старый процесс с ещё открытым сокетом теряет право изменения паузы', async (t) => {
  const f = await fixture(t);
  const id = await f.call();
  const next = createControl(
    { store: f.store, config: { strictDirectPanel: true }, publishSnapshot: async () => {} },
    'main',
  );
  assert.equal(await f.call(id), null);
  assert.equal(f.store.paused(), true);
  assert.equal(next.updatePause('restore', id), 'restored');
  assert.equal(await f.call(), null);
  assert.equal(f.store.paused(), false);
});
test('Клиент shell восстанавливает паузу после имитации рестарта службы', async (t) => {
  const f = await fixture(t);
  const script = readFileSync(new URL('../update.sh', import.meta.url), 'utf8');
  const funcs = script.slice(script.indexOf('acquire_update_pause()'), script.indexOf('restart_api()'));
  const child = spawn(
    'bash',
    [
      '-c',
      funcs +
        `
 set -eu -o pipefail
 PAUSED_BEFORE=0 PAUSED_SET=0 STRICT_PAUSE=0
 log(){ :; }
 run_as_worker(){ "$@"; }
 api_status_safe(){ echo "$status"; }
 acquire_update_pause "$status"
 echo ready
 read -r status
 restore_update_pause
 `,
    ],
    {
      env: {
        PATH: join(process.execPath, '..') + ':/bin:/usr/bin',
        WORKER_HOME: f.dir,
        CONTROL_DIR: f.dir,
        SCRIPT_DIR: fileURLToPath(new URL('../', import.meta.url)),
        status: JSON.stringify({ updatePauseEpoch: f.control.workerEpoch, stopping: false }),
      },
    },
  );
  const done = once(child, 'close');
  t.after(() => child.kill());
  assert.equal(String((await Promise.race([once(child.stdout, 'data'), done]))[0]).trim(), 'ready');
  assert.equal(f.store.paused(), true);
  await f.restart();
  child.stdin.end(JSON.stringify({ updatePauseEpoch: f.control.workerEpoch, stopping: false }) + '\n');
  assert.equal((await done)[0], 0);
  assert.equal(f.store.paused(), false);
});
