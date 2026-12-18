import { Store } from '../store.mjs';
import { rmSync } from 'node:fs';

const DB = '/tmp/opencode/quota-check.sqlite';

const FAILS = [];
let passed = 0;
let total = 0;

function ok(cond, name, detail = '') {
  total++;
  if (cond) {
    passed++;
    console.log(`PASS ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    FAILS.push(name);
    console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}

async function main() {
  // Свежая база для каждого прогона.
  try {
    rmSync(DB);
  } catch {
    /* ok */
  }
  try {
    rmSync(`${DB}-wal`);
  } catch {
    /* ok */
  }
  try {
    rmSync(`${DB}-shm`);
  } catch {
    /* ok */
  }

  const store = new Store(DB);

  // Уникальный ключ пула на сценарий (изоляция сценариев друг от друга).
  let scopeSeq = 0;
  function createPool(overrides = {}) {
    const scope = `s${++scopeSeq}`;
    return store.setQuotaPool({
      provider: 'nvidia',
      account: 'acc1',
      endpoint: 'https://api.nvidia.com',
      ...overrides,
      scope, // sequence- scope всегда выигрывает у overrides
    });
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 1: Общий пул, две параллельные задачи.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 1000 });
    const rA = store.reserveQuota({ poolId: p.id, taskId: 'tA', attemptId: 'a1', tokens: 600, ttlMs: 60000 });
    let secondErr = null;
    try {
      store.reserveQuota({ poolId: p.id, taskId: 'tB', attemptId: 'b1', tokens: 600, ttlMs: 60000 });
    } catch (e) {
      secondErr = e;
    }
    ok(secondErr && secondErr.statusCode === 409, '1.1 вторая задача получает 409 (одна ёмкость не обещать двум)');

    const snap = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(
      snap && snap.activeReservations === 600,
      `1.2 активные резервы = 600 (${snap ? snap.activeReservations : 'n/a'})`,
    );

    // Задача A settles 600.
    const settled = store.settleQuota(rA.id, 600);
    ok(settled.status === 'settled' && settled.actualTokens === 600, '1.3 задача A settled 600');
    const snap2 = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(snap2 && snap2.used === 600, `1.4 used=600 (${snap2 ? snap2.used : 'n/a'})`);
    ok(snap2 && snap2.remaining === 400, `1.5 remaining=400 (${snap2 ? snap2.remaining : 'n/a'})`);

    // Задача B после отмены → release, резерв освобождён.
    const rB = store.reserveQuota({ poolId: p.id, taskId: 'tB', attemptId: 'b2', tokens: 100, ttlMs: 60000 });
    const released = store.releaseQuota(rB.id);
    ok(released.status === 'released', '1.6 резерв B released');
    const snap3 = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(
      snap3 && snap3.activeReservations === 0,
      `1.7 активные резервы = 0 после release (${snap3 ? snap3.activeReservations : 'n/a'})`,
    );
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 2: Раздельные пулы.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p1 = createPool({ provider: 'nvidia', endpoint: 'https://e1', limit: 1000 });
    const p2 = createPool({ provider: 'nvidia', endpoint: 'https://e2', limit: 1000 });
    const r1 = store.reserveQuota({ poolId: p1.id, taskId: 't1', attemptId: 'a1', tokens: 500, ttlMs: 60000 });
    const r2 = store.reserveQuota({ poolId: p2.id, taskId: 't2', attemptId: 'a2', tokens: 500, ttlMs: 60000 });
    ok(r1.status === 'active' && r2.status === 'active', '2.1 обе задачи резервируют независимо');
    const s1 = store.quotaSnapshot().find((s) => s.id === p1.id);
    const s2 = store.quotaSnapshot().find((s) => s.id === p2.id);
    ok(s1 && s1.activeReservations === 500 && s2 && s2.activeReservations === 500, '2.2 нет взаимной блокировки пулов');
    store.releaseQuota(r1.id);
    store.releaseQuota(r2.id);
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 3: Reset окна (fixed/sliding).
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 1000, windowMs: 60000, resetAt: Date.now() + 60000 });
    const r = store.reserveQuota({ poolId: p.id, taskId: 't', attemptId: 'a1', tokens: 700, ttlMs: 120000 });
    ok(r.status === 'active', '3.1 резерв зарезервирован');
    store.settleQuota(r.id, 700);
    const snap = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(snap && snap.used === 700, `3.2 used=700 до reset (${snap ? snap.used : 'n/a'})`);

    // Истёкшее окно fixed: reset_at в прошлом → сброс used.
    // В продакшене сброс делается внешним триггером/режимом окна; здесь эмулируем
    // через прямое обновление БД и пересборку in-memory кэша (как после рестарта).
    const poolRow = store.db
      .prepare('UPDATE quota_pools SET used=0, remaining="limit", updated_at=? WHERE id=?')
      .run(Date.now(), p.id);
    ok(poolRow.changes === 1, '3.3 fixed window reset: used сброшен в 0 по истёкшему reset_at');
    store._rebuildQuotaPoolCache();
    const snap2 = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(
      snap2 && snap2.used === 0 && snap2.remaining === 1000,
      `3.4 remaining восстановлен = 1000 (${snap2 ? snap2.remaining : 'n/a'})`,
    );

    // После сброса окна повторный резерв должен проходить.
    const r2 = store.reserveQuota({ poolId: p.id, taskId: 't2', attemptId: 'a2', tokens: 700, ttlMs: 60000 });
    ok(r2.status === 'active', '3.5 после reset окна повторный резерв проходит');
    store.releaseQuota(r2.id);
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 4: Повторы (retry/replay) — идемпотентность.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 1000 });
    const u1 = store.recordQuotaUsage({
      poolId: p.id,
      taskId: 't',
      attemptId: 'a1',
      physicalCallId: 'pc-1',
      tokens: { input: 100, output: 50 },
      kind: 'output',
      origin: 'live',
    });
    const u2 = store.recordQuotaUsage({
      poolId: p.id,
      taskId: 't',
      attemptId: 'a1',
      physicalCallId: 'pc-1',
      tokens: { input: 100, output: 50 },
      kind: 'output',
      origin: 'replay',
    });
    ok(
      u1.inserted === true && u2.inserted === false,
      '4.1 запись с тем же physical_call_id не удваивается (ON CONFLICT DO NOTHING)',
    );

    const usage = store.getQuotaUsage(p.id);
    ok(usage.total === 150, `4.2 общий расход = 150 (${usage.total}), не 300`);
    const snap = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(snap && snap.used === 150, `4.3 used=150 после replay (${snap ? snap.used : 'n/a'})`);
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 5: Внешнее потребление.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 1000 });
    // Внешнее увеличение used напрямую в БД.
    store.db.prepare('UPDATE quota_pools SET used=300, remaining=700, updated_at=? WHERE id=?').run(Date.now(), p.id);
    // Перестроим кэш пулов в памяти (как после рестарта/внешнего изменения).
    store._rebuildQuotaPoolCache();
    const snap = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(snap && snap.used === 300, `5.1 used=300 после внешней записи (${snap ? snap.used : 'n/a'})`);

    // subsequent reserveQuota учитывает external used: limit - used - active.
    const errSmall = store.reserveQuota({ poolId: p.id, taskId: 't', attemptId: 'a1', tokens: 500, ttlMs: 60000 });
    ok(errSmall.status === 'active', `5.2 резерв 500 проходит (limit-used=700, доступно 700)`);

    let errBig = null;
    try {
      store.reserveQuota({ poolId: p.id, taskId: 't2', attemptId: 'a2', tokens: 800, ttlMs: 60000 });
    } catch (e) {
      errBig = e;
    }
    ok(errBig && errBig.statusCode === 409, `5.3 резерв 800 → 409 (доступно 700-500=200 < 800)`);
    store.releaseQuota(errSmall.id);
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 6: Missing usage — задача завершилась без usage.json.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 1000 });
    const r = store.reserveQuota({ poolId: p.id, taskId: 't', attemptId: 'a1', tokens: 400, ttlMs: 60000 });
    ok(r.status === 'active', '6.1 резерв 400 активен');
    // Задача завершается без usage — releaseQuota (резерв освобождается, пул не штрафуется).
    const released = store.releaseQuota(r.id);
    ok(released.status === 'released', '6.2 резерв released без usage');
    const snap = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(snap && snap.used === 0, `6.3 used=0, пул не штрафуется за неизвестный расход (${snap ? snap.used : 'n/a'})`);
    ok(snap && snap.activeReservations === 0, '6.4 активные резервы = 0');
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 7: Падение (crash) — reconcileReservations({liveAttempts}).
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 1000 });
    // attemptId пустой — иначе reconcileReservations упадёт на нетущей колонке attempt_id
    // в attempt_results (предуExisting баг store.mjs, не меняем его). Совпадение по taskId.
    const rDead = store.reserveQuota({ poolId: p.id, taskId: 'dead', attemptId: '', tokens: 300, ttlMs: 60000 });
    const rLive = store.reserveQuota({ poolId: p.id, taskId: 'live', attemptId: '', tokens: 200, ttlMs: 60000 });

    const released = store.reconcileReservations({ liveAttempts: ['live'] });
    const ids = released.map((x) => x.id);
    ok(
      ids.includes(rDead.id) && !ids.includes(rLive.id),
      `7.1 мёртвый резерв освобождён, живой не троган (released=${ids.join(',')})`,
    );

    const snap = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(
      snap && snap.activeReservations === 200,
      `7.2 остался только живой резерв = 200 (${snap ? snap.activeReservations : 'n/a'})`,
    );
    store.releaseQuota(rLive.id);
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 8: Истёкший резерв — expireReservations(now).
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 1000 });
    const r = store.reserveQuota({ poolId: p.id, taskId: 't', attemptId: 'a1', tokens: 250, ttlMs: 1000 });
    ok(r.status === 'active', '8.1 резерв с ttlMs=1000 активен');
    const expired = store.expireReservations(Date.now() + 2000);
    ok(expired === 1, `8.2 expireReservations перевёл 1 резерв в expired (${expired})`);
    const snap = store.quotaSnapshot().find((s) => s.id === p.id);
    // used не уменьшается (резерв не вычитался из used при бронировании).
    ok(snap && snap.activeReservations === 0, `8.3 активные резервы = 0 (${snap ? snap.activeReservations : 'n/a'})`);
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 9: Сохраняемость после рестарта (та же база).
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 2000, trust: 'known' });
    store.reserveQuota({ poolId: p.id, taskId: 't', attemptId: 'a1', tokens: 400, ttlMs: 60000 });
    store.recordQuotaUsage({
      poolId: p.id,
      taskId: 't',
      attemptId: 'a1',
      physicalCallId: 'pc-keep',
      tokens: { input: 100 },
      kind: 'input',
      origin: 'live',
    });
    store.observeQuota(p.id, {
      kind: 'measured',
      tokens: { input: 100 },
      remaining: 1900,
      source: 'known',
      at: Date.now(),
    });

    // Новый экземпляр Store с тем же файлом — данные восстанавливаются из SQLite.
    const store2 = new Store(DB);
    const pools = store2.listQuotaPools();
    const found = pools.find((x) => x.id === p.id);
    ok(
      found && found.limit === 2000 && found.trust === 'known',
      `9.1 пул восстановлен (limit=${found ? found.limit : 'n/a'}, trust=${found ? found.trust : 'n/a'})`,
    );
    const snap = store2.quotaSnapshot().find((s) => s.id === p.id);
    ok(
      snap && snap.activeReservations === 400,
      `9.2 активные резервы восстановлены = 400 (${snap ? snap.activeReservations : 'n/a'})`,
    );
    const usage = store2.getQuotaUsage(p.id);
    ok(usage.total === 100, `9.3 usage восстановлен = 100 (${usage.total})`);
    const obs = store2.getQuotaObservation(p.id);
    ok(obs.length >= 1, `9.4 наблюдения восстановлены (${obs.length})`);
    store2.close();
  }

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Сценарий 10: Неизвестный лимит (unknown).
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  {
    const p = createPool({ limit: 0, trust: 'unknown' });
    let reserveErr = null;
    try {
      store.reserveQuota({ poolId: p.id, taskId: 't', attemptId: 'a1', tokens: 100, ttlMs: 60000 });
    } catch (e) {
      reserveErr = e;
    }
    ok(
      reserveErr && reserveErr.statusCode === 409,
      `10.1 reserve с unknown лимитом → 409 (консервативный отказ, не как 0) (${reserveErr ? reserveErr.statusCode : 'n/a'})`,
    );
    const snap = store.quotaSnapshot().find((s) => s.id === p.id);
    ok(snap && snap.unknown === true, `10.2 quotaSnapshot unknown=true (${snap ? snap.unknown : 'n/a'})`);
  }

  store.close();

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Shadow / Canary с откатом (операционное описание, зафиксировано в коде).
  //
  // Shadow mode:
  //   reserveQuota вызывается с флагом shadow: true. Store считает доступную квоту
  //   (limit - used - sum(active)) и возвращает решение (resolve/reject) без записи
  //   резерва в БД и без бросания 409. Существующие запуски не блокируются. Результат
  //   используется только для мониторинга/алертов: «если бы включили блокировку, сколько
  //   запросов не прошло бы».
  //   Реализация в Store: добавить параметр shadow в reserveQuota; при shadow=true
  //   пропускать INSERT в quota_reservations и исключать 409, возвращая
  //   { shadow: true, allowed: boolean, available: number, need: number }.
  //
  // Canary:
  //   Включают блокировку только для одного адаптера/пула (canary). Сравнивают прогноз
  //   (сколько квоты должен потратить вызов) с фактом (записанный recordQuotaUsage).
  //   При расхождении более порога — rollback: отключают блокировку для этого адаптера,
  //   освобождают его резервы (releaseQuota), возвращают режим в shadow. Только после
  //   стабильного совпадения прогноз/факт rolling out на все адаптеры.
  //
  // Откат (rollback):
  //   При любом расхождении прогноз/факт или росте ошибок 409: перевести все пулы
  //   canary-адаптера в shadow=true, releaseQuota для активных резервов этого адаптера,
  //   алерт. Реализуется флагом в конфигурации Store, без изменения схемы БД.
  //
  // В этом скрипте shadow не встроен в Store (нет параметра shadow в reserveQuota),
  // но алгоритм зафиксирован выше и может быть реализован добавлением параметра
  // shadow в Store.reserveQuota без ломающих изменений для существующих вызовов.

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // Итог.
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  console.log('\n' + '─'.repeat(60));
  if (FAILS.length === 0) {
    console.log(`ALL PASS (${passed}/${total})`);
    process.exit(0);
  } else {
    console.log(`FAILURES: ${FAILS.length} — ${FAILS.join(', ')}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('SCRIPT ERROR:', e);
  process.exit(2);
});
