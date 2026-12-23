import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

// Родительские каталоги создаёт администратор. UID подкаталога назначает издателя.
const base = '/var/lib/ocw-workspace-receipts';
const check = (ok) => {
  if (!ok) throw Error('Квитанция владельца не подтверждена');
};
const uuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;

export function projectReceipt(kind, r) {
  check(r?.source === kind + '-owner' && positive(r.observedAt) && r.observedAt <= Date.now() && hex(r.sha256));
  const { source, status, observedAt, operationId, sha256 } = r;
  const common = { source, status, observedAt, operationId, sha256 };
  if (kind === 'repair') {
    check(
      typeof operationId === 'string' &&
        /^[a-f0-9]{32}$/.test(operationId) &&
        ['applied', 'failed', 'cancelled'].includes(status),
    );
    check(typeof r.tool === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(r.tool));
    return { ...common, tool: r.tool };
  }
  const { archiveId, queueId, queueGeneration, attemptNumber, project } = r;
  check(
    kind === 'archive' &&
      ['quarantined', 'restored'].includes(status) &&
      hex(operationId) &&
      uuid(archiveId) &&
      uuid(queueId) &&
      positive(queueGeneration) &&
      positive(attemptNumber) &&
      typeof project === 'string' &&
      /^[a-zA-Z0-9_-]{1,100}$/.test(project),
  );
  return { ...common, archiveId, queueId, queueGeneration, attemptNumber, project };
}

function directory(kind, write) {
  check(['archive', 'repair'].includes(kind));
  for (const name of ['/', '/var', '/var/lib', base]) {
    const st = fs.lstatSync(name);
    check(st.isDirectory() && st.uid === 0 && !(st.mode & 0o022));
  }
  const dir = base + '/' + kind;
  const st = fs.lstatSync(dir);
  check(st.isDirectory() && st.uid > 0 && (st.uid === process.getuid()) === write && (st.mode & 0o7777) === 0o2750);
  return { dir, uid: st.uid, gid: st.gid };
}
function load(kind, { dir, uid, gid }) {
  const fd = fs.openSync(
    dir + '/latest.json',
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const st = fs.fstatSync(fd);
    check(
      st.isFile() &&
        st.nlink === 1 &&
        st.uid === uid &&
        st.gid === gid &&
        (st.mode & 0o7777) === 0o640 &&
        st.size <= 2048,
    );
    const buf = Buffer.alloc(2049);
    check(fs.readSync(fd, buf) === st.size);
    return projectReceipt(kind, JSON.parse(buf.toString('utf8', 0, st.size)));
  } finally {
    fs.closeSync(fd);
  }
}

export function readWorkspaceReceipt(kind, tasks) {
  try {
    const r = load(kind, directory(kind, false));
    if (kind === 'archive')
      check(
        tasks.some(
          (t) =>
            t.id === r.queueId &&
            t.project === r.project &&
            t.queueGeneration === r.queueGeneration &&
            t.attempts.some((a) => a.number === r.attemptNumber && a.outcome === 'completed'),
        ),
      );
    return r;
  } catch {
    return { status: 'unpublished' };
  }
}

// Вызывается только владельцем после фиксации результата. Сбой публикации не отменяет действие.
export function publishWorkspaceReceipt(kind, receipt) {
  const data = projectReceipt(kind, receipt);
  const target = directory(kind, true);
  const { dir } = target;
  const lock = dir + '/publish.lock';
  fs.mkdirSync(lock, { mode: 0o700 });
  try {
    let prior;
    try {
      prior = load(kind, target);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (prior?.operationId === data.operationId) {
      check(JSON.stringify(prior) === JSON.stringify(data));
      return;
    }
    check(!prior || prior.observedAt < data.observedAt);
    const tmp = dir + '/' + randomUUID();
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data));
      fs.fchmodSync(fd, 0o640);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, dir + '/latest.json');
    const parent = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(parent);
    } finally {
      fs.closeSync(parent);
    }
  } finally {
    fs.rmdirSync(lock);
  }
}
