import {
  simulateLegacyWrite,
  assertLeaseRejectedOrWritten,
  hasLegacyReservationGuard,
} from './ordinary-adversarial-write.mjs';
import { modelTiers } from '../model-tiers.mjs';
import { hosted, hostedChannel } from './ordinary-hosted-channel.mjs';
import { launchHosted } from './ordinary-hosted-unit.mjs';
import {
  criterion as fixedCriterion,
  variableCriterion,
  variableEdit,
  acceptanceScope,
  expectedDigest,
} from './ordinary-acceptance.mjs';
import { launchUnit } from './ordinary-unit-proof.mjs';
import { prepareDisposableRole, dropFixtureRole } from './ordinary-linux-role.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash, generateKeyPairSync, createPublicKey, sign } from 'node:crypto';
import { diagnoseLaunch } from '../ordinary-launch-diagnostics.mjs';

import { fileURLToPath } from 'node:url';
import { backup, DatabaseSync } from 'node:sqlite';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chmod, mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fixture } from './reconciliation-pack-http-fixture.mjs';
import { git } from '../process.mjs';
import { ordinaryWorkspace } from '../ordinary-execute.mjs';
import { Store, SLOT_NVIDIA } from '../store.mjs';
import { OrdinaryRecoveryWorker } from '../ordinary-recovery-worker.mjs';

import { runnerAdmission } from './ordinary-linux-admission.mjs';
import { Instance } from '../instance.mjs';
import { LOCAL_CODE_PROFILE, probeOrdinaryToolRoute } from '../ordinary-execution.mjs';
import {
  startOrdinaryReconciliation,
  openOrdinaryReservations,
  stopOrdinaryLaunch,
} from '../reconciliation-ordinary.mjs';
import { createTerminalReconciliation, terminalIntent } from '../terminal-reconciliation.mjs';

const { openOrdinaryEvidence } = await import(
  join(dirname(process.env.OCW_PACK_DEV_MODULE), 'ordinary-evidence-ledger.mjs')
);
const scenarios = [
  'cancel-during-evidence',
  'lost-quota-link',
  'crash-before-send',
  'provider-mismatch',
  'lost-launch',
  ...(process.env.OCW_TEST_TASK_V3 === '1'
    ? ['revoke-first', 'consume-first', 'stop-before-start', 'unknown-start', 'brief-error']
    : []),
  'success',
  'variable',
  'variable-changed',
  'tamper',
  'wrong-artifact',
  'wrong-check',
  'check-race',
  'lease-race',
  'report-race',
  'partial',
  'failed',
  'partial-marked',
  'failed-report',
  'partial-variable',
  'failed-variable',
  'cancelled',
  'cancel-in-flight',
  'new-claim',
];
const systemd = process.env.OCW_ORDINARY_SYSTEMD === '1';
if (systemd) {
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.OCW_RUNNER_KIND, 'github-hosted');
  assert.equal(process.env.OCW_ORDINARY_DISPOSABLE, undefined);
}
const selected = hosted
  ? ['hosted']
  : systemd
    ? ['systemd']
    : process.env.OCW_ORDINARY_DISPOSABLE === '1'
      ? [process.env.OCW_ORDINARY_CASE]
      : scenarios;
assert.ok(
  selected.every((name) => scenarios.includes(name) || ['opencode', 'residual', 'systemd', 'hosted'].includes(name)),
);
for (const scenario of selected)
  test(
    'Обычная попытка с раздельными свидетельствами — ' + scenario,
    { timeout: hosted || scenario === 'opencode' ? 180000 : 20000 },
    async (t) => {
      const tamper = scenario === 'tamper';
      const failed = scenario.startsWith('failed');
      const partial = scenario.startsWith('partial');
      const status = failed || partial ? 'todo' : 'review';
      const linux = process.env.OCW_ORDINARY_DISPOSABLE === '1';
      if (linux) prepareDisposableRole();
      const native = linux && scenario === 'opencode';
      const variable = variableEdit(scenario);
      const criterion = variable ? variableCriterion : fixedCriterion;
      const operator = hosted
        ? await hostedChannel(false, 'operator')
        : variable
          ? fork(new URL('./ordinary-operator.mjs', import.meta.url), [], {
              ...(linux ? { uid: 10484, gid: 10482 } : {}),
              env: {},
              execArgv: [],
            })
          : null;
      const greeting = operator && once(operator, 'message');
      if (operator)
        t.after(() => {
          if (operator.connected) operator.disconnect();
        });
      const editor = native
        ? fork(new URL('./ordinary-linux-edit.mjs', import.meta.url), [], {
            uid: 10483,
            gid: 10483,
            env: {},
            execArgv: [],
          })
        : null;
      const exited = editor && once(editor, 'exit');
      const observer = hosted
        ? await hostedChannel(false)
        : fork(new URL('./local-edit-observer.mjs', import.meta.url), [], {
            env: systemd
              ? {
                  HOME: process.env.HOME,
                  PATH: process.env.PATH,
                  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
                  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
                }
              : linux
                ? { OCW_ORDINARY_DISPOSABLE: '1', ...(native && { OCW_DIRECT_EDITOR: '1' }) }
                : {},
            execArgv: [],
          });
      const handshake = once(observer, 'message');
      if (linux) dropFixtureRole(10481);
      const shared = hosted ? join(hosted, 'shared') : linux ? '/tmp/ordinary-pack-view' : null;
      if (linux) await mkdir(shared, { mode: 0o750 });
      const root = await mkdtemp(
        join(hosted ? join(hosted, 'control') : systemd ? process.env.HOME : tmpdir(), 'ordinary-http-'),
      );
      const work = systemd ? await mkdtemp(join(process.env.HOME, 'ordinary-attempt-')) : root;
      let store = new Store(join(root, 'queue.db'));

      t.after(async () => {
        if (hosted) observer.disconnect();
        else if (!linux && observer.exitCode === null) observer.kill();
        store.close();
        if (systemd) await rm(work, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
      });
      const [hello] = await handshake;
      if (linux || hosted) await assert.rejects(readFile(hello.privateMarker), { code: 'EACCES' });
      const { invocation } = hello;
      const controller = generateKeyPairSync('ed25519');
      const keys = { controller: controller.publicKey, witness: createPublicKey(hello.key) };
      let db, ledger, packFile;
      let scope;
      const evidence = {
        keys,
        criterion,
        shared,
        open(dir) {
          packFile = join(dir, 'dev.db');
          db = new DatabaseSync(packFile);
          ledger = openOrdinaryEvidence(db, keys);
        },
        close() {
          db.close();
        },
      };
      const remote = new Store(join(root, 'other-scheduler.db'));
      const peer = new Store(join(root, 'queue.db'));
      t.after(() => {
        peer.close();
        remote.close();
      });
      const f = await fixture(t, {
        evidence,
        orderedControl: true,
        exclusiveLaunch: true,
        admission: (row) => ({
          id: (row.queueGeneration === 1 ? store : remote).add(
            row.project,
            'Dev-задача #' + row.id + ': isolated',
            Date.now(),
            row.queueGeneration,
          ).id,
          profileId: LOCAL_CODE_PROFILE,
        }),
      });
      const a = await f.queue(null, { deferSnapshot: true });
      const detailed = (await f.client.negotiate(true)) === 'v3';
      if (process.env.OCW_EXPECT_REVOKE_OUTCOME !== undefined)
        assert.equal(detailed, process.env.OCW_EXPECT_REVOKE_OUTCOME === '1');
      const stopping = detailed ? 'stop-pending' : 'unknown';
      const stopKey = { principal: 'controller-uid-fixture', invocation, claimIdentity: a.claimIdentity };
      let stopReply;
      const stop = async () => {
        stopReply = await stopOrdinaryLaunch(peer, f.client, stopKey);
      };
      if (scenario === 'revoke-first') f.faults.beforeConsume = stop;
      if (scenario === 'consume-first') f.faults.afterConsume = stop;
      const key = randomUUID();
      const profile = {
        profile: LOCAL_CODE_PROFILE,
        route: 'auto:ocworker-free',
        files: ['value.js'],
        dataPolicy: 'public-source-and-card',
        requiredTools: ['read', 'edit'],
      };
      const project = { profile: 'preparation', ordinaryFree: profile };

      project.repo = join(root, 'local-source');
      await mkdir(project.repo);
      await git(project.repo, 'init', '-q', '-b', 'main');
      await writeFile(join(project.repo, 'value.js'), 'export const value = 1;');
      await git(project.repo, 'add', 'value.js');
      await git(
        project.repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'Подготовить контрольный файл',
      );
      profile.sourceCommit = (await git(project.repo, 'rev-parse', 'HEAD')).stdout.trim();
      const operatorHello = operator && (await greeting)[0];
      if (hosted) {
        assert.match(operatorHello.unit, /^[a-f0-9]{32}$/);
        assert.equal(await readFile(join(hosted, 'monitor', 'operator-start'), 'utf8'), operatorHello.unit);
      }
      evidence.policy = {
        operatorId: 'operator-fixture',
        principal: 'controller-uid-fixture',
        branch: 'feat/fixture',
        criterion,
        devId: a.devId,
        project: a.project,
        queueId: a.queueId,
        generation: a.generation,
        attempt: a.attempt,
        baseRev: a.baseRev,
        invocation,
        commit: profile.sourceCommit,
        ...(variable
          ? { operatorKey: createPublicKey(hosted ? operatorHello.pem : operatorHello) }
          : { artifact: expectedDigest(profile.sourceCommit) }),
      };
      f.restart();
      const reviewedFile = join(shared ?? root, 'ordinary-review.json');
      if (operator) {
        const ready = once(operator, 'message');
        const { operatorKey, ...pin } = evidence.policy;
        assert.equal(operatorKey.type, 'public');
        operator.send({
          ...pin,
          artifact: reviewedFile,
          witness: hello.key,
          controller: controller.publicKey.export({ format: 'pem', type: 'spki' }),
          linux,
          packFile,
          queue: join(root, 'queue.db'),
        });
        assert.equal((await ready)[0], 'ready');
      }
      await writeFile(join(project.repo, 'value.js'), 'uncommitted');
      const snapshot = await ordinaryWorkspace({ project, attempt: { dir: root }, profile });
      const config = { agentName: 'OCWorker', model: 'freellmapi/' + profile.route, freellmapiEnabled: true };
      const environmentFile = join(root, 'fixture.env');
      await writeFile(environmentFile, 'FREELLMAPI_API_KEY=' + key + '\n', { mode: 0o600, flag: 'wx' });
      const provider = a.executorId;
      const providers = [
        { name: provider, enabled: true, key: true, ready: true, tier: 'A', slot: 1, catalog: [profile.route] },
      ];

      const tracker = f.tracker();
      // Диагностика модели и хоста отключена. Очередь и слоты строит сам Worker из Store.
      class IsolatedWorker extends OrdinaryRecoveryWorker {
        environment() {
          return { FREELLMAPI_API_KEY: key };
        }
        pollApprovedAnalytics() {}
        async checkOpencodeVersion() {}
        async flushTracker() {}
        async ensureAvailability() {}
      }
      const publisher = new IsolatedWorker(
        { ...config, stateDir: root, projects: { [a.project]: project } },
        {},
        () => ({ availableMiB: 4096, memoryPsi: 0 }),
        tracker,
      );
      publisher.collector.unsubscribe();
      t.after(() => {
        if (publisher.store.db.isOpen) publisher.store.close();
      });
      Object.assign(publisher, {
        sessions: null,
        freellmapiReady: async () => false,
        syncError: null,
        snapshotPublishedAt: 0,
        config: {
          ...config,
          environmentFile,
          settleMs: 0,
          freellmapiUrl: 'http://127.0.0.1:1',
          freellmapiQuotaLimit: 1000000,
          stateDir: work,
          freellmapiModelTier: 'A',
          freellmapiModelAllowlist: [profile.route],
          projects: { [a.project]: project },
          snapshotHeartbeatMs: 60000,
        },
        model: {},
        sample: {},
        rememberEvaluation: () => {},
        dispatchProbes: new Map(),
        freellm: {},
        providerProfiles: () => providers,

        taskPairs: () => [],
        backgroundActivity: () => null,
        workerUpdateState: () => null,
        providerReady: () => false,
        modelsSnapshot: () => [],
        availabilityState: () => null,
        freellmapiSnapshotState: () => null,
        speedProbeStatus: () => null,
        opencodeUpdateState: () => null,
      });
      const pool = publisher.quotaPoolForProvider(provider);
      const quotas = publisher.providerQuotas();
      assert.equal(quotas.freellmapi.estimatedRemainingTokens, 1000000);
      const pick = () => publisher.nextReady({ provider, providers, quotas, dispatchOnly: true });
      assert.equal(await pick(), null);
      const routeState = publisher.ordinaryRouteState(profile);
      publisher.dispatchProbe(routeState.cacheKey, 30000, () =>
        probeOrdinaryToolRoute({
          url: publisher.config.freellmapiUrl,
          route: profile.route,
          key: routeState.key,
          fetchImpl: async (_url, request) => {
            assert.equal(request.headers.Authorization, 'Bearer ' + key);
            assert.equal(JSON.parse(request.body).tool_choice.function.name, 'local_probe');
            return Response.json({
              choices: [
                { message: { tool_calls: [{ function: { name: 'local_probe', arguments: '{"ready":true}' } }] } },
              ],
            });
          },
        }),
      );
      await publisher.dispatchProbes.get(routeState.cacheKey).pending;
      assert.equal(publisher.ordinaryRouteReady(profile), true);
      const selectedTask = (await pick())?.task;
      assert.equal(selectedTask?.id, a.queueId);
      const quotaRow = () =>
        store.db
          .prepare('select id,status from quota_reservations where task_id=? and attempt_id=?')
          .get(a.queueId, '1');
      let launched, launchError;
      async function execute(task, attempt) {
        assert.equal(task.status, 'running');
        assert.equal(quotaRow()?.status, 'active');
        assert.equal(f.counters.snapshots, 1);
        assert.equal(attempt.provider, provider);
        assert.equal(attempt.model, config.model);
        const bytes = await readFile(join(attempt.dir, 'input.json'), 'utf8');
        assert.ok(!bytes.includes(key));
        assert.deepEqual(JSON.parse(bytes).attempt.ordinaryAdmission, attempt.ordinaryAdmission);
        assert.equal(attempt.ordinaryAdmission.trackerRev, a.baseRev);
        assert.equal(attempt.ordinaryAdmission.routeFingerprint, routeState.fingerprint);
        if (scenario === 'provider-mismatch') {
          attempt.provider = 'nvidia';
          task = store.update(task.id, { attempts: [attempt] });
          assert.equal(await publisher.publishSnapshot(), true);
        }
        const snapshots = scenario === 'provider-mismatch' ? 2 : 1;
        assert.equal(f.counters.snapshots, snapshots);
        assert.equal(await publisher.publishSnapshot(), true);
        assert.equal(f.counters.snapshots, snapshots);
        const before = (await f.send('GET', 'worker')).body.worker;
        assert.equal(before.currentByExecutor.freellmapi.queueId, a.queueId);
        assert.equal(before.currentByExecutor.freellmapi.attempt.number, a.attempt);
        assert.equal(before.activeByProvider[attempt.provider].queueId, a.queueId);
        f.faults.launchReply = scenario === 'lost-launch';
        f.faults.startReply = scenario !== 'provider-mismatch';
        const begin = (source = tracker) =>
          startOrdinaryReconciliation({
            config,
            project,
            task,
            attempt,
            slot: a.executorId,
            key,
            client: f.client,
            tracker: source,
            principal: 'controller-uid-fixture',
            claimIdentity: a.claimIdentity,
            store,
            invocation,
            branch: 'feat/fixture',
          });
        if (scenario === 'brief-error') {
          await assert.rejects(
            begin({
              request: async () => {
                throw Error('Ошибка чтения');
              },
            }),
            /Ошибка чтения/,
          );
          await assert.rejects(
            begin({
              request: async (...args) => {
                const latest = await tracker.request(...args);
                peer.update(task.id, { cancelRequested: true });
                return latest;
              },
            }),
            /Локальное назначение изменилось/,
          );
          task = peer.update(task.id, { cancelRequested: false });
          for (const table of ['ordinary_launch_reservation', 'ordinary_start_intent'])
            assert.equal(peer.db.prepare('select count(*) n from ' + table).get().n, 0);
          assert.equal(f.counters.starts, 0);
        }
        if (scenario === 'stop-before-start') {
          await assert.rejects(
            begin({
              request: async (...args) => {
                await stop();
                return tracker.request(...args);
              },
            }),
            /Запуск остановлен/,
          );
        }
        if (scenario === 'unknown-start') f.faults.admissionOffline = true;
        const input = await readFile(join(snapshot.workspace, 'value.js'), 'utf8');
        const digest = snapshot.inputs.get('value.js');
        let grant,
          unit = null;
        if (native || hosted) {
          const bundle = hosted ? join(hosted, 'admission', 'source.bundle') : '/tmp/source.bundle';
          await git(project.repo, 'bundle', 'create', bundle, 'HEAD');
          await chmod(bundle, hosted ? 0o640 : 0o644);
          const gateway = await runnerAdmission({
            tracker,
            task,
            attempt,
            profile,
            socketPath: hosted ? join(hosted, 'admission', 'start.sock') : join(root, 'start.sock'),
            begin: async () => {
              if (hosted) await unit.checkLaunch();
              return begin();
            },
          });
          t.after(() => gateway.close());
          const disconnected = once(observer, 'exit').then(() => {
            throw Error('Сбой наблюдателя до допуска');
          });
          const queue = join(root, 'queue.db');
          const brief = gateway.brief;
          if (hosted) {
            unit = await launchHosted(store, task, attempt, {
              queueId: task.id,
              invocation,
              queue,
              pack: packFile,
              brief,
              profile,
              digest,
              input,
            });
            await writeFile(
              join(hosted, 'admission', 'runner.json'),
              JSON.stringify({
                systemd: unit.unitProof.identity[1],
                invocation,
                runner: JSON.parse(bytes),
                token: gateway.token,
              }),
              { mode: 0o640, flag: 'wx' },
            );
          }
          observer.send({
            scenario,
            key,
            queueId: task.id,
            unitProof: unit?.unitProof,
            pid: editor?.pid,
            input,
            digest,
            profile,
            brief,
            commit: profile.sourceCommit,
            artifact: join(shared, 'ordinary-review.json'),
            packFile,
            queue,
          });
          const outcomes = [gateway.accepted, disconnected];
          if (native) {
            const [{ url }] = await Promise.race([once(observer, 'message'), disconnected]);
            assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
            editor.send({
              scenario,
              key,
              url,
              workspace: '/tmp/ordinary-result',
              queue,
              pack: packFile,
              privateMarker: hello.privateMarker,
              runner: JSON.parse(bytes),
              gateway: { url: gateway.url, token: gateway.token },
              bundle,
            });
            outcomes.push(
              exited.then(() => {
                throw Error('Сбой редактора до допуска');
              }),
            );
          }
          grant = await Promise.race(outcomes);
          await gateway.checkReplay();
        } else grant = await begin();
        const { receipt, brief } = grant;
        assert.equal(brief.trim(), 'fixture only');
        assert.deepEqual(store.get(task.id).attempts.at(-1).startReceipt, receipt);
        if (systemd) unit = await launchUnit(t, store, task, attempt, receipt, invocation, root);
        return { receipt, brief, input, digest, unit };
      }
      const starts = [];
      const instance = new Instance({
        id: provider,
        provider,
        store,
        config: publisher.config,
        executor: {
          async start(task, attempt) {
            starts.push(attempt.number);
            try {
              launched = await execute(task, attempt);
            } catch (error) {
              launchError = error;
              throw error;
            }
          },
          inspect: async () => ({ ActiveState: 'inactive' }),
        },
      });
      publisher.instanceFor = (slot) => {
        assert.equal(slot, provider);
        return instance;
      };
      publisher.trackOutcome = () => {};
      const scopeOptions = {
        tracker,
        principal: 'controller-uid-fixture',
        signingKey: controller.privateKey,
      };
      publisher.bindOrdinaryRecovery(f.client, scopeOptions);
      await publisher.tick();
      assert.equal(publisher.ordinaryRecovery.state, 'idle');
      assert.deepEqual(starts, [1]);
      if (scenario === 'provider-mismatch') {
        assert.match(launchError?.message, /Нет точной квитанции запуска/);
        assert.equal(quotaRow().status, 'released');
        assert.equal((await f.send('GET', 'tasks/' + a.devId)).body.task.status, 'queued');
        assert.equal(f.counters.starts, 0);
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal(db.prepare('select count(*) as n from ordinary_launch').get().n, 0);
        return;
      }
      if (['stop-before-start', 'unknown-start'].includes(scenario)) {
        const sent = scenario === 'unknown-start';
        assert.ok(launchError);
        assert.equal(launched, undefined);
        assert.equal(f.counters.starts, sent ? 1 : 0);
        assert.equal(f.counters.terminalWrites, 0);
        store.close();
        store = new Store(join(root, 'queue.db'));
        const count = (table) => store.db.prepare('select count(*) n from ' + table).get().n;
        assert.equal(count('ordinary_launch_reservation'), sent ? 1 : 0);
        assert.equal(count('ordinary_launch_stop'), sent ? 0 : 1);
        if (sent) {
          assert.equal((await stopOrdinaryLaunch(peer, f.client, stopKey)).state, 'held');
          assert.equal(store.db.prepare('select decision from ordinary_launch_reservation').get().decision, null);
          assert.equal(store.db.prepare('select receipt from ordinary_start_intent').get().receipt, null);
          assert.throws(
            () =>
              peer.db
                .prepare(
                  'insert into ordinary_launch_reservation(claim,invocation,principal,dev_id,queue_id,slot) values(?,?,?,?,?,?)',
                )
                .run(randomUUID(), randomUUID(), 'other', 99999, randomUUID(), 'freellmapi'),
            /UNIQUE/,
          );
        }
        return;
      }
      if (['consume-first', 'revoke-first'].includes(scenario)) {
        const consumed = scenario === 'consume-first';
        assert.ok(launchError);
        assert.equal(launched, undefined);
        assert.equal(stopReply.state, detailed ? (consumed ? 'stop-pending' : 'unused') : 'unknown');
        assert.equal(f.counters.starts, 1);
        assert.equal(f.counters.terminalWrites, 0);
        const remote = db.prepare('select consumed from ordinary_launch where claim=?').get(a.claimIdentity);
        assert.equal(remote.consumed > 0, consumed);
        f.restart();
        store.close();
        store = new Store(join(root, 'queue.db'));
        const row = store.db
          .prepare(
            'select granted,stopping,decision from ordinary_start_intent join ordinary_launch_reservation using(claim) where claim=?',
          )
          .get(a.claimIdentity);
        assert.equal(row.granted, 0);
        assert.equal(row.stopping, 1);
        assert.equal(row.decision, !consumed && detailed ? 'unused' : null);
        if (!row.decision) {
          const probe = {
            revoke: async (receipt, id, readOnly) => {
              assert.equal(readOnly, true);
              return f.client.revoke(receipt, id, readOnly);
            },
          };
          assert.equal((await stopOrdinaryLaunch(store, probe, stopKey)).state, stopReply.state);
          assert.throws(
            () =>
              peer.db
                .prepare(
                  'insert into ordinary_launch_reservation(claim,invocation,principal,dev_id,queue_id,slot) values(?,?,?,?,?,?)',
                )
                .run(randomUUID(), randomUUID(), 'other', a.devId, randomUUID(), 'main'),
            /UNIQUE/,
          );
        }
        assert.equal((await f.send('GET', 'tasks/' + a.devId)).body.task.status, 'doing');
        return;
      }
      if (scenario === 'lost-launch') {
        assert.match(launchError?.message, /Нет точной квитанции запуска/);
        assert.equal(f.faults.launchReply, false);
        if (process.env.OCW_TEST_TASK_V3 === '1') assert.deepEqual(f.phases, ['start', 'consume']);
        const queueCopy = join(root, 'queue-copy.db'),
          packCopy = join(root, 'pack-copy.db');
        await backup(store.db, queueCopy);
        await backup(db, packCopy);
        store.close();
        f.restart();
        store = new Store(join(root, 'queue.db'));
        const before = await Promise.all([readFile(queueCopy), readFile(packCopy)]);
        const report = JSON.parse(
          execFileSync(
            process.execPath,
            [
              fileURLToPath(new URL('../ordinary-launch-diagnostics.mjs', import.meta.url)),
              queueCopy,
              a.queueId,
              '1',
              packCopy,
            ],
            { encoding: 'utf8', env: {} },
          ),
        );
        assert.deepEqual(report, { local: 'receipt-only', remote: 'consumed', execution: 'unknown' });
        assert.deepEqual(await Promise.all([readFile(queueCopy), readFile(packCopy)]), before);
        assert.equal(diagnoseLaunch(queueCopy, a.queueId, 1).remote, 'unknown');
        assert.equal(diagnoseLaunch(queueCopy, a.queueId, 2, packCopy).local, 'unknown');
        assert.equal(openOrdinaryReservations(store, f.client, scopeOptions).candidates().length, 0);
        assert.equal((await f.send('GET', 'tasks/' + a.devId)).body.task.status, 'doing');
        const other = new DatabaseSync(packCopy);
        other.exec('update ordinary_launch set consumed=0');
        assert.deepEqual(diagnoseLaunch(queueCopy, a.queueId, 1, packCopy), {
          local: 'receipt-only',
          remote: 'unused-at-copy',
          execution: 'unknown',
        });
        other.prepare('update ordinary_launch set invocation=?').run(randomUUID());
        other.close();
        assert.equal(diagnoseLaunch(queueCopy, a.queueId, 1, packCopy).remote, 'mismatch');
        assert.equal(f.counters.starts, 1);
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal(
          store.db.prepare('select granted from ordinary_start_intent where claim=?').get(a.claimIdentity).granted,
          0,
        );
        return;
      }
      if (launchError) throw launchError;
      const task = store.get(a.queueId);
      const attempt = task.attempts.at(-1);
      const { receipt, brief, input, digest, unit } = launched;
      if (scenario === 'success')
        assert.deepEqual(diagnoseLaunch(store.file, a.queueId, 1, packFile), {
          local: 'grant-recorded',
          remote: 'consumed',
          execution: 'unknown',
        });
      assert.equal(attempt.quotaReservationId, quotaRow().id);
      assert.deepEqual(attempt.startReceipt, receipt);
      await publisher.launch(selectedTask, provider);
      assert.deepEqual(starts, [1]);
      const artifact = variable ? reviewedFile : join(shared ?? attempt.dir, 'ordinary-review.json');
      if (native || hosted) {
        if (native) assert.deepEqual(await exited, [0, null]);
        observer.send({ receipt });
      } else
        observer.send({
          scenario,
          unitProof: unit?.unitProof,
          input,
          digest,
          profile,
          brief,
          receipt,
          commit: profile.sourceCommit,
          artifact,
          packFile,
          queue: join(root, 'queue.db'),
        });
      const message = await new Promise((resolve, reject) => {
        observer.once('message', resolve);
        observer.once('exit', (code) => reject(new Error('Наблюдатель завершился до проверки: ' + code)));
      });
      if (scenario === 'residual') {
        assert.deepEqual(message, { held: true, reason: 'editor-active' });
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal((await f.send('GET', 'tasks/' + task.devId)).body.task.status, 'doing');
        assert.equal(db.prepare('select count(*) as n from ordinary_evidence').get().n, 0);
        return;
      }
      const { review, execution, calls } = message;
      if (hosted || scenario === 'opencode') {
        assert.equal(calls, 3);
        assert.equal(execution.ordinaryReview, 'ordinary-review.json');
      }
      if (native) {
        const raw = JSON.parse(await readFile('/tmp/ordinary-native.json', 'utf8'));
        assert.deepEqual(raw, { result: execution, artifact: review });
        assert.equal(execution.provenance.queueId, task.id);
        assert.equal(execution.provenance.attemptNumber, attempt.number);
        assert.ok(!JSON.stringify(raw).includes(key));
      }
      await writeFile(artifact, scenario === 'wrong-artifact' ? '{}' : JSON.stringify(review));
      const worker = Object.assign(publisher, {
        config: { ...publisher.config, maxAttempts: 1, retryBaseMs: 1000, retryMaxMs: 5000 },
        executor: {
          inspect: async () => ({
            LoadState: 'loaded',
            ActiveState: 'inactive',
            SubState: 'dead',
            MainPID: 0,
            Result: failed ? 'exit-code' : 'success',
          }),
        },
        trustedUnits: { owns: () => false, cleanup: async () => true },
        ...(unit
          ? {
              executor: unit.executor,
              trustedUnits: unit.trustedUnits,
              trustedScreenshot: { attach: async () => null },
            }
          : {}),
        collector: { recordNativeGeneration: async () => {}, recordUsageTree: async () => {} },
        workspaceHygiene: async () => null,
        ordinaryRouteState: () => null,
        notice: () => {},
        trackOutcome: () => {},
      });
      const result = failed
        ? { ok: false, error: 'local-validation-failed', retryable: false, resumeable: false }
        : {
            ok: true,
            ...(execution ?? { ordinaryReview: 'ordinary-review.json' }),
            ...(partial ? { completionKind: 'handoff', warning: 'Остаток работы' } : {}),
          };
      if (hosted) {
        const output = JSON.parse(await readFile(join(hosted, 'output', 'execution.json'), 'utf8'));
        assert.deepEqual(output, { result: execution, artifact: review, systemd: unit.unitProof.identity[1] });
        assert.ok(!JSON.stringify(output).includes(key));
        assert.equal(execution.provenance.queueId, task.id);
        assert.equal(execution.provenance.attemptNumber, attempt.number);
        await writeFile(join(attempt.dir, 'result.json'), JSON.stringify({ ok: true, ...output.result }), {
          flag: 'wx',
        });
      }
      if (!unit) await writeFile(join(attempt.dir, 'result.json'), JSON.stringify(result));
      else {
        const state = await unit.executor.inspect(attempt.unit);
        assert.ok(unit.trustedUnits.success(task, attempt, state, unit.executor.runnerPresence(attempt, state)));
        assert.equal(
          unit.trustedUnits.success(task, attempt, { ...state, InvocationID: '0'.repeat(32) }, false),
          false,
        );
        assert.equal(unit.trustedUnits.success(task, attempt, state, true), false);
      }
      if (scenario === 'lost-quota-link') {
        const { attempts } = store.get(task.id);
        delete attempts.at(-1).quotaReservationId;
        store.update(task.id, { attempts });
      }
      await worker.tick();
      assert.equal(worker.ordinaryRecovery.state, 'held');
      assert.equal(f.counters.terminalWrites, 0);
      assert.deepEqual(starts, [1]);
      assert.equal(quotaRow().status, scenario === 'lost-quota-link' ? 'active' : 'released');
      if (unit) assert.equal(unit.trustedUnits.row(task, attempt).cleaned, 1);
      assert.equal(store.get(task.id).status, failed ? 'failed' : 'completed');
      const claim = receipt.claimIdentity;
      const unreported = openOrdinaryReservations(peer, f.client, scopeOptions);
      assert.equal(await unreported.prepare(claim), null);
      assert.deepEqual(unreported.pending(), []);
      const route = 'tasks/' + a.devId;
      const text = 'ordinary-review.json sha256 ' + createHash('sha256').update(JSON.stringify(review)).digest('hex');
      const report = await f.send('POST', route + '/notes', { text, kind: 'report' });
      assert.equal(report.status, 201);
      const reportId = report.body.notes.find((n) => n.kind === 'report').id;
      if (status === 'review') {
        if (scenario === 'wrong-check')
          assert.equal((await f.send('POST', route + '/checks', { add: ['Другая проверка'] }, 'operator')).status, 200);
        observer.send({ reportId });
        const [approval] = await once(observer, 'message');
        scope = acceptanceScope(receipt, invocation, reportId, review, profile.sourceCommit, variable);
        if (['wrong-check', 'wrong-artifact'].includes(scenario)) {
          assert.deepEqual(approval, { held: true });
          assert.equal(db.prepare('select count(*) n from ordinary_check_receipt').get().n, 0);
          assert.equal(db.prepare('select count(*) as n from checks where done=1').get().n, 0);
          assert.equal((await f.send('GET', route)).body.task.status, 'doing');
          assert.equal(f.counters.terminalWrites, 0);
          return;
        }
        const mark = (ticket = approval, role = 'operator') =>
          f.send('POST', route + '/reconciliation-check', ticket, role);
        if (operator) {
          assert.equal((await mark()).status, 409);
          const signed = once(operator, 'message');
          const stopped = once(operator, 'exit');
          if (scenario === 'variable-changed') {
            const changed = structuredClone(review);
            changed.changes[0].content = 'export const value = 1001;';
            await writeFile(artifact, JSON.stringify(changed));
          }
          operator.send(approval);
          approval.operatorSignature = (await signed)[0];
          assert.deepEqual(await stopped, hosted ? [0] : [0, null]);
          if (hosted) {
            for (let i = 0; ; i++) {
              try {
                assert.equal(await readFile(join(hosted, 'monitor', 'operator-exit'), 'utf8'), operatorHello.unit);
                break;
              } catch (error) {
                if (error.code !== 'ENOENT' || i >= 100) throw error;
                await delay(50);
              }
            }
          }
          if (scenario === 'variable-changed') {
            assert.deepEqual(approval.operatorSignature, { held: true });
            observer.send({ start: receipt, reportId });
            assert.deepEqual((await once(observer, 'message'))[0], { held: true });
            assert.equal(db.prepare('select count(*) n from ordinary_check_receipt').get().n, 0);
            assert.equal((await f.send('GET', route)).body.task.status, 'doing');
            assert.equal(f.counters.terminalWrites, 0);
            return;
          }
          assert.equal(typeof approval.operatorSignature, 'string');
        }
        assert.equal((await mark(approval, 'controller')).status, 403);
        assert.equal((await mark(approval, 'runner')).status, 403);
        assert.equal(
          (
            await mark({
              ...approval,
              signature: sign(null, Buffer.from(JSON.stringify(approval.scope)), controller.privateKey).toString(
                'base64',
              ),
            })
          ).status,
          409,
        );
        assert.equal((await mark({ ...approval, scope: { ...approval.scope, invocation: randomUUID() } })).status, 409);
        if (['report-race', 'lease-race', 'check-race'].includes(scenario)) {
          if (scenario === 'report-race')
            assert.equal(
              (await f.send('POST', route + '/notes', { kind: 'report', text: 'Новый результат' })).status,
              201,
            );
          else if (scenario === 'lease-race') {
            // Только временная SQLite. Имитируем чужую аренду даже без изменения rev.
            const foreign = randomUUID();
            const write = () =>
              db
                .prepare('update tasks set claim_id=?,claim_expires_at=?,claim_ttl=60000 where id=? and rev=?')
                .run(foreign, Date.now() + 60000, a.devId, receipt.committedRev);
            if (assertLeaseRejectedOrWritten(db, write))
              await simulateLegacyWrite(db, () => assert.equal(write().changes, 1));
            assert.equal(db.prepare('select claim_id from tasks where id=?').get(a.devId).claim_id, foreign);
          } else
            assert.equal(
              (await f.send('POST', route + '/checks', { add: ['Другая проверка'] }, 'operator')).status,
              200,
            );
          assert.equal((await mark()).status, 409);
          assert.equal(db.prepare('select count(*) as n from checks where done=1').get().n, 0);
          assert.equal((await f.send('GET', route)).body.task.status, 'doing');
          assert.equal(f.counters.terminalWrites, 0);
          observer.send({ start: receipt, reportId });
          assert.deepEqual((await once(observer, 'message'))[0], { held: true });
          return;
        }
        if (scenario === 'success') {
          f.faults.checkReply = true;
          await assert.rejects(mark(), /fetch failed/);
          f.restart();
        } else assert.equal((await mark()).status, 200);
        const savedCheck = db
          .prepare('select payload,signature,operator from ordinary_check_receipt where claim=? and invocation=?')
          .get(receipt.claimIdentity, invocation);
        assert.equal(savedCheck.operator, 'operator-fixture');
        assert.equal(savedCheck.payload, JSON.stringify(approval.scope));
        assert.equal(Buffer.from(savedCheck.signature).toString('base64'), approval.signature);
        assert.equal(db.prepare('select done from checks where task_id=? and num=1').get(a.devId).done, 1);
        assert.equal((await mark()).status, 409);
        if (tamper) await writeFile(artifact, '{}');
      }

      assert.equal(await publisher.publishSnapshot(), true);
      publisher.store.close();
      assert.equal(f.counters.snapshots, 2);
      const after = (await f.send('GET', 'worker')).body.worker;
      assert.equal(after.current, null);
      assert.deepEqual(after.currentByExecutor, { main: null, freellmapi: null });
      assert.deepEqual(after.waiting, []);
      const [row] = after.history;
      assert.deepEqual(
        [row.queueId, row.number, row.executorId, row.outcome],
        [a.queueId, a.attempt, a.executorId, failed ? 'failed' : 'completed'],
      );
      let reservations = openOrdinaryReservations(store, f.client, scopeOptions);
      assert.deepEqual(reservations.candidates(), [claim]);
      if (scenario === 'lost-quota-link') {
        assert.equal(await reservations.prepare(claim), null);
        store.releaseQuota(quotaRow().id);
        assert.equal(await reservations.prepare(claim), null);
        assert.deepEqual(reservations.pending(), []);
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal((await f.send('GET', route)).body.task.status, 'doing');
        return;
      }
      assert.equal(await reservations.prepare(randomUUID()), null);
      const foreign = openOrdinaryReservations(peer, f.client, { tracker, principal: 'other-controller' });
      assert.deepEqual(foreign.candidates(), []);
      assert.equal(await foreign.prepare(claim), null);
      store.update(task.id, { cancelRequested: true });
      assert.equal(await reservations.prepare(claim), null);
      assert.deepEqual(reservations.pending(), []);
      store.update(task.id, { cancelRequested: false });
      if (scenario === 'success') {
        const changing = openOrdinaryReservations(peer, f.client, {
          ...scopeOptions,
          tracker: {
            async request(...args) {
              const latest = await tracker.request(...args);
              assert.equal(
                (await f.send('POST', route + '/notes', { text: 'Смена состояния после чтения', kind: 'note' })).status,
                201,
              );
              return latest;
            },
          },
        });
        assert.equal(await changing.prepare(claim), null);
        assert.deepEqual(reservations.pending(), []);
        const racing = openOrdinaryReservations(peer, f.client, {
          ...scopeOptions,
          tracker: {
            async request(...args) {
              const latest = await tracker.request(...args);
              store.update(task.id, { cancelRequested: true });
              return latest;
            },
          },
        });
        assert.equal(await racing.prepare(claim), null);
        assert.equal(store.get(task.id).cancelRequested, true);
        store.update(task.id, { cancelRequested: false });
        assert.deepEqual(reservations.pending(), []);
      }
      store.close();
      store = new Store(join(root, 'queue.db'));
      reservations = openOrdinaryReservations(store, f.client, scopeOptions);
      const other = openOrdinaryReservations(peer, f.client, scopeOptions);
      const discovered = reservations.candidates();
      assert.deepEqual(discovered, [claim]);
      if (scenario === 'success') {
        const unsigned = openOrdinaryReservations(peer, f.client, { ...scopeOptions, signingKey: undefined });
        await assert.rejects(unsigned.prepare(claim), /подписи контроллера/);
        assert.deepEqual(unsigned.pending(), []);
        assert.deepEqual(reservations.candidates(), [claim]);
      }
      const unrelated = peer.add(task.project, 'Dev-задача #90123: unrelated');
      class FixtureScheduler extends IsolatedWorker {
        environment() {
          return {};
        }
        dispatchProbe(id) {
          return id === SLOT_NVIDIA ? { model: 'nvidia/' + modelTiers.A[0] } : null;
        }
        selected = [];
        async launch(row, slot) {
          this.selected.push([row.id, slot]);
        }
      }
      let scheduler;
      t.after(() => scheduler?.store.close());
      const restartScheduler = (options, client = f.client) => {
        scheduler?.store.close();
        const current = new FixtureScheduler(
          {
            ...config,
            stateDir: root,
            projects: { [task.project]: project },
            settleMs: 0,
            freellmapiQuotaLimit: 1000000,
          },
          {},
          () => ({ availableMiB: 4096, memoryPsi: 0 }),
          tracker,
        );
        scheduler = current;
        current.collector.unsubscribe();
        current.bindOrdinaryRecovery(client, options);
        return async () => {
          assert.equal(current, scheduler);
          current.selected.length = 0;
          await current.tick();
          assert.deepEqual(current.selected, store.paused() ? [] : [[unrelated.id, SLOT_NVIDIA]]);
          return current.ordinaryRecovery;
        };
      };
      let tick = restartScheduler(scopeOptions);
      store.pause(true);
      assert.equal((await tick()).state, 'held');
      assert.deepEqual(reservations.pending(), []);
      store.pause(false);
      const [prepared, second] =
        scenario === 'success'
          ? await Promise.all([tick(), other.prepare(claim)])
          : [await tick(), await other.prepare(claim)];
      const [record] = reservations.pending();
      assert.equal(prepared.state, 'prepared');
      assert.ok(record);
      assert.deepEqual(second, record);
      assert.deepEqual(reservations.candidates(), []);
      const { binding } = record;
      assert.deepEqual(binding.start, receipt);
      assert.equal(binding.reportId, reportId);
      assert.equal(binding.principal, scopeOptions.principal);
      assert.equal(record.invocation, invocation);
      assert.throws(
        () => store.reserveQuota({ poolId: pool.id, taskId: task.id, attemptId: '1', tokens: 1 }),
        /решение Pack/,
      );
      assert.deepEqual(foreign.pending(), []);
      assert.equal((await foreign.resume(claim)).state, 'held');
      await assert.rejects(foreign.resolve(claim, { cancel: true }), /Нет резервирования/);
      assert.equal(f.counters.terminalWrites, 0);
      assert.deepEqual(await other.prepare(claim), record);
      const intent = terminalIntent(receipt, binding.fence, binding.completionId);
      const retry = () => peer.add(task.project, 'Dev-задача #' + task.devId + ': retry', Date.now(), a.generation + 1);
      assert.throws(retry);
      assert.equal((await other.deliver({ ...intent, attempt: 2 })).state, 'conflict');
      assert.throws(() => peer.update(task.id, { status: 'running' }), /решение Pack/);
      assert.throws(() => peer.db.prepare('delete from tasks where id=?').run(task.id), /решение Pack/);
      assert.throws(() => peer.update(unrelated.id, { devId: task.devId, status: 'running' }), /решение Pack/);
      assert.throws(() => peer.update(unrelated.id, { id: task.id, status: 'running' }), /решение Pack/);
      assert.equal(peer.update(unrelated.id, { status: 'running' }).devId, 90123);
      peer.update(unrelated.id, { status: 'pending' });
      assert.equal(peer.list().filter((row) => row.devId === task.devId).length, 1);
      assert.equal((await other.resolve(receipt.claimIdentity)).state, 'unknown');
      assert.throws(retry);
      assert.ok(record);
      const payload = JSON.stringify({ protocol: 'ocw-ordinary-v1', source: 'controller', record });
      const signature = sign(null, Buffer.from(payload), controller.privateKey);
      assert.throws(() => ledger.append('witness', payload, signature));
      const envelope = { payload, signature: signature.toString('base64') };
      const relayController = (data) => f.client.publishEvidence(binding, 'controller', data);
      assert.equal(
        (
          await f.send(
            'POST',
            route + '/reconciliation-evidence',
            { ...envelope, source: 'controller', claimIdentity: claim },
            'runner',
          )
        ).status,
        403,
      );
      f.faults.statementReply = true;
      assert.equal((await tick()).state, 'unknown');
      const savedStatement = db
        .prepare("select payload,signature from ordinary_evidence where role='controller' and completion=?")
        .get(intent.completionId);
      assert.equal(savedStatement.payload, payload);
      assert.deepEqual(Buffer.from(savedStatement.signature), signature);
      assert.equal(ledger.verify(binding), null);
      f.restart();
      store.close();
      store = new Store(join(root, 'queue.db'));
      tick = restartScheduler({ principal: scopeOptions.principal });
      reservations = openOrdinaryReservations(store, f.client, { ...scopeOptions, signingKey: undefined });
      assert.deepEqual(reservations.pending(), [record]);
      assert.equal((await tick()).state, 'held');
      assert.equal(f.counters.terminalWrites, 0);
      assert.throws(retry);
      if (scenario === 'partial-marked')
        assert.equal((await f.send('POST', route + '/checks', { done: [1] }, 'operator')).status, 200);
      if (scenario === 'failed-report')
        assert.equal((await f.send('POST', route + '/notes', { text, kind: 'report' })).status, 201);
      observer.send(binding);
      if (operator && (failed || partial)) {
        const [request] = await once(observer, 'message');
        assert.equal(request.scope.protocol, 'ordinary-remainder-v1');
        const signed = once(operator, 'message');
        const stopped = once(operator, 'exit');
        operator.send(request);
        const [signature] = await signed;
        assert.equal(typeof signature, 'string');
        assert.deepEqual(await stopped, [0, null]);
        observer.send(signature);
      }
      const [proof] = await once(observer, 'message');
      if (scenario === 'partial-marked' || scenario === 'failed-report') {
        assert.deepEqual(proof, { held: true });
        assert.equal(ledger.verify(binding), null);
        assert.equal(db.prepare("select count(*) n from ordinary_evidence where role='witness'").get().n, 0);
        assert.notEqual((await tick()).state, 'committed');
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal((await f.send('GET', route)).body.task.status, 'doing');
        assert.throws(retry);
        return;
      }
      if (tamper) {
        assert.deepEqual(proof, { held: true });
        assert.equal(ledger.verify(binding), null);
        assert.equal((await reservations.deliver(intent)).state, 'held');
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal((await f.client.deliver(intent)).state, 'conflict');
        assert.equal((await f.send('GET', route)).body.task.status, 'doing');
        return;
      }
      f.faults.statementReply = true;
      await assert.rejects(f.client.publishEvidence(binding, 'witness', proof), /fetch failed/);
      f.restart();
      const confirmation = await f.client.publishEvidence(binding, 'witness', proof);
      assert.equal(confirmation.proof.invocation, invocation);
      assert.equal(ledger.verify(binding).kind, status === 'review' ? 'accepted' : 'releasable');
      await writeFile(artifact, '{}');
      const saved = db
        .prepare("select payload from ordinary_evidence where role='witness' and completion=?")
        .get(intent.completionId);
      assert.deepEqual(JSON.parse(saved.payload).record.artifact, review);
      assert.deepEqual(JSON.parse(saved.payload).record.acceptedCheck, scope);
      if (partial || failed)
        assert.deepEqual(JSON.parse(saved.payload).record.remainder, {
          num: 1,
          criterion,
          reason: failed ? 'local-validation-failed' : 'handoff',
        });
      if (unit) assert.deepEqual(JSON.parse(saved.payload).record.systemd, unit.unitProof.identity);
      if (hosted || scenario === 'opencode') {
        assert.deepEqual(JSON.parse(saved.payload).record.isolation, {
          editorUid: 10483,
          remaining: 0,
          externalNetwork: false,
          modelCalls: 3,
        });
        assert.equal(await readFile(join(project.repo, 'value.js'), 'utf8'), 'uncommitted');
      }
      if (scenario === 'success') {
        for (const corrupt of [
          (reply) => {
            reply.binding.completionId = randomUUID();
          },
          (reply) => {
            reply.proof.invocation = randomUUID();
          },
          (reply) => {
            reply.validUntil = Date.now() - 1;
          },
          (reply) => {
            reply.proof.reportId++;
          },
        ]) {
          const mismatched = openOrdinaryReservations(
            peer,
            {
              ...f.client,
              async publishEvidence(...args) {
                const reply = await f.client.publishEvidence(...args);
                corrupt(reply);
                return reply;
              },
            },
            scopeOptions,
          );
          assert.equal((await mismatched.resume(claim)).state, 'held');
          assert.equal(f.counters.terminalWrites, 0);
        }
      }
      if (scenario === 'cancel-during-evidence') {
        const race = openOrdinaryReservations(
          peer,
          {
            ...f.client,
            async publishEvidence(...args) {
              const reply = await f.client.publishEvidence(...args);
              assert.equal((await reservations.resolve(claim, { cancel: true })).state, stopping);
              return reply;
            },
          },
          scopeOptions,
        );
        assert.equal((await race.resume(claim)).state, stopping);
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal((await f.send('GET', route)).body.task.status, 'doing');
        return;
      }
      if (scenario === 'crash-before-send') {
        peer.db.exec('BEGIN IMMEDIATE');
        try {
          await assert.rejects(other.resume(receipt.claimIdentity), /отдельной транзакции/);
          await assert.rejects(other.deliver(intent), /отдельной транзакции/);
          await assert.rejects(other.resolve(receipt.claimIdentity, { cancel: true }), /отдельной транзакции/);
        } finally {
          peer.db.exec('ROLLBACK');
        }
        const child = fork(
          new URL('./ordinary-crash-before-send.mjs', import.meta.url),
          [join(root, 'queue.db'), receipt.claimIdentity],
          { env: {} },
        );
        const finished = once(child, 'exit');
        const [request] = await once(child, 'message');
        assert.deepEqual(request, envelope);
        child.send(await relayController(request));
        assert.deepEqual(await finished, [73, null]);
        assert.equal((await other.resume(receipt.claimIdentity)).state, 'unknown');
        assert.equal(f.counters.terminalWrites, 0);
        assert.throws(retry);
        assert.equal((await reservations.resolve(receipt.claimIdentity, { cancel: true })).state, stopping);
        assert.equal((await other.resume(receipt.claimIdentity)).state, stopping);
        assert.equal((await f.send('GET', route)).body.task.status, 'doing');
        return;
      }
      if (scenario === 'new-claim') {
        const gate = f.pauseTerminal();
        const pending = reservations.deliver(intent);
        await gate.arrived;
        assert.equal((await other.resume(receipt.claimIdentity)).state, 'unknown');
        assert.equal(f.counters.terminalWrites, 1);
        let next;
        try {
          const before = db.prepare('select * from tasks where id=?').get(a.devId);
          const response = await f.send('POST', route + '/requeue', {}, 'operator');
          const guarded = hasLegacyReservationGuard(db);
          assert.equal(response.status, guarded ? 409 : 200);
          if (guarded) assert.equal(response.body.error, 'Запуск уже зарезервирован или не подтверждён');
          if (guarded) assert.deepEqual(db.prepare('select * from tasks where id=?').get(a.devId), before);
          // Продолжаем реальную гонку со сменённым назначением на обеих версиях Pack.
          next = guarded ? await simulateLegacyWrite(db, () => f.queue(a)) : await f.queue(a, { prepared: response });
          assert.ok(next.generation > a.generation);
          assert.notEqual((await f.client.startExclusive(next, 'feat/new', randomUUID(), () => true)).state, 'started');
        } finally {
          gate.release();
        }
        assert.equal((await pending).state, 'held');
        const current = (await f.send('GET', route)).body.task;
        assert.equal(current.status, 'queued');
        assert.throws(() => ledger.confirmStopped(binding));
        assert.equal((await reservations.resolve(receipt.claimIdentity, { cancel: true })).state, stopping);
        assert.notEqual((await f.client.startExclusive(next, 'feat/new', randomUUID(), () => true)).state, 'started');
        assert.throws(retry);
        ledger.confirmStopped(binding);
        assert.equal((await reservations.resume(claim)).state, detailed ? 'stopped' : 'unknown');
        if (!detailed) {
          assert.throws(retry);
          return;
        }
        assert.equal((await f.client.startExclusive(next, 'feat/new', randomUUID(), () => true)).state, 'started');
        return;
      }
      if (scenario === 'cancel-in-flight') {
        const gate = f.pauseTerminal();
        const pending = reservations.deliver(intent);
        await gate.arrived;
        try {
          assert.equal((await reservations.resolve(receipt.claimIdentity, { cancel: true })).state, stopping);
          assert.throws(() => store.update(task.id, { cancelRequested: true }), /решение Pack/);
        } finally {
          gate.release();
        }
        assert.equal((await pending).state, 'conflict');
        f.restart();
        assert.equal((await reservations.deliver(intent)).state, 'held');
        assert.equal(f.counters.terminalWrites, 1);
        assert.equal((await f.send('GET', route)).body.task.status, 'doing');
        return;
      }
      if (scenario === 'cancelled') {
        const disconnected = openOrdinaryReservations(
          peer,
          {
            ...f.client,
            revoke: async () => ({ state: 'unknown' }),
          },
          scopeOptions,
        );
        assert.equal((await disconnected.resolve(receipt.claimIdentity, { cancel: true })).state, 'unknown');
        assert.throws(retry);
        store.close();
        store = new Store(join(root, 'queue.db'));
        reservations = openOrdinaryReservations(store, f.client, scopeOptions);
        assert.equal(await reservations.prepare(claim), null);
        assert.equal((await reservations.deliver(intent)).state, 'held');
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal((await reservations.resume(receipt.claimIdentity)).state, 'unknown');
        assert.throws(() => store.update(task.id, { cancelRequested: true }), /решение Pack/);
        f.restart();
        assert.equal((await reservations.deliver(intent)).state, 'held');
        assert.equal(f.counters.terminalWrites, 0);
        assert.equal((await f.send('GET', route)).body.task.status, 'doing');
        return;
      }
      assert.deepEqual(terminalIntent(receipt, intent.fence, intent.completionId), intent);
      f.restart();
      if (scenario === 'success') {
        const pauseDuringPublish = restartScheduler(
          { principal: scopeOptions.principal },
          {
            ...f.client,
            async publishEvidence(...args) {
              const reply = await f.client.publishEvidence(...args);
              peer.pause(true);
              return reply;
            },
          },
        );
        assert.equal((await pauseDuringPublish()).state, 'held');
        assert.equal(store.paused(), true);
        assert.equal(f.counters.terminalWrites, 0);
        assert.deepEqual(reservations.pending(), [record]);
        peer.pause(false);
        tick = restartScheduler({ principal: scopeOptions.principal });
      }
      f.faults.terminalReply = true;
      f.faults.receiptOffline = true;
      assert.equal((await tick()).state, 'unknown');
      f.restart();
      store.close();
      store = new Store(join(root, 'queue.db'));
      assert.equal(store.attemptResult(task.id, 1).outcome, failed ? 'failed' : 'completed');
      reservations = openOrdinaryReservations(store, f.client, { principal: scopeOptions.principal });
      assert.deepEqual(reservations.pending(), [record]);
      tick = restartScheduler({ principal: scopeOptions.principal });
      assert.equal((await tick()).state, 'unknown');
      assert.equal(f.counters.terminalWrites, 1);
      assert.throws(retry);
      f.faults.receiptOffline = false;
      const final = scenario === 'success' ? await reservations.resolve(claim, { cancel: true }) : await tick();
      assert.equal((await f.client.revoke(receipt)).state, 'committed');
      assert.equal((await tick()).state, 'idle');
      assert.equal(final.state, 'committed');
      assert.equal(final.receipt.status, status);
      assert.deepEqual(await reservations.resolve(receipt.claimIdentity), final);
      assert.deepEqual(other.pending(), []);
      assert.equal(await other.prepare(claim), null);
      assert.ok(retry());
      assert.deepEqual(await other.resume(receipt.claimIdentity), final);
      assert.equal(f.counters.starts, 1);
      assert.equal(f.counters.terminalWrites, 1);
      assert.equal(store.attemptRelease(task.id, 1)?.ready, failed ? undefined : false);
      assert.equal((await f.send('GET', 'tasks/' + task.devId)).body.task.status, status);
    },
  );

if (!hosted && !systemd && !process.env.OCW_ORDINARY_DISPOSABLE) {
  test('Одноразовый вход runner отклоняет чужую попытку и повтор до вызова Pack', async (t) => {
    const task = { id: randomUUID(), devId: 7, project: 'fixture', queueGeneration: 2 };
    const attempt = { executorId: 'freellmapi', ordinaryAdmission: { trackerRev: 3 } };
    const profile = { profile: LOCAL_CODE_PROFILE };
    const tracker = {
      request: async () => ({
        task: {
          id: 7,
          project: task.project,
          queueGeneration: 2,
          status: 'queued',
          workerMayTake: true,
          title: 'fixture',
          rev: 3,
        },
      }),
    };
    let calls = 0;
    const sockets = await mkdtemp('/tmp/ocw-start-');
    t.after(() => rm(sockets, { recursive: true, force: true }));
    const g = await runnerAdmission({
      socketPath: join(sockets, 'start.sock'),
      tracker,
      task,
      attempt,
      profile,
      begin: () => {
        calls++;
        throw Error('Запрещено');
      },
    });
    t.after(() => g.close());
    const route = g.url + '/dev/tasks/7';
    const headers = { Authorization: 'Bearer ' + g.token };
    assert.equal((await fetch(route)).status, 403);
    assert.equal((await fetch(g.url + '/dev/tasks/8', { headers })).status, 409);
    assert.equal((await fetch(route, { headers })).status, 200);
    const rejected = assert.rejects(g.accepted, { name: 'AssertionError' });
    const body = {
      by: 'OCWorker',
      executorAdmission: true,
      note: 'Изолированное выполнение кода без публикации.',
      queueClaim: {
        id: randomUUID(),
        generation: 2,
        admission: { devId: 7, project: 'fixture', rev: 3, executorId: attempt.executorId, profileId: profile.profile },
      },
    };
    assert.equal((await fetch(route + '/start', { headers, method: 'POST', body: JSON.stringify(body) })).status, 409);
    await rejected;
    await g.checkReplay();
    assert.equal(calls, 0);
  });
  test('Одна квитанция при двух независимых клиентах разрешает ровно один запуск', async (t) => {
    const f = await fixture(t, {
      exclusiveLaunch: true,
      orderedControl: true,
      admission: () => ({ id: randomUUID(), profileId: LOCAL_CODE_PROFILE }),
    });
    const expected = await f.queue();
    const invocation = randomUUID();
    const other = createTerminalReconciliation({
      enabled: true,
      orderedControl: true,
      exclusiveLaunch: true,
      send: f.send,
    });
    const admissions = [];
    const remember = (receipt) => {
      admissions.push(receipt);
      return true;
    };
    f.faults.startReply = true;
    const results = await Promise.all(
      [f.client, other].map((client) => client.startExclusive(expected, 'feat/shared', invocation, remember)),
    );
    assert.deepEqual(results.map((x) => x.state).sort(), ['held', 'started']);
    assert.equal(admissions.length, 2);
    assert.deepEqual(admissions[0], admissions[1]);
    assert.equal((await other.startExclusive(expected, 'feat/shared', randomUUID(), remember)).state, 'held');
    assert.equal(
      (
        await f.send(
          'POST',
          'tasks/' + expected.devId + '/reconcile-launch',
          { claimIdentity: expected.claimIdentity, invocation },
          'runner',
        )
      ).status,
      403,
    );
  });
  test('Потерянный ответ разрешения не восстанавливает право исполнения после перезапуска', async (t) => {
    const f = await fixture(t, {
      exclusiveLaunch: true,
      orderedControl: true,
      admission: () => ({ id: randomUUID(), profileId: LOCAL_CODE_PROFILE }),
    });
    const expected = await f.queue();
    const invocation = randomUUID();
    f.faults.launchReply = true;
    let receipt;
    const result = await f.client.startExclusive(expected, 'feat/lost', invocation, (r) => {
      receipt = r;
      return true;
    });
    assert.equal(result.state, 'unknown');
    f.restart();
    assert.deepEqual(await f.client.readStart(expected), receipt);
    assert.equal((await f.client.startExclusive(expected, 'feat/lost', invocation, () => true)).state, 'held');
    assert.equal(
      (await f.client.revoke(receipt, invocation)).state,
      (await f.client.negotiate(true)) === 'v3' ? 'stop-pending' : 'unknown',
    );
    const before = (await f.send('GET', 'tasks/' + expected.devId)).body.task;
    const response = await f.send('POST', 'tasks/' + expected.devId + '/requeue', {}, 'operator');
    if (process.env.OCW_EXPECT_LEGACY_RESERVATION !== undefined)
      assert.equal(response.status, process.env.OCW_EXPECT_LEGACY_RESERVATION === '1' ? 409 : 200);
    if (response.status === 409) {
      assert.equal(response.body.error, 'Запуск уже зарезервирован или не подтверждён');
      assert.deepEqual((await f.send('GET', 'tasks/' + expected.devId)).body.task, before);
      assert.notEqual(
        (
          await f.client.startExclusive(
            { ...expected, claimIdentity: randomUUID() },
            'feat/later',
            randomUUID(),
            () => true,
          )
        ).state,
        'started',
      );
      return;
    }
    assert.equal(response.status, 200);
    const next = await f.queue(expected, { prepared: response });
    assert.notEqual((await f.client.startExclusive(next, 'feat/later', randomUUID(), () => true)).state, 'started');
  });
  test('Другой профиль или исполнитель не расходует прежнюю квитанцию', async (t) => {
    const f = await fixture(t, {
      exclusiveLaunch: true,
      orderedControl: true,
      admission: () => ({ id: randomUUID(), profileId: LOCAL_CODE_PROFILE }),
    });
    const expected = await f.queue();
    const invocation = randomUUID();
    assert.equal((await f.client.startExclusive(expected, 'feat/exact', invocation, () => false)).state, 'held');
    const offline = createTerminalReconciliation({
      enabled: true,
      orderedControl: true,
      exclusiveLaunch: true,
      send: () => assert.fail('Недопустимый сетевой запрос'),
    });
    for (const delta of [{ executorId: 'main' }, { profileId: 'other' }, { executorId: 'main', profileId: 'other' }]) {
      const attempt = { ...expected, ...delta };
      assert.equal((await offline.startExclusive(attempt, 'feat/exact', invocation, () => true)).state, 'rejected');
      assert.equal((await f.client.startExclusive(attempt, 'feat/exact', invocation, () => true)).state, 'rejected');
    }
    assert.equal(f.counters.starts, 1);
    assert.equal((await f.client.startExclusive(expected, 'feat/exact', invocation, () => true)).state, 'started');
  });
  test('Для пары свидетельств требуется явная поддержка даже на v3', async (t) => {
    const f = await fixture(t, { orderedControl: true, exclusiveLaunch: true });
    const client = createTerminalReconciliation({
      enabled: true,
      orderedControl: true,
      exclusiveLaunch: true,
      signedEvidence: true,
      send: f.send,
    });
    const start = { ...(await f.queue()), executorId: 'freellmapi', profileId: LOCAL_CODE_PROFILE };
    assert.equal((await client.startExclusive(start, 'feat/old', randomUUID(), () => true)).state, 'disabled');
    assert.equal(f.counters.starts, 0);
  });
  test('Обычный клиент v3 не начинает работу на прежнем протоколе', async (t) => {
    const f = await fixture(t, { orderedControl: true });
    const client = createTerminalReconciliation({
      enabled: true,
      orderedControl: true,
      exclusiveLaunch: true,
      send: f.send,
    });
    assert.equal(
      (
        await client.startExclusive(
          { ...(await f.queue()), executorId: 'freellmapi', profileId: LOCAL_CODE_PROFILE },
          'feat/old',
          randomUUID(),
          () => true,
        )
      ).state,
      'disabled',
    );
    assert.equal(f.counters.starts, 0);
  });
}
