import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { toolProbeCommand, checkToolImage, openWorkspaceTools } from '../workspace-tools.mjs';

const script = fileURLToPath(new URL('../workspace-tools.mjs', import.meta.url));
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tools-994-')));
  fs.chmodSync(root, 0o700);
  const pair = generateKeyPairSync('ed25519');
  const bytes = (item) => Buffer.from(item.name + ' ' + item.version);
  const artifact = (name, version, dependencies = []) => {
    const data = bytes({ name, version });
    return {
      name,
      version,
      url: 'https://example.invalid/' + name + '/' + version,
      sha256: createHash('sha256').update(data).digest('hex'),
      size: data.length,
      dependencies,
    };
  };
  const one = artifact('fixture', '1.0'),
    two = artifact('fixture', '2.0');
  const dep = artifact('second', '1.0', [{ name: 'fixture', sha256: one.sha256 }]);
  const policy = { publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }), catalog: [one, two, dep] };
  const signProposal = (p) => sign(null, Buffer.from(JSON.stringify(p)), pair.privateKey).toString('base64');
  const calls = [];
  const adapters = {
    fetchBytes: async (item) => {
      calls.push(item.version);
      return bytes(item);
    },
    probe: async (file) => fs.readFileSync(file, 'utf8'),
  };
  const managers = [];
  const open = (options = {}, catalog = policy) => {
    const api = openWorkspaceTools(root, catalog, { ...adapters, ...options });
    managers.push(api);
    return api;
  };
  t.after(() => {
    for (const api of managers) api.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = open();
  const propose = (action = 'install', version = '1.0', name = 'fixture') => api.propose(action, name, version);
  const submit = (...args) => {
    const p = propose(...args);
    return api.submit(p, signProposal(p));
  };
  const run = (...args) => api.run(submit(...args));
  return { api, root, policy, open, signProposal, submit, propose, run, calls, one, two, artifact };
}

test('регистрация, одноразовая подпись, чужой каталог и повторная доставка', async (t) => {
  const { api, open, policy, propose, signProposal, root } = fixture(t);
  assert.throws(() => propose('shell'));
  assert.throws(() => propose('install', '3.0'));
  assert.throws(() => propose('install', '1.0', '../fixture'));
  assert.throws(() => open({}, { ...policy, catalog: [{ ...policy.catalog[0], url: 'http://example.invalid/test' }] }));
  const p = propose();
  const sig = signProposal(p);
  assert.throws(() => api.submit({ ...p, name: 'second' }, sig), { reason: 'signature' });
  const expired = { ...p, expires: Date.now() - 1 };
  assert.throws(() => api.submit(expired, signProposal(expired)), { reason: 'expired' });
  const extra = { ...p, argv: ['unexpected'] };
  assert.throws(() => api.submit(extra, signProposal(extra)));
  const other = open({}, { ...policy, catalog: policy.catalog.slice(0, 1) });
  assert.throws(() => other.submit(p, sig));
  assert.equal(api.submit(p, sig), p.id);
  assert.throws(() => open().submit(p, sig), { reason: 'replay' });
  assert.equal((await other.run(p.id)).state, 'failed');
  assert.throws(() => api.resolve('fixture'));
  assert.deepEqual(
    fs.readdirSync(root).filter((x) => x.startsWith('tool-')),
    [],
  );
});

test('без повторной загрузки, ремонт по хэшу и возврат предыдущей версии', async (t) => {
  const { api, run, calls, open } = fixture(t);
  const first = await run();
  const before = api.resolve('fixture');
  assert.deepEqual(
    first.events.map((e) => e.state),
    ['queued', 'running', 'applied'],
  );
  assert.equal((await run()).state, 'applied');
  assert.equal(api.resolve('fixture'), before);
  assert.deepEqual(calls, ['1.0']);
  assert.equal((await run('install', '2.0')).state, 'applied');
  const broken = api.resolve('fixture');
  fs.chmodSync(broken, 0o600);
  fs.writeFileSync(broken, 'corrupt');
  fs.chmodSync(broken, 0o500);
  assert.throws(() => api.resolve('fixture'));
  assert.equal((await run('install', '2.0')).reason, 'repair-required');
  const repair = await run('repair', '2.0');
  assert.equal(repair.state, 'applied');
  assert.throws(() => api.repairReceipt(first.id));
  assert.deepEqual(open().repairReceipt(repair.id), {
    source: 'repair-owner',
    status: 'applied',
    observedAt: repair.events.at(-1).at_ms,
    operationId: repair.id,
    tool: 'fixture',
    sha256: repair.sha256,
  });
  assert.notEqual(api.resolve('fixture'), broken);
  assert.equal((await run('rollback', '1.0')).state, 'applied');
  assert.equal(open().resolve('fixture'), before);
  assert.deepEqual(calls, ['1.0', '2.0', '2.0']);
  await assert.rejects(api.run(first.id), { reason: 'not-queued' });
});

test('при ошибке загрузки, диска, хэша или проверки остаётся прежняя версия', async (t) => {
  for (const reason of ['network', 'disk', 'hash', 'size', 'probe', 'late']) {
    await t.test(reason, async (t) => {
      const { api, run, open, submit } = fixture(t);
      await run();
      const before = api.resolve('fixture');
      const opts = {};
      if (reason === 'network')
        opts.fetchBytes = async () => {
          throw new Error('закрытый текст');
        };
      if (reason === 'disk') t.mock.method(fs, 'statfsSync', () => ({ bavail: 0n, bsize: 1n }));
      if (reason === 'hash') opts.fetchBytes = async (item) => Buffer.alloc(item.size);
      if (reason === 'size') opts.fetchBytes = async () => Buffer.alloc(1);
      if (reason === 'probe') opts.probe = async () => 'wrong';
      if (reason === 'late')
        opts.probe = async (file) => {
          fs.chmodSync(file, 0o600);
          fs.writeFileSync(file, 'changed');
          return 'fixture 2.0';
        };
      const report = await open(opts).run(submit('install', '2.0'));
      assert.equal(report.state, 'failed');
      assert.doesNotMatch(JSON.stringify(report), /закрытый текст|example.invalid/);
      assert.equal(api.resolve('fixture'), before);
    });
  }
});

test('отмена на лету, взаимоисключение процессов и отказ устаревшей заявки', async (t) => {
  const { api, open, submit } = fixture(t);
  const started = Promise.withResolvers(),
    reply = Promise.withResolvers();
  const second = open({
    fetchBytes: async () => {
      started.resolve();
      return reply.promise;
    },
  });
  const id = submit(),
    next = submit(),
    stale = submit();
  const running = second.run(id);
  await started.promise;
  assert.throws(() => api.reconcile(id), { reason: 'busy' });
  api.cancel(id);
  await assert.rejects(api.run(next), { reason: 'busy' });
  reply.resolve(Buffer.from('fixture 1.0'));
  assert.equal((await running).state, 'cancelled');
  assert.throws(() => api.resolve('fixture'));
  assert.equal((await api.run(next)).state, 'applied');
  assert.equal((await api.run(stale)).reason, 'stale');
  const queued = submit();
  assert.equal(api.cancel(queued).state, 'cancelled');
  await assert.rejects(api.run(queued), { reason: 'not-queued' });
});

test('ограничение очереди и защита зависимой утилиты', async (t) => {
  const { api, run, submit } = fixture(t);
  assert.equal((await run('install', '1.0', 'second')).reason, 'dependency');
  await run();
  assert.equal((await run('install', '1.0', 'second')).state, 'applied');
  assert.equal((await run('install', '2.0')).reason, 'in-use');
  assert.ok(api.resolve('second'));
  for (let i = 0; i < 8; i++) submit();
  assert.throws(() => submit(), { reason: 'queue-full' });
});

test('локальный вход владельца проверяет подписанную заявку и хранит отмену между процессами', (t) => {
  const { root, policy, signProposal } = fixture(t);
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(policy), { mode: 0o600 });
  const cli = (args, input = '') =>
    JSON.parse(execFileSync(process.execPath, [script, root, ...args], { encoding: 'utf8', input, stdio: 'pipe' }));
  const proposal = cli(['propose', 'install', 'fixture', '1.0']);
  const id = cli(['submit'], JSON.stringify({ proposal, signature: signProposal(proposal) }));
  assert.equal(cli(['report', id]).state, 'queued');
  assert.throws(
    () => cli(['cancel', id]),
    (error) => JSON.parse(error.stdout).state === 'cancelled',
  );
  assert.throws(
    () => cli(['report', id]),
    (error) => JSON.parse(error.stdout).state === 'cancelled',
  );
});

test('сбой отдельного исполнителя после записи файла не включает его и не повторяет операцию', async (t) => {
  const { root, policy, api, submit, run } = fixture(t);
  await run();
  const before = api.resolve('fixture');
  const id = submit('install', '2.0');
  const child = `
 import {openWorkspaceTools} from ${JSON.stringify(new URL('../workspace-tools.mjs', import.meta.url).href)};
 const manager=openWorkspaceTools(process.argv[1],JSON.parse(process.argv[2]),{
   fetchBytes:async()=>Buffer.from('fixture 2.0'),probe:async()=>process.exit(51)
 });
 await manager.run(process.argv[3]);
 `;
  assert.throws(
    () =>
      execFileSync(process.execPath, ['--input-type=module', '-e', child, root, JSON.stringify(policy), id], {
        stdio: 'pipe',
      }),
    (e) => e.status === 51,
  );
  assert.equal(api.report(id).state, 'running');
  assert.equal(api.reconcile(id).reason, 'interrupted');
  assert.equal(api.resolve('fixture'), before);
  await assert.rejects(api.run(id), { reason: 'not-queued' });
});

test('отзыв версии запрещает её использование, новая одобренная версия заменяет отозванную', async (t) => {
  const { policy, open, signProposal, run, two } = fixture(t);
  await run();
  const updated = open({}, { ...policy, catalog: [two] });
  assert.throws(() => updated.resolve('fixture'), { reason: 'revoked' });
  const p = updated.propose('install', 'fixture', '2.0');
  const result = await updated.run(updated.submit(p, signProposal(p)));
  assert.equal(result.state, 'applied');
  assert.equal(fs.readFileSync(updated.resolve('fixture'), 'utf8'), 'fixture 2.0');
  assert.throws(() => updated.propose('rollback', 'fixture', '1.0'));
});

test('целостность транзитивных зависимостей проверяется при выдаче пути', async (t) => {
  const { policy, artifact, open, signProposal } = fixture(t);
  const third = artifact('third', '1.0', [{ name: 'second', sha256: policy.catalog[2].sha256 }]);
  const manager = open({}, { ...policy, catalog: [...policy.catalog, third] });
  for (const name of ['fixture', 'second', 'third']) {
    const p = manager.propose('install', name, '1.0');
    assert.equal((await manager.run(manager.submit(p, signProposal(p)))).state, 'applied');
  }
  const file = manager.resolve('fixture');
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, 'not approved');
  fs.chmodSync(file, 0o500);
  assert.throws(() => manager.resolve('third'), { reason: 'hash' });
});

test('отмена во время пробы исключает переключение активной версии', async (t) => {
  const { api, run, open, submit } = fixture(t);
  await run();
  const before = api.resolve('fixture');
  const ready = Promise.withResolvers();
  const isolated = open({
    probe: async (_file, signal) => {
      ready.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return 'fixture 2.0';
    },
  });
  const id = submit('install', '2.0');
  const timer = setTimeout(() => assert.fail('нет отмены'), 3000);
  t.after(() => clearTimeout(timer));
  const promise = isolated.run(id);
  await ready.promise;
  api.cancel(id);
  assert.equal((await promise).state, 'cancelled');
  assert.equal(api.resolve('fixture'), before);
});

test('вход проверки отвергает скрипты, интерпретатор, неверную архитектуру и неполные заголовки', () => {
  const bytes = Buffer.alloc(120);
  Buffer.from('7f454c460201', 'hex').copy(bytes);
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(1, 56);
  bytes.writeUInt32LE(1, 64);
  checkToolImage(bytes, 'x64');
  assert.throws(() => checkToolImage(Buffer.from('#!/bin/sh'), 'x64'));
  assert.throws(() => checkToolImage(bytes, 'arm64'));
  assert.throws(() => checkToolImage(bytes.subarray(0, 100), 'x64'));
  for (const type of [2, 3]) {
    bytes.writeUInt32LE(type, 64);
    assert.throws(() => checkToolImage(bytes, 'x64'));
  }
});

test('загрузка допускает только закреплённый адрес, ровно заданный размер и полный поток', async (t) => {
  const { open, submit, one, api } = fixture(t);
  let mode = 'redirect';
  const manager = open({ fetchBytes: undefined });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.redirect, options.credentials]);
    return {
      status: 200,
      url,
      redirected: mode === 'redirect',
      body: (async function* () {
        yield Buffer.from('fixture ');
        if (mode === 'drop') throw new Error('закрытый текст');
        yield Buffer.from(mode === 'large' ? '1.00' : '1.0');
      })(),
    };
  });
  for (mode of ['redirect', 'drop', 'large', 'valid']) {
    const result = await manager.run(submit());
    assert.equal(result.state, mode === 'valid' ? 'applied' : 'failed');
    assert.ok(!JSON.stringify(result).includes('закрытый текст'));
  }
  assert.equal(fs.readFileSync(api.resolve('fixture'), 'utf8'), 'fixture 1.0');
  assert.deepEqual(calls, Array(4).fill([one.url, 'error', 'omit']));
});

test('проба имеет фиксированную команду и закрытую среду, при отсутствии изоляции запуска напрямую нет', async (t) => {
  const [command, args, options] = toolProbeCommand('/private/tool', AbortSignal.timeout(100));
  assert.equal(command, '/usr/bin/prlimit');
  assert.deepEqual(args.slice(-3), ['--', '/tool', '--version']);
  assert.deepEqual(args.slice(args.indexOf('--ro-bind'), args.indexOf('--ro-bind') + 3), [
    '--ro-bind',
    '/private/tool',
    '/tool',
  ]);
  for (const arg of [
    '/usr/bin/bwrap',
    '--unshare-all',
    '--disable-userns',
    '--assert-userns-disabled',
    '--clearenv',
    '--new-session',
    '--die-with-parent',
  ])
    assert.ok(args.includes(arg));
  assert.equal(options.timeout, 3000);
  assert.deepEqual(Object.keys(options.env), ['LANG', 'PATH']);
  const { open, submit, calls } = fixture(t);
  const original = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...rest) => (file === '/usr/bin/bwrap' ? undefined : original(file, ...rest)));
  const result = await open({ probe: undefined }).run(submit());
  assert.equal(result.reason, 'sandbox');
  assert.deepEqual(calls, []);
});

test('замена политики во время загрузки запрещает активацию', async (t) => {
  const { api, submit, open } = fixture(t);
  let current = true;
  const manager = open({
    policyCurrent: () => current,
    probe: async () => {
      current = false;
      return 'fixture 1.0';
    },
  });
  assert.equal((await manager.run(submit())).reason, 'catalog-changed');
  assert.throws(() => api.resolve('fixture'), { reason: 'missing' });
});

test('проверка подписи выполняется повторно при чтении очереди', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { api, submit, root, calls } = fixture(t);
  const id = submit();
  const db = new DatabaseSync(path.join(root, 'tools.sqlite'));
  db.prepare('UPDATE jobs SET signature=? WHERE id=?').run('A'.repeat(88), id);
  db.close();
  assert.equal((await api.run(id)).reason, 'signature');
  assert.deepEqual(calls, []);
});
