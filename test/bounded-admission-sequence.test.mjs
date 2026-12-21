import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../store.mjs';
import { checkBoundedExecutorAdmission } from '../bounded-executor-admission.mjs';
import { claimOrdinaryBrief } from '../ordinary-tracker-admission.mjs';
import { TfcPlansTracker } from '../tracker-tfc-plans.mjs';
import { BOUNDED_DOCS_PROFILE, PUBLIC_DOCS_AREA, ordinaryScopeDigest } from '../ordinary-execution.mjs';

const packRoot = process.env.OCW_BOUNDED_PACK_SOURCE;
const packRevision = 'c4f3d68b69e11571504c34b1cc07fd008a8e0c3c';
const principal = { via: 'key', role: 'admin', name: 'ocworker', id: 'synthetic-controller' };

// Только тестовая последовательность, не новый контроллер или production API.
// Настоящие Store, reserveQuota, claimOrdinaryBrief и Pack CAS; нет модели и credentials.
async function fixture(t, { adapter = false } = {}) {
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: packRoot, encoding: 'utf8' }).trim(), packRevision);
  const { openDev } = await import(pathToFileURL(path.join(packRoot, 'pack-server/lib/dev.mjs')));
  const temp = await mkdtemp(path.join(os.tmpdir(), 'ocw-bounded-sequence-'));
  let pack = openDev(path.join(temp, 'pack'), { workerNick: 'OCWorker' });
  let store;
  function openStore() {
    store = new Store(path.join(temp, 'worker.db'));
    store.lock();
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS fixture_intents(queue_id TEXT, generation INTEGER, reservation INTEGER, phase TEXT, PRIMARY KEY(queue_id,generation))',
    );
  }
  openStore();
  t.after(async () => {
    pack.close();
    store.close();
    await rm(temp, { recursive: true, force: true });
  });
  const events = [];
  const fault = {
    replyLost: false,
    rejectClaim: false,
    advanceAfterClaim: false,
    advanceBeforeClaim: false,
    beforeClaimCrash: false,
    responseChange: null,
    emptyReply: false,
  };
  let clock = Date.now();
  let posts = 0;
  let permits = 0;
  const route = async (method, endpoint, body) => {
    try {
      const [status, payload] = await pack.route(
        method,
        endpoint.split('/'),
        new URLSearchParams(),
        body && { ...body, by: 'ocworker' },
        principal,
      );
      if (status >= 400) throw Object.assign(new Error('Ответ тестового Pack'), { status });
      return payload;
    } catch (error) {
      if ([400, 403, 404, 409].includes(error.status)) error.definite = true;
      throw error;
    }
  };
  const direct = {
    request: async (method, endpoint, body) => {
      if (method === 'POST' && endpoint.endsWith('/start')) {
        events.push('cas');
        posts++;
        const request = fault.rejectClaim
          ? {
              ...body,
              queueClaim: {
                ...body.queueClaim,
                admission: { ...body.queueClaim.admission, rev: body.queueClaim.admission.rev + 1 },
              },
            }
          : body;
        const payload = await route(method, endpoint, request);
        if (fault.advanceAfterClaim) clock += 31000;
        if (fault.replyLost) throw new Error('Ответ потерян после настоящего CAS');
        return fault.emptyReply ? {} : { ...payload, task: { ...payload.task, ...fault.responseChange } };
      }
      return route(method, endpoint, body);
    },
  };
  const tracker = adapter
    ? new TfcPlansTracker({ url: 'https://fixture.invalid', token: 'synthetic-only', agentName: 'OCWorker' })
    : direct;
  if (adapter)
    tracker.transport = async (target, init) => {
      assert.equal(new URL(target).origin, 'https://fixture.invalid');
      const endpoint = new URL(target).pathname.slice('/dev/'.length);
      try {
        return Response.json(
          await direct.request(init.method, endpoint, init.body ? JSON.parse(init.body) : undefined),
        );
      } catch (error) {
        if (error.definite)
          return Response.json({ error: 'Однозначный отказ тестового Pack' }, { status: error.status });
        throw error;
      }
    };
  const card = (
    await route('POST', 'tasks', {
      title: 'Публичный синтетический обзор',
      body: 'Только тестовые документы.',
      kind: 'docs',
      area: PUBLIC_DOCS_AREA,
      project: 'fixture',
      status: 'queued',
    })
  ).task;
  const task = store.add('fixture', `Dev-задача #${card.id}`, Date.now(), card.queueGeneration);
  const profile = {
    profile: BOUNDED_DOCS_PROFILE,
    dataPolicy: 'public-source-and-card',
    route: 'auto:ocworker-free',
    sourceCommit: 'a'.repeat(40),
    requiredTools: ['read', 'edit'],
    files: ['docs/public.md'],
    expectedFile: 'review.md',
  };
  const config = { agentName: 'OCWorker', freellmapiEnabled: true, freellmapiModelAllowlist: [profile.route] };
  const project = { profile: 'preparation', ordinaryFree: profile };
  const bindings = new Map();
  for (const id of ['main', 'freellmapi']) {
    const pool = store.setQuotaPool({
      provider: id,
      account: 'fixture-only',
      endpoint: `synthetic:${id}`,
      scope: 'bounded-fixture',
      limit: 6000,
      source: 'explicit',
      trust: 'known',
      ttlMs: 30000,
    });
    bindings.set(id, {
      poolId: pool.id,
      executor: { id, model: `synthetic/${id}`, transport: `synthetic-${id}`, enabled: true, ready: true, busy: false },
    });
  }
  clock = Date.now();
  function input(id) {
    const { poolId, executor } = bindings.get(id);
    const pool = store.quotaSnapshot().find((p) => p.id === poolId);
    // Источник — закрытое хранилище тестового контроллера и его binding, не карточка/модель.
    const quota =
      pool?.source === 'explicit' &&
      pool.provider === id &&
      pool.account === 'fixture-only' &&
      pool.endpoint === `synthetic:${id}` &&
      pool.scope === 'bounded-fixture'
        ? {
            executorId: id,
            model: executor.model,
            transport: executor.transport,
            trust: pool.trust,
            unknown: pool.unknown,
            remainingTokens: pool.remaining,
            observedAt: pool.observedAt,
            expiresAt: pool.observedAt + pool.ttlMs,
          }
        : null;
    return {
      config,
      project,
      task: store.get(task.id),
      row: card,
      executor,
      quota,
      now: clock,
      grant: {
        version: 1,
        executorId: id,
        model: executor.model,
        transport: executor.transport,
        scopeDigest: ordinaryScopeDigest(task.project, profile),
        queueId: task.id,
        devId: card.id,
        project: task.project,
        generation: card.queueGeneration,
        trackerRev: card.rev,
        expiresAt: clock + 60000,
      },
    };
  }
  const intent = () =>
    store.db
      .prepare('SELECT * FROM fixture_intents WHERE queue_id=? AND generation=?')
      .get(task.id, card.queueGeneration);
  const phase = (value) =>
    store.db
      .prepare('UPDATE fixture_intents SET phase=? WHERE queue_id=? AND generation=?')
      .run(value, task.id, card.queueGeneration);
  async function publish(id) {
    await route('PUT', 'worker', {
      currentByExecutor: {
        [id]: {
          devId: card.id,
          queueId: task.id,
          project: task.project,
          queueGeneration: card.queueGeneration,
          trackerRev: card.rev,
          executorId: id,
          executionProfileId: profile.profile,
        },
      },
    });
  }
  async function run(id, untrusted = {}) {
    assert.ok(untrusted); // Непроверенные поля не участвуют в проекции бюджета.
    const row = (await route('GET', `tasks/${card.id}`)).task;
    store.db.exec('BEGIN IMMEDIATE');
    let admission, reservation;
    try {
      if (intent()) {
        store.db.exec('COMMIT');
        return 'hold';
      }
      const current = input(id);
      current.row = row;
      admission = checkBoundedExecutorAdmission(current);
      if (!admission.ok) {
        store.db.exec('COMMIT');
        return admission.reason;
      }
      reservation = store.reserveQuota({
        poolId: bindings.get(id).poolId,
        taskId: task.id,
        attemptId: '1',
        tokens: admission.reserveTokens,
        ttlMs: admission.expiresAt - clock,
      });
      events.push('reserve');
      store.db
        .prepare('INSERT INTO fixture_intents VALUES (?,?,?,?)')
        .run(task.id, card.queueGeneration, Number(reservation.id), 'prepared');
      store.db.exec('COMMIT');
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
    if (fault.beforeClaimCrash) return 'hold';
    await publish(id);
    if (fault.advanceBeforeClaim) clock += 31000;
    if (clock >= admission.expiresAt) {
      store.releaseQuota(reservation.id);
      phase('expired-before-cas');
      return 'hold';
    }
    try {
      await claimOrdinaryBrief({
        tracker,
        task,
        profile,
        attempt: { ordinaryAdmission: { trackerRev: card.rev, executorId: id, profileId: profile.profile } },
      });
    } catch (error) {
      if (error.definite === true && [400, 403, 404, 409].includes(error.status)) {
        store.releaseQuota(reservation.id);
        phase('denied');
        return 'denied';
      }
      phase('unknown');
      return 'hold';
    }
    if (clock >= admission.expiresAt) {
      phase('expired-after-cas');
      return 'hold';
    }
    phase('permit');
    events.push('permit');
    permits++;
    return 'permit';
  }
  return {
    input,
    run,
    publish,
    tracker,
    task,
    card,
    profile,
    fault,
    events,
    bindings,
    counts: () => ({
      posts,
      permits,
      reservations: Number(store.db.prepare('SELECT COUNT(*) AS n FROM quota_reservations').get().n),
    }),
    pool: (id) => store.quotaSnapshot().find((p) => p.id === bindings.get(id).poolId),
    setPool: (id, patch) => {
      const pool = store.getQuotaPool(id, 'fixture-only', `synthetic:${id}`, 'bounded-fixture');
      store.setQuotaPool({ ...pool, ...patch });
      clock = Date.now();
    },
    changePoolIdentity: (id, field) => {
      assert.ok(['provider', 'account', 'endpoint', 'scope'].includes(field));
      store.db
        .prepare(`UPDATE quota_pools SET ${field}=? WHERE id=?`)
        .run('unrelated-fixture', bindings.get(id).poolId);
      store._rebuildQuotaPoolCache();
    },
    reserveUnrelated: (id, tokens = 1000) =>
      store.reserveQuota({ poolId: bindings.get(id).poolId, taskId: 'unrelated-fixture-task', tokens }),
    reservation: (id) => store.db.prepare('SELECT status,tokens FROM quota_reservations WHERE id=?').get(Number(id)),
    advance: (ms) => {
      clock += ms;
    },
    expire: () => store.expireReservations(Date.now() + 120000),
    competingController: () => {
      const other = new Store(path.join(temp, 'worker.db'));
      try {
        assert.throws(() => other.lock());
      } finally {
        other.close();
      }
    },
    restart: () => {
      store.close();
      pack.close();
      openStore();
      pack = openDev(path.join(temp, 'pack'), { workerNick: 'OCWorker' });
    },
    row: async () => (await route('GET', `tasks/${card.id}`)).task,
  };
}

test(
  'paired bounded reserve→настоящий Pack CAS: два синтетических исполнителя и fail-closed исходы',
  { skip: !packRoot },
  async (t) => {
    for (const id of ['main', 'freellmapi'])
      await t.test(`${id}: доверенный тестовый пул → резерв → CAS → один permit`, async (t) => {
        const f = await fixture(t, { adapter: true });
        assert.equal(await f.run(id), 'permit');
        assert.deepEqual(f.events, ['reserve', 'cas', 'permit']);
        assert.equal((await f.row()).status, 'doing');
        assert.equal(await f.run(id), 'hold');
        assert.deepEqual(f.counts(), { posts: 1, permits: 1, reservations: 1 });
        f.competingController();
      });
    await t.test('подставленный known budget не заменяет неизвестный или чужой источник', async (t) => {
      for (const patch of [{ trust: 'unknown' }, { source: 'estimated' }, { limit: 0 }, { ttlMs: 0 }]) {
        const f = await fixture(t);
        f.setPool('main', patch);
        assert.equal(
          await f.run('main', { quota: { trust: 'known', unknown: false, remainingTokens: 999999 } }),
          'quota',
        );
        assert.deepEqual(f.counts(), { posts: 0, permits: 0, reservations: 0 });
      }
      for (const field of ['provider', 'account', 'endpoint', 'scope']) {
        const f = await fixture(t);
        assert.equal(checkBoundedExecutorAdmission(f.input('main')).ok, true);
        f.changePoolIdentity('main', field);
        assert.equal(
          await f.run('main', { quota: { trust: 'known', unknown: false, remainingTokens: 999999 } }),
          'quota',
        );
        assert.deepEqual(f.counts(), { posts: 0, permits: 0, reservations: 0 });
      }
      const insufficient = await fixture(t);
      insufficient.reserveUnrelated('main', 4000);
      assert.equal(await insufficient.run('main'), 'quota');
      assert.deepEqual(insufficient.counts(), { posts: 0, permits: 0, reservations: 1 });
    });
    await t.test('срок бюджета истекает до CAS и после CAS без нового permit', async (t) => {
      const before = await fixture(t);
      before.advance(31000);
      assert.equal(await before.run('main'), 'quota');
      assert.deepEqual(before.counts(), { posts: 0, permits: 0, reservations: 0 });
      const during = await fixture(t);
      during.fault.advanceBeforeClaim = true;
      assert.equal(await during.run('main'), 'hold');
      assert.equal(during.pool('main').activeReservations, 0);
      assert.deepEqual(during.counts(), { posts: 0, permits: 0, reservations: 1 });
      const after = await fixture(t);
      after.fault.advanceAfterClaim = true;
      assert.equal(await after.run('main'), 'hold');
      assert.equal((await after.row()).status, 'doing');
      assert.deepEqual(after.counts(), { posts: 1, permits: 0, reservations: 1 });
    });
    await t.test('однозначный отказ освобождает только свой резерв', async (t) => {
      const f = await fixture(t);
      const other = f.reserveUnrelated('main');
      f.fault.rejectClaim = true;
      assert.equal(await f.run('main'), 'denied');
      assert.equal(f.pool('main').activeReservations, 1000);
      assert.deepEqual({ ...f.reservation(other.id) }, { status: 'active', tokens: 1000 });
      assert.equal((await f.row()).status, 'queued');
      assert.equal(await f.run('freellmapi'), 'hold');
      assert.deepEqual(f.counts(), { posts: 1, permits: 0, reservations: 2 });
    });
    await t.test('потерянный ответ, restart и expiry не повторяют CAS/резерв', async (t) => {
      const f = await fixture(t);
      f.fault.replyLost = true;
      assert.equal(await f.run('freellmapi'), 'hold');
      assert.equal((await f.row()).status, 'doing');
      assert.equal(f.pool('freellmapi').activeReservations, 3000);
      f.restart();
      assert.equal(await f.run('main'), 'hold');
      f.expire();
      assert.equal(await f.run('freellmapi'), 'hold');
      assert.deepEqual(f.counts(), { posts: 1, permits: 0, reservations: 1 });
    });
    await t.test('crash после резерва до CAS и две заявки не создают второй резерв', async (t) => {
      const f = await fixture(t);
      f.fault.beforeClaimCrash = true;
      assert.equal(await f.run('main'), 'hold');
      f.restart();
      assert.equal(await f.run('freellmapi'), 'hold');
      assert.deepEqual(f.counts(), { posts: 0, permits: 0, reservations: 1 });
    });
    await t.test('две конкурентные заявки одного контроллера дают один резерв и permit', async (t) => {
      const f = await fixture(t);
      assert.deepEqual((await Promise.all([f.run('main'), f.run('freellmapi')])).sort(), ['hold', 'permit']);
      assert.deepEqual(f.counts(), { posts: 1, permits: 1, reservations: 1 });
    });
    await t.test('настоящий CAS двух конкурирующих запросов даёт одного победителя', async (t) => {
      const f = await fixture(t);
      await f.publish('main');
      const claim = () =>
        claimOrdinaryBrief({
          tracker: f.tracker,
          task: f.task,
          profile: f.profile,
          attempt: { ordinaryAdmission: { trackerRev: f.card.rev, executorId: 'main', profileId: f.profile.profile } },
        });
      const outcomes = await Promise.allSettled([claim(), claim()]);
      assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1);
      assert.equal(outcomes.filter((r) => r.status === 'rejected' && r.reason.status === 409).length, 1);
      assert.equal((await f.row()).rev, f.card.rev + 1);
    });
    await t.test('штатный адаптер и bounded receipt удерживают неверный ответ после настоящего CAS', async (t) => {
      for (const id of ['main', 'freellmapi'])
        for (const change of [
          { project: 'other-private-marker' },
          { rev: 'stale' },
          { kind: 'feature' },
          { area: 'agents' },
          'empty',
        ]) {
          const f = await fixture(t, { adapter: true });
          if (change === 'empty') f.fault.emptyReply = true;
          else f.fault.responseChange = change.rev ? { rev: f.card.rev } : change;
          assert.equal(await f.run(id), 'hold');
          assert.equal((await f.row()).status, 'doing');
          assert.equal(f.pool(id).activeReservations, 3000);
          f.restart();
          assert.equal(await f.run(id), 'hold');
          assert.deepEqual(f.counts(), { posts: 1, permits: 0, reservations: 1 });
        }
    });
    await t.test('неопределённость доставки штатного адаптера не превращается в definite-release', async (t) => {
      const f = await fixture(t, { adapter: true });
      f.fault.rejectClaim = true;
      assert.equal(await f.run('main'), 'hold');
      assert.equal((await f.row()).status, 'queued');
      assert.equal(f.pool('main').activeReservations, 3000);
      assert.deepEqual(f.counts(), { posts: 1, permits: 0, reservations: 1 });
    });
  },
);
