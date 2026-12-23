import { SYBIL_FREE_UNTIL } from './engineering-scope.mjs';
const minute = 60000;
const maxCalls = 8;
const deny = () => {
  throw Error('Sybil account ledger held');
};
const hex = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

// One shared, root-pinned, single-account DB, NOT a per-attempt table. Owner
// precreates a protected zero-byte file and explicitly allows first initialization.
// A recreated file must not be accepted by subsequent scopes.
export function sybilAccountLedger(db, { identity, initialize = false, now = Date.now } = {}) {
  if (!hex(identity)) deny();
  db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL');
  if (initialize && !db.prepare("select name from sqlite_master where type='table'").get()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare("select name from sqlite_master where type='table'").get()) deny();
      db.exec(
        'CREATE TABLE sybil_account(id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT NOT NULL,last_ms INTEGER NOT NULL,blocked_until INTEGER NOT NULL); CREATE TABLE sybil_calls(ts INTEGER NOT NULL); CREATE TABLE sybil_holds(scope TEXT PRIMARY KEY)',
      );
      const time = now();
      db.prepare('insert into sybil_account values(1,?,?,?)').run(identity, time, time + minute);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const state = () => db.prepare('select * from sybil_account where id=1').get();
  const hold = (reason, ms) =>
    Object.assign(Error('Sybil physical request held'), {
      boundedRejection: true,
      statusCode: 429,
      retryAfter: Math.max(1, Math.ceil(ms / 1000)),
      reason,
    });
  const validate = (time) => {
    const row = state();
    if (
      row?.identity !== identity ||
      !Number.isSafeInteger(time) ||
      time < row.last_ms ||
      !Number.isSafeInteger(row.blocked_until)
    )
      deny();
    return row;
  };
  validate(now());
  const txn = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  function available(scope, until, reserve) {
    if (!hex(scope) || !Number.isSafeInteger(until) || until > SYBIL_FREE_UNTIL) deny();
    const time = now(),
      row = validate(time);
    if (time >= until) return hold('expired', minute);
    if (db.prepare('select scope from sybil_holds where scope=?').get(scope))
      return hold('task-throttled', Math.max(minute, until - time));
    if (time < row.blocked_until) return hold('account-held', row.blocked_until - time);
    db.prepare('delete from sybil_calls where ts<=?').run(time - minute);
    const calls = db.prepare('select count(*) n,min(ts) oldest from sybil_calls').get();
    if (calls.n >= maxCalls) return hold('rolling-cap', calls.oldest + minute - time);
    if (reserve) db.prepare('insert into sybil_calls values(?)').run(time);
    db.prepare('update sybil_account set last_ms=? where id=1').run(time);
    return null;
  }
  return {
    ready(scope, until) {
      try {
        return txn(() => available(scope, until, false)) === null;
      } catch {
        return false;
      }
    },
    reserve(scope, until) {
      const error = txn(() => available(scope, until, true));
      if (error) throw error;
    },
    throttle(scope, retryAfter) {
      if (!hex(scope)) deny();
      txn(() => {
        const time = now(),
          row = validate(time);
        let deadline = time + minute;
        if (typeof retryAfter === 'string' && /^\d{1,12}$/.test(retryAfter))
          deadline = Math.max(deadline, time + Number(retryAfter) * 1000);
        else if (typeof retryAfter === 'string' && Number.isFinite(Date.parse(retryAfter)))
          deadline = Math.max(deadline, Date.parse(retryAfter));
        deadline = Math.min(SYBIL_FREE_UNTIL, deadline);
        db.prepare('insert or ignore into sybil_holds values(?)').run(scope);
        db.prepare('update sybil_account set last_ms=?,blocked_until=? where id=1').run(
          time,
          Math.max(row.blocked_until, deadline),
        );
      });
    },
  };
}
