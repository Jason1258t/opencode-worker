import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

const packDir = process.env.OCW_REAL_PACK_DIR;
const root = '/run/ocw-one-card';
const hash = (x) => createHash('sha256').update(x).digest('hex');
const credential = () => 'tfcr_' + randomBytes(32).toString('base64url');
function sudo(...args) {
  return execFileSync('/usr/bin/sudo', ['-n', ...args], { encoding: 'utf8' });
}

test(
  'native fixed negative unit, ordered real Pack authority and exact retry after lost reply',
  { timeout: 65_000 },
  async (t) => {
    assert.equal(process.env.GITHUB_ACTIONS, 'true', 'The native test needs a disposable workflow VM');
    assert.match(packDir, /^\//);
    const tmp = await mkdtemp(join(tmpdir(), 'ocw-one-card-'));
    const id = randomBytes(16).toString('hex');
    const dir = join(root, id);
    const unit = 'ocw-one-card-fail-' + id + '.service';
    const unitPath = '/run/systemd/system/' + unit;
    const users = [];
    let pack, front;
    t.after(async () => {
      front?.closeAllConnections();
      front?.close();
      if (pack && pack.exitCode === null && pack.signalCode === null) {
        await new Promise((ok) => {
          pack.once('exit', ok);
          pack.kill();
        });
      }
      const clean = (...args) => {
        try {
          sudo(...args);
        } catch {
          /* Continue independent fixture cleanup. */
        }
      };
      clean('systemctl', 'stop', unit);
      clean('rm', '-f', unitPath);
      clean('systemctl', 'daemon-reload');
      clean('rm', '-rf', dir, '/var/lib/ocw-one-card-ci-' + id);
      for (const name of users.reverse()) clean('userdel', name);
      await rm(tmp, { recursive: true, force: true });
    });

    function user(suffix) {
      const name = 'ocwc-' + id.slice(0, 9) + suffix;
      sudo('useradd', '--system', '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', name);
      users.push(name);
      return {
        name,
        uid: Number(execFileSync('/usr/bin/id', ['-u', name], { encoding: 'utf8' }).trim()),
        gid: Number(execFileSync('/usr/bin/id', ['-g', name], { encoding: 'utf8' }).trim()),
      };
    }
    const controller = user('c');
    const verifier = user('v');
    const runner = user('r');
    const runtime = '/var/lib/ocw-one-card-ci-' + id;
    sudo('install', '-d', '-o', 'root', '-g', 'root', '-m', '0755', root, dir, runtime);
    for (const [name, owner, mode] of [
      ['controller', controller.name, '0700'],
      ['verifier', verifier.name, '0700'],
      ['handoff', controller.name, '0755'],
      ['witness', verifier.name, '0755'],
    ])
      sudo('install', '-d', '-o', owner, '-g', owner, '-m', mode, join(dir, name));
    const names = [
      'reconcile-one-card.mjs',
      'one-card-failure-authority.mjs',
      'reconciliation-controller.mjs',
      'terminal-reconciliation.mjs',
    ];
    for (const file of names)
      sudo('install', '-o', 'root', '-g', 'root', '-m', '0644', resolve(file), join(runtime, file));
    sudo('/bin/bash', resolve('copy-runtime-domains.sh'), resolve('.'), runtime);

    const store = join(tmp, 'pack');
    const ordinary = { id: 'fixture-worker', name: 'fixture-worker', role: 'worker' };
    const admin = { id: 'fixture-admin', name: 'fixture-admin', role: 'admin' };
    const packDev = await import(pathToFileURL(join(packDir, 'pack-server/lib/dev.mjs')));
    const seed = packDev.openDev(store);
    const [, created] = await seed.route(
      'POST',
      ['tasks'],
      new URLSearchParams(),
      {
        title: 'Fixed harmless scope',
        project: 'fixture-site',
        status: 'queued',
        checklist: ['Do not check'],
      },
      { ...admin, via: 'key' },
    );
    seed.close();
    const task = created.task;
    const [controllerToken, verifierToken] = [credential(), credential()];
    for (const [owner, label, value] of [
      [controller.name, 'controller', controllerToken],
      [verifier.name, 'verifier', verifierToken],
    ]) {
      const file = join(tmp, label);
      await writeFile(file, value, { mode: 0o400 });
      sudo('install', '-o', owner, '-g', owner, '-m', '0400', file, join(dir, label, 'token'));
    }
    await writeFile(
      join(store, 'keys.json'),
      JSON.stringify([ordinary, admin].map((x) => ({ ...x, hash: hash(x.id) }))),
    );
    const q = randomUUID();
    const ci = randomUUID();
    const now = Date.now();
    const scope = {
      devId: task.id,
      queueId: q,
      generation: task.queueGeneration,
      attempt: 1,
      claimIdentity: ci,
      baseRev: task.rev,
      project: 'fixture-site',
      executorId: 'main',
      profileId: 'ordinary-fixture',
    };
    const packScope = join(tmp, 'pack-scope.json');
    await writeFile(
      packScope,
      JSON.stringify({
        scope,
        controllerSha256: hash(controllerToken),
        verifierSha256: hash(verifierToken),
        ordinaryPublisherId: ordinary.id,
        ordinaryPublisherName: ordinary.name,
        expiresAt: now + 180_000,
      }),
      { mode: 0o600 },
    );

    const reservation = createServer();
    await new Promise((ok) => reservation.listen(0, '127.0.0.1', ok));
    const port = reservation.address().port;
    await new Promise((ok) => reservation.close(ok));
    const base = `http://127.0.0.1:${port}`;
    pack = spawn(process.execPath, [join(packDir, 'pack-server/server.mjs')], {
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        HOST: '127.0.0.1',
        PORT: String(port),
        DATA_DIR: store,
        REPO_DIR: tmp,
        REPO_MANAGED: '0',
        AUTO_BUILD: 'off',
        DEV_RECONCILIATION_SCOPE_FILE: packScope,
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    async function until(fn, description, tries = 90) {
      for (let i = 0; i < tries; i++) {
        if (await fn()) return;
        await sleep(100);
      }
      assert.fail(description);
    }
    await until(
      () =>
        fetch(base + '/health')
          .then((r) => r.ok)
          .catch(() => false),
      'Pack health',
    );
    let fault = true;
    let committed = 0;
    let starts = 0;
    front = createServer(async (req, res) => {
      try {
        if (fault && req.url.includes('/reconcile-receipt?')) return res.writeHead(503).end('{}');
        let body = '';
        for await (const chunk of req) body += chunk;
        const upstream = await fetch(base + req.url, {
          method: req.method,
          headers: Object.fromEntries(
            Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length'].includes(k)),
          ),
          ...(body && { body }),
        });
        const reply = await upstream.text();
        if (req.url.endsWith('/reconcile-start-ordered') && upstream.ok) starts++;
        if (req.url.endsWith('/reconcile-attempt-ordered') && upstream.ok) {
          committed++;
          if (fault) return res.destroy();
        }
        return res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(reply);
      } catch {
        return res.writeHead(503).end('{}');
      }
    });
    await new Promise((ok) => front.listen(0, '127.0.0.1', ok));
    const { project, devId, generation, attempt, ...binding } = scope;
    const fixedScope = join(tmp, 'scope.json');
    await writeFile(
      fixedScope,
      JSON.stringify({
        ...binding,
        admission: { id, project, devId, generation, attempt, version: 1, expiresAt: now + 90_000 },
        controllerUid: controller.uid,
        verifierUid: verifier.uid,
        runnerUid: runner.uid,
        runnerGid: runner.gid,
        pack: `http://127.0.0.1:${front.address().port}`,
        expiresAt: now + 180_000,
      }),
    );
    sudo('install', '-o', 'root', '-g', 'root', '-m', '0444', fixedScope, join(dir, 'scope.json'));
    const entry = join(runtime, 'reconcile-one-card.mjs');
    const unitSource = join(tmp, 'unit');
    await writeFile(
      unitSource,
      execFileSync(process.execPath, [entry, 'describe-fixed-unit', String(runner.uid), String(runner.gid)]),
    );
    sudo('install', '-o', 'root', '-g', 'root', '-m', '0644', unitSource, unitPath);
    sudo('systemctl', 'daemon-reload');
    const run = async (role, actor) =>
      JSON.parse(
        (
          await promisify(execFile)('/usr/bin/sudo', [
            '-n',
            '-u',
            actor.name,
            '/usr/bin/env',
            '-i',
            'PATH=/usr/bin:/bin',
            process.execPath,
            entry,
            role,
            id,
          ])
        ).stdout,
      );
    const call = (path, method, who, body) =>
      fetch(base + '/dev/' + path, {
        method,
        headers: { authorization: 'Bearer ' + who.id, 'content-type': 'application/json' },
        ...(body && { body: JSON.stringify(body) }),
      });
    const publish = () =>
      call('worker', 'PUT', ordinary, { waiting: [], currentByExecutor: { main: null, freellmapi: null } });
    assert.equal((await publish()).status, 200);
    assert.equal((await run('controller', controller)).state, 'held-no-current-launch');
    assert.equal((await run('verifier', verifier)).state, 'held-unverified-fixed-unit');
    sudo('systemctl', 'start', unit);
    await until(
      async () => (await run('verifier', verifier)).state === 'witnessed-launch',
      'protected native launch not captured',
      30,
    );
    assert.equal((await run('controller', controller)).state, 'admitted');
    assert.equal(starts, 1);
    assert.equal((await run('controller', controller)).state, 'admitted');
    assert.equal((await publish()).status, 200);
    await until(
      async () => (await run('verifier', verifier)).state === 'held-no-exact-intent',
      'no definitive native fixed failure/empty cgroup',
      180,
    );
    assert.equal((await run('controller', controller)).state, 'sealed');
    assert.equal(committed, 0);
    assert.equal((await run('verifier', verifier)).state, 'proof-acknowledged');
    assert.equal((await run('controller', controller)).state, 'sealed');
    assert.equal(committed, 1);
    fault = false;
    await sleep(5200);
    assert.equal((await run('controller', controller)).state, 'committed');
    assert.equal((await run('controller', controller)).state, 'committed');
    assert.equal(starts, 1);
    assert.equal(committed, 1);
    const view = await (await call('tasks/' + task.id + '?notes=1', 'GET', admin)).json();
    assert.equal(view.task.status, 'todo');
    assert.equal(view.task.assignee, null);
    assert.equal(view.notes.filter((n) => n.text === 'doing → todo').length, 1);
  },
);
