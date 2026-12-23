import { isDeepStrictEqual as same } from 'node:util';
import { dynamicPoolValue, parsePoolMarker, poolSha256 } from '../common/index.mjs';
const deny = () => {
  throw Error('Protected pool membership CAS held');
};
export function commitPoolMembership(db, { previous, pool, transition, localRunning }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (
      db.prepare("select value from settings where key='supervised-pool'").get()?.value !== previous ||
      localRunning().some((id) => !pool.ids.includes(id))
    )
      deny();
    if (previous === undefined) {
      if (db.prepare("insert into settings values('supervised-pool',?)").run(pool.value).changes !== 1) deny();
    } else if (
      db.prepare("update settings set value=? where key='supervised-pool' and value=?").run(pool.value, previous)
        .changes !== 1
    )
      deny();
    if (!pool.legacy) {
      const r = pool.envelope.record;
      if (
        !transition ||
        transition.value !== pool.value ||
        dynamicPoolValue(pool.envelope) !== pool.value ||
        r.version !== parsePoolMarker(previous).version + 1 ||
        r.previousSha256 !== poolSha256(previous ?? '') ||
        !same(
          pool.ids,
          r.slots.map((s) => s.id),
        )
      )
        deny();
      db.prepare('insert into supervised_pool_membership values(?,?,?,?,?)').run(
        r.version,
        poolSha256(pool.value),
        r.previousSha256,
        previous ?? null,
        pool.value,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openPoolMembershipLedger(store) {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS supervised_pool_membership(
    version INTEGER PRIMARY KEY,digest TEXT NOT NULL UNIQUE,previous_digest TEXT NOT NULL,
    previous_value TEXT,manifest TEXT NOT NULL)`);
  return {
    marker: () => db.prepare("select value from settings where key='supervised-pool'").get()?.value,
    history: () =>
      db
        .prepare(
          'select version,digest,previous_digest,previous_value,manifest from supervised_pool_membership order by version',
        )
        .all(),
    commit: (input) => commitPoolMembership(db, input),
  };
}
