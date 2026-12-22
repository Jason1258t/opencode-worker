import assert from 'node:assert/strict';

// Только fault injection в одноразовой SQLite фикстуры. API-отказ проверяется до вызова.
// Сохраняем исходную схему и восстанавливаем её до возобновления остановленного запроса.
export function hasLegacyReservationGuard(db) {
  const guarded = Boolean(
    db.prepare("select 1 from sqlite_master where type='trigger' and name='ordinary_launch_guard_owner'").get(),
  );
  if (process.env.OCW_EXPECT_LEGACY_RESERVATION !== undefined)
    assert.equal(guarded, process.env.OCW_EXPECT_LEGACY_RESERVATION === '1');
  return guarded;
}

export async function simulateLegacyWrite(db, write) {
  assert.equal(db.isTransaction, false);
  const guards = db
    .prepare(
      "select name,sql from sqlite_master where type='trigger' and name like 'ordinary_launch_guard_%' order by name",
    )
    .all();
  const quoted = (name) => '"' + name.replaceAll('"', '""') + '"';
  try {
    for (const { name } of guards) db.exec('drop trigger ' + quoted(name));
    return await write();
  } finally {
    for (const { sql } of guards) db.exec(sql);
    assert.deepEqual(
      db
        .prepare(
          "select name,sql from sqlite_master where type='trigger' and name like 'ordinary_launch_guard_%' order by name",
        )
        .all(),
      guards,
    );
  }
}

export function assertLeaseRejectedOrWritten(db, write) {
  const before = db.prepare('select * from tasks order by id').all();
  const protectedWriter = hasLegacyReservationGuard(db);
  if (protectedWriter) {
    assert.throws(write, /OCW_ACTIVE_LAUNCH/);
    assert.deepEqual(db.prepare('select * from tasks order by id').all(), before);
  } else assert.equal(write().changes, 1);
  return protectedWriter;
}
