import { DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

const deny = () => {
  throw Error('Engineering queue read held');
};

/** Read-only snapshot. Execute under the controller identity, never root. */
export function readEngineeringQueueSnapshot({ stateDir, uid, sourceMarker, migrationDigest }) {
  if (!Number.isSafeInteger(uid) || uid <= 0 || realpathSync(stateDir) !== stateDir) deny();
  const d = lstatSync(stateDir);
  if (!d.isDirectory() || d.uid !== uid || (d.mode & 0o077) !== 0) deny();
  const file = join(stateDir, 'queue.db'),
    before = lstatSync(file);
  if (!before.isFile() || before.uid !== uid || before.nlink !== 1) deny();
  for (const suffix of ['-wal', '-shm']) {
    const st = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.uid !== uid || st.nlink !== 1)) deny();
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('BEGIN');
    const get = (key) => db.prepare('select value from settings where key=?').get(key)?.value;
    if (get('ordinary-task-service') !== sourceMarker || get('engineering-migration-gate-v1') !== migrationDigest)
      deny();
    const rows = db
      .prepare(
        'select id,project,dev_id,status,data,queue_at from tasks order by coalesce(queue_at,created),case when queue_at is not null then dev_id end,rowid',
      )
      .all();
    if (rows.length >= 1000) deny();
    const tasks = rows.map((r) => {
      const t = JSON.parse(r.data);
      if (r.id !== t.id || r.project !== t.project || r.dev_id !== t.devId || r.status !== t.status) deny();
      return t;
    });
    const controlVersion = db.prepare('select version from control_state where id=1').get()?.version;
    if (!Number.isSafeInteger(controlVersion) || controlVersion < 1) deny();
    const after = lstatSync(file);
    if (before.dev !== after.dev || before.ino !== after.ino) deny();
    const poolMarker = get('supervised-pool');
    const hasMembership = db
      .prepare("select 1 from sqlite_master where type='table' and name='supervised_pool_membership'")
      .get();
    const poolHistory = hasMembership
      ? (db.prepare('select version,digest from supervised_pool_membership order by version desc limit 1').get() ??
        null)
      : null;
    const hasIntent = db.prepare("select 1 from sqlite_master where type='table' and name='supervised_intent'").get();
    const intentIds = hasIntent
      ? db
          .prepare('select id from supervised_intent')
          .all()
          .map((row) => row.id)
      : null;
    if (intentIds && intentIds.some((id) => !/^[a-f0-9]{32}$/.test(id))) deny();
    return {
      tasks,
      intentIds,
      poolMarker,
      poolHistory,
      controlVersion,
      paused: get('paused') === 'true',
      pausedExecutors: ['main', 'freellmapi'].filter((id) => get('executor-paused:' + id) === 'true'),
    };
  } finally {
    db.close();
  }
}

export * from './pool-membership.mjs';
