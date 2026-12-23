import { publishWorkspaceReceipt } from './workspace-receipts.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execute = promisify(execFile);
const digest = (value) => createHash('sha256').update(value).digest('hex');
const namePattern = /^[a-z][a-z0-9-]{0,47}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const ticketPattern = /^[a-f0-9]{32}$/;
const maxBytes = 32 * 1024 * 1024;
const lifetime = 15 * 60 * 1000;
const fail = (code) => {
  throw Object.assign(new Error('Операция с инструментом отклонена'), { reason: code });
};
const check = (condition, code = 'invalid') => {
  if (!condition) fail(code);
};
const fields = (value, keys) =>
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
  );
const regular = (file) => {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o077), 'unsafe-file');
  return stat;
};
const sync = (dir) => {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
};

function normalize(raw) {
  fields(raw, ['name', 'version', 'url', 'sha256', 'size', 'dependencies']);
  const { name, version, url, sha256, size, dependencies } = raw;
  check(
    typeof name === 'string' &&
      namePattern.test(name) &&
      typeof version === 'string' &&
      /^[0-9]+(?:\.[0-9]+){1,3}(?:-[a-zA-Z0-9.-]+)?$/.test(version) &&
      version.length <= 64,
  );
  check(typeof url === 'string' && url.length <= 1024);
  const source = new URL(url);
  check(
    source.protocol === 'https:' &&
      source.href === url &&
      !source.username &&
      !source.password &&
      !source.search &&
      !source.hash,
  );
  check(
    typeof sha256 === 'string' &&
      hashPattern.test(sha256) &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      size <= maxBytes,
  );
  check(Array.isArray(dependencies) && dependencies.length <= 16);
  const deps = dependencies.map((dep) => {
    fields(dep, ['name', 'sha256']);
    check(
      typeof dep.name === 'string' &&
        dep.name !== name &&
        namePattern.test(dep.name) &&
        typeof dep.sha256 === 'string' &&
        hashPattern.test(dep.sha256),
    );
    return { name: dep.name, sha256: dep.sha256 };
  });
  check(new Set(deps.map((d) => d.name)).size === deps.length);
  return { name, version, url, sha256, size, dependencies: deps };
}

async function download(item, signal) {
  const response = await fetch(item.url, {
    signal,
    redirect: 'error',
    credentials: 'omit',
    headers: { 'accept-encoding': 'identity' },
  });
  check(response.status === 200 && response.url === item.url && !response.redirected && response.body, 'network');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    check(total <= item.size, 'size');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

// Для запуска нужен отдельный ограниченный unit владельца. Проверяем жёсткие лимиты всей cgroup.
function checkBoundary() {
  check(process.platform === 'linux', 'sandbox');
  for (const tool of ['/usr/bin/prlimit', '/usr/bin/bwrap']) {
    const stat = fs.lstatSync(tool, { throwIfNoEntry: false });
    check(stat?.isFile() && stat.uid === 0 && !(stat.mode & 0o6022), 'sandbox');
  }
  const group = /^0::(\/[^\n]+)$/m.exec(fs.readFileSync('/proc/self/cgroup', 'utf8'))?.[1];
  check(group && !group.includes('..'), 'sandbox');
  const limit = (name) => fs.readFileSync(path.join('/sys/fs/cgroup', group, name), 'utf8').trim();
  const pids = Number(limit('pids.max')),
    memory = Number(limit('memory.max'));
  const [cpu, period] = limit('cpu.max').split(' ').map(Number);
  check(
    pids > 0 &&
      pids <= 32 &&
      memory > 0 &&
      memory <= 512 * 1024 * 1024 &&
      cpu > 0 &&
      cpu <= period &&
      /^NoNewPrivs:\s+1$/m.test(fs.readFileSync('/proc/self/status', 'utf8')),
    'sandbox',
  );
}

// Отказ до запуска для скриптов, динамического загрузчика и чужой архитектуры.
export function checkToolImage(bytes, arch = process.arch) {
  const machine = { x64: 62, arm64: 183 }[arch];
  check(
    machine &&
      bytes.length >= 64 &&
      bytes.subarray(0, 6).toString('hex') === '7f454c460201' &&
      [2, 3].includes(bytes.readUInt16LE(16)) &&
      bytes.readUInt16LE(18) === machine &&
      bytes.readUInt16LE(54) === 56,
    'format',
  );
  const count = bytes.readUInt16LE(56),
    offset = Number(bytes.readBigUInt64LE(32));
  check(count > 0 && count <= 128 && offset >= 64 && offset + count * 56 <= bytes.length, 'format');
  let load = false;
  for (let i = 0; i < count; i++) {
    const type = bytes.readUInt32LE(offset + i * 56);
    check(type !== 3 && type !== 2, 'format');
    if (type === 1) load = true;
  }
  check(load, 'format');
}

async function isolatedProbe(binary, signal) {
  checkBoundary();
  checkToolImage(fs.readFileSync(binary));
  const { stdout } = await execute(...toolProbeCommand(binary, signal));
  return stdout.trim();
}

export function toolProbeCommand(binary, signal) {
  return [
    '/usr/bin/prlimit',
    [
      '--as=268435456',
      '--cpu=2',
      '--nofile=32',
      '--nproc=32',
      '--fsize=0',
      '--core=0',
      '--',
      '/usr/bin/bwrap',
      '--unshare-all',
      '--unshare-user',
      '--disable-userns',
      '--assert-userns-disabled',
      '--cap-drop',
      'ALL',
      '--die-with-parent',
      '--new-session',
      '--clearenv',
      '--ro-bind',
      binary,
      '/tool',
      '--remount-ro',
      '/',
      '--',
      '/tool',
      '--version',
    ],
    {
      cwd: '/',
      env: { LANG: 'C', PATH: '/usr/bin:/bin' },
      maxBuffer: 4096,
      timeout: 3000,
      killSignal: 'SIGKILL',
      signal,
    },
  ];
}

// Политику загружает отдельный непривилегированный владелец, не исполнитель модели.
// Вход заявки содержит только точное предложение и подпись, без команд и путей.
export function openWorkspaceTools(
  root,
  policy,
  { fetchBytes = download, probe = isolatedProbe, policyCurrent = () => true } = {},
) {
  check(process.getuid() > 0 && path.isAbsolute(root) && fs.realpathSync(root) === root, 'owner');
  const dir = fs.lstatSync(root);
  check(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077), 'owner');
  fields(policy, ['publicKey', 'catalog']);
  check(typeof policy.publicKey === 'string' && policy.publicKey.trim().startsWith('-----BEGIN PUBLIC KEY-----'));
  const key = createPublicKey(policy.publicKey);
  check(key.asymmetricKeyType === 'ed25519' && Array.isArray(policy.catalog) && policy.catalog.length <= 128);
  const catalog = policy.catalog.map(normalize);
  const entries = new Map(catalog.map((item) => [item.name + '@' + item.version, item]));
  check(entries.size === catalog.length);
  const policyDigest = digest(
    JSON.stringify([
      'ocw-tools-v1',
      os.hostname(),
      process.platform,
      process.arch,
      process.getuid(),
      root,
      dir.dev,
      dir.ino,
      policy.publicKey,
      catalog,
    ]),
  );
  const file = path.join(root, 'tools.sqlite');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) regular(file + suffix);
  }
  if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS identity(id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT NOT NULL);
 INSERT OR IGNORE INTO identity VALUES(1,lower(hex(randomblob(16))));
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, proposal TEXT NOT NULL,signature TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,changed INTEGER NOT NULL,reason TEXT,pid INTEGER,cancelled INTEGER NOT NULL DEFAULT 0);
 CREATE UNIQUE INDEX IF NOT EXISTS one_tool_job ON jobs(state) WHERE state='running';
 CREATE TABLE IF NOT EXISTS active(name TEXT PRIMARY KEY,current_id TEXT NOT NULL,previous_id TEXT,revision TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS journal(seq INTEGER PRIMARY KEY,id TEXT,state TEXT,at_ms INTEGER,reason TEXT);`);
  const instance = db.prepare('SELECT instance FROM identity WHERE id=1').get().instance;
  const scope = digest(instance + '|' + policyDigest);
  const manifest = (item) => digest(JSON.stringify(item));
  function authenticate(bytes, signature) {
    check(
      typeof signature === 'string' &&
        signature.length === 88 &&
        verify(null, Buffer.from(bytes), key, Buffer.from(signature, 'base64')),
      'signature',
    );
  }
  function transaction(fn, readOnly = false) {
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  const job = (id) => db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  const pointer = (name) => db.prepare('SELECT * FROM active WHERE name=?').get(name);
  const artifact = (id) => {
    check(ticketPattern.test(id));
    return path.join(root, 'tool-' + id);
  };
  const entry = (name, version) => {
    const item = entries.get(name + '@' + version);
    check(item, 'unknown-tool');
    return item;
  };
  function approved(id) {
    const row = job(id);
    check(row?.state === 'applied', 'unknown-installation');
    authenticate(row.proposal, row.signature);
    const p = JSON.parse(row.proposal);
    check(p.id === id && p.instance === instance, 'unknown-installation');
    const item = entries.get(p.name + '@' + p.version);
    return item && p.sha256 === item.sha256 && p.manifest === manifest(item) ? item : null;
  }
  function installed(id) {
    const item = approved(id);
    check(item, 'revoked');
    return item;
  }
  function verifyFile(id, item) {
    const target = artifact(id);
    const stat = regular(target);
    check(
      (stat.mode & 0o777) === 0o500 && stat.size === item.size && digest(fs.readFileSync(target)) === item.sha256,
      'hash',
    );
    return target;
  }
  function dependencies(item, visiting = new Set(), done = new Set()) {
    if (done.has(item.name)) return;
    check(!visiting.has(item.name), 'dependency-cycle');
    visiting.add(item.name);
    for (const dep of item.dependencies) {
      const id = pointer(dep.name)?.current_id;
      check(id, 'dependency');
      const pinned = installed(id);
      check(pinned.name === dep.name && pinned.sha256 === dep.sha256, 'dependency');
      verifyFile(id, pinned);
      dependencies(pinned, visiting, done);
    }
    visiting.delete(item.name);
    done.add(item.name);
  }
  function resolve(name) {
    return transaction(() => {
      check(policyCurrent() === true, 'catalog-changed');
      const id = pointer(name)?.current_id;
      check(id, 'missing');
      const item = installed(id);
      check(item.name === name);
      dependencies(item);
      return verifyFile(id, item);
    }, true);
  }
  function validate(p) {
    check(policyCurrent() === true, 'catalog-changed');
    fields(p, ['scope', 'instance', 'manifest', 'id', 'action', 'name', 'version', 'sha256', 'before', 'expires']);
    check(
      p.scope === scope &&
        p.instance === instance &&
        typeof p.id === 'string' &&
        ticketPattern.test(p.id) &&
        ['install', 'repair', 'rollback'].includes(p.action) &&
        typeof p.name === 'string' &&
        typeof p.version === 'string',
    );
    check(Number.isSafeInteger(p.expires) && p.expires > Date.now() && p.expires <= Date.now() + lifetime, 'expired');
    const item = entry(p.name, p.version);
    check(p.sha256 === item.sha256 && p.manifest === manifest(item), 'catalog-changed');
    const prior = pointer(item.name);
    check(p.before === (prior?.revision ?? null), 'stale');
    if (p.action === 'repair') check(prior && installed(prior.current_id).version === item.version, 'not-repair');
    if (p.action === 'rollback')
      check(prior?.previous_id && installed(prior.previous_id).version === item.version, 'no-rollback');
    return item;
  }
  function propose(action, name, version) {
    const item = entry(name, version);
    const p = {
      scope,
      instance,
      manifest: manifest(item),
      id: randomBytes(16).toString('hex'),
      action,
      name,
      version,
      sha256: item.sha256,
      before: pointer(name)?.revision ?? null,
      expires: Date.now() + lifetime,
    };
    validate(p);
    return p;
  }
  function log(id, state, reason = null) {
    const now = Date.now();
    check(
      db.prepare('UPDATE jobs SET state=?,reason=?,changed=? WHERE id=?').run(state, reason, now, id).changes === 1,
    );
    db.prepare('INSERT INTO journal(id,state,at_ms,reason) VALUES(?,?,?,?)').run(id, state, now, reason);
  }
  function submit(proposal, signature) {
    const bytes = JSON.stringify(proposal);
    authenticate(bytes, signature);
    return transaction(() => {
      const p = JSON.parse(bytes);
      validate(p);
      check(!job(p.id), 'replay');
      check(
        db.prepare("SELECT count(*) n FROM jobs WHERE state IN ('queued','running')").get().n <
          (p.action === 'rollback' ? 9 : 8),
        'queue-full',
      );
      check(
        db.prepare('SELECT count(*) n FROM jobs WHERE created>=?').get(Date.now() - 86400000).n <
          (p.action === 'rollback' ? 128 : 120),
        'daily-limit',
      );
      const now = Date.now();
      db.prepare("INSERT INTO jobs(id,proposal,signature,state,created,changed) VALUES(?,?,?,'queued',?,?)").run(
        p.id,
        bytes,
        signature,
        now,
        now,
      );
      log(p.id, 'queued');
      return p.id;
    });
  }
  function report(id) {
    const row = job(id);
    check(row, 'unknown-job');
    const { action, name, version, sha256 } = JSON.parse(row.proposal);
    return {
      id,
      action,
      name,
      version,
      sha256,
      state: row.state,
      reason: row.reason,
      events: db.prepare('SELECT state,at_ms,reason FROM journal WHERE id=? ORDER BY seq').all(id),
    };
  }
  function repairReceipt(id) {
    return transaction(() => {
      const row = job(id);
      check(row && ['applied', 'failed', 'cancelled'].includes(row.state), 'terminal');
      authenticate(row.proposal, row.signature);
      const p = JSON.parse(row.proposal);
      check(p.action === 'repair' && p.id === id && p.instance === instance && p.scope === scope, 'not-repair');
      const last = db.prepare('SELECT state,at_ms FROM journal WHERE id=? ORDER BY seq DESC LIMIT 1').get(id);
      check(last?.state === row.state && last.at_ms === row.changed, 'journal');
      return {
        source: 'repair-owner',
        status: row.state,
        observedAt: last.at_ms,
        operationId: id,
        tool: p.name,
        sha256: p.sha256,
      };
    }, true);
  }
  function publishRepair(id) {
    const receipt = repairReceipt(id);
    publishWorkspaceReceipt('repair', receipt);
    return receipt;
  }
  function cancel(id) {
    transaction(() => {
      const row = job(id);
      check(row && ['queued', 'running'].includes(row.state), 'terminal');
      if (row.state === 'queued') log(id, 'cancelled');
      else if (!row.cancelled) {
        db.prepare('UPDATE jobs SET cancelled=1 WHERE id=?').run(id);
        db.prepare("INSERT INTO journal(id,state,at_ms) VALUES(?,'cancel-requested',?)").run(id, Date.now());
      }
    });
    return report(id);
  }
  function reconcile(id) {
    transaction(() => {
      const row = job(id);
      check(row?.state === 'running' && row.pid > 0, 'not-running');
      try {
        process.kill(row.pid, 0);
        fail('busy');
      } catch (error) {
        if (error.code !== 'ESRCH') fail('busy');
      }
      log(id, 'failed', 'interrupted');
    });
    return report(id);
  }
  function compatible(item) {
    for (const row of db.prepare('SELECT * FROM active').all()) {
      if (row.name === item.name) continue;
      const used = approved(row.current_id)?.dependencies.find((dep) => dep.name === item.name);
      check(!used || used.sha256 === item.sha256, 'in-use');
    }
  }
  async function run(id) {
    const p = transaction(() => {
      const row = job(id);
      check(row?.state === 'queued', 'not-queued');
      check(!db.prepare("SELECT 1 FROM jobs WHERE state='running'").get(), 'busy');
      db.prepare('UPDATE jobs SET pid=? WHERE id=?').run(process.pid, id);
      log(id, 'running');
      return JSON.parse(row.proposal);
    });
    const stop = new AbortController();
    const timeout = AbortSignal.timeout(30000);
    const signal = AbortSignal.any([stop.signal, timeout]);
    const monitor = setInterval(() => {
      try {
        if (job(id)?.cancelled) stop.abort();
      } catch {
        stop.abort();
      }
    }, 100);
    monitor.unref();
    const authenticated = () => {
      const row = job(id);
      check(p.id === id && JSON.stringify(p) === row.proposal, 'changed');
      authenticate(row.proposal, row.signature);
    };
    const active = () => {
      const row = job(id);
      check(row?.state === 'running' && !row.cancelled, 'cancelled');
      check(!signal.aborted, 'timeout');
    };
    try {
      authenticated();
      if (probe === isolatedProbe) checkBoundary();
      const item = validate(p);
      dependencies(item);
      compatible(item);
      const prior = pointer(item.name);
      const rollback = p.action === 'rollback';
      let target = rollback ? prior.previous_id : id;
      const existing = prior && approved(prior.current_id);
      if (!rollback && existing && existing.version === item.version) {
        try {
          verifyFile(prior.current_id, item);
          target = prior.current_id;
        } catch {
          check(p.action === 'repair', 'repair-required');
        }
      }
      if (target === id) {
        const used = fs
          .readdirSync(root)
          .filter((file) => /^tool-[a-f0-9]{32}$/.test(file))
          .reduce((sum, file) => sum + fs.lstatSync(path.join(root, file)).size, 0);
        check(used + item.size <= 512 * 1024 * 1024, 'storage-limit');
        const disk = fs.statfsSync(root, { bigint: true });
        check(disk.bavail * disk.bsize >= BigInt(item.size + 64 * 1024 * 1024), 'disk');
        const bytes = await fetchBytes(structuredClone(item), signal).catch((error) => {
          if (error?.reason === 'size') fail('size');
          fail('network');
        });
        active();
        check(Buffer.isBuffer(bytes) && bytes.length === item.size, 'size');
        check(digest(bytes) === item.sha256, 'hash');
        if (probe === isolatedProbe) checkToolImage(bytes);
        const fd = fs.openSync(artifact(id), 'wx', 0o600);
        try {
          fs.writeFileSync(fd, bytes);
          fs.fchmodSync(fd, 0o500);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        sync(root);
      }
      active();
      const binary = verifyFile(target, item);
      const output = await probe(binary, signal);
      check(output === item.name + ' ' + item.version, 'probe');
      transaction(() => {
        active();
        authenticated();
        validate(p);
        dependencies(item);
        compatible(item);
        verifyFile(target, item);
        if (target !== prior?.current_id) {
          let previous = p.action === 'repair' ? prior.previous_id : null;
          if (existing && p.action !== 'repair') {
            try {
              verifyFile(prior.current_id, existing);
              previous = prior.current_id;
            } catch {
              check(rollback, 'repair-required');
            }
          }
          db.prepare('INSERT OR REPLACE INTO active VALUES(?,?,?,?)').run(item.name, target, previous, id);
        }
        log(id, 'applied');
      });
    } catch (e) {
      const reason = signal.aborted ? 'timeout' : (e.reason ?? (e.code === 'ENOSPC' ? 'disk' : 'unverified'));
      transaction(() => {
        const row = job(id);
        if (row?.state === 'running') log(id, row.cancelled ? 'cancelled' : 'failed', row.cancelled ? null : reason);
      });
    } finally {
      clearInterval(monitor);
    }
    return report(id);
  }
  return {
    propose,
    submit,
    run,
    cancel,
    reconcile,
    report,
    resolve,
    repairReceipt,
    publishRepair,
    close: () => db.close(),
  };
}

// Локальный вход владельца. Закрытый ключ отсутствует в состоянии контроллера.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let manager;
  try {
    const [root, command, ...args] = process.argv.slice(2);
    check(process.getuid() > 0 && path.isAbsolute(root) && fs.realpathSync(root) === root);
    const config = path.join(root, 'policy.json');
    check(regular(config).size <= 256 * 1024);
    const policy = fs.readFileSync(config, 'utf8');
    manager = openWorkspaceTools(root, JSON.parse(policy), {
      policyCurrent: () => regular(config).size <= 256 * 1024 && fs.readFileSync(config, 'utf8') === policy,
    });
    let result;
    if (command === 'propose' && args.length === 3) result = manager.propose(...args);
    else if (command === 'submit' && !args.length) {
      let data = '';
      for await (const part of process.stdin) {
        data += part;
        check(data.length <= 4096);
      }
      const envelope = JSON.parse(data);
      fields(envelope, ['proposal', 'signature']);
      result = manager.submit(envelope.proposal, envelope.signature);
    } else {
      check(
        ['run', 'cancel', 'reconcile', 'report', 'resolve', 'publishRepair'].includes(command) && args.length === 1,
      );
      result = await manager[command](args[0]);
    }
    console.log(JSON.stringify(result));
    if (['failed', 'cancelled'].includes(result?.state)) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ error: error.reason ?? 'unavailable' }));
    process.exitCode = 1;
  } finally {
    manager?.close();
  }
}
