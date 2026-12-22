import { createOrdinaryTaskServiceReconciliation, createTaskServiceLauncher } from '../task-service-reconciliation.mjs';
// Run only against a paired isolated checkout, never a deployment:
// OCW_PACK_DEV_MODULE=/absolute/server/pack-server/lib/dev.mjs node --test this-file
import { TfcPlansTracker } from '../tracker-tfc-plans.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  createTerminalReconciliation,
  openTerminalReconciliationOutbox,
  terminalIntent,
} from '../terminal-reconciliation.mjs';

const modulePath = process.env.OCW_PACK_DEV_MODULE;
if (!modulePath || !path.isAbsolute(modulePath)) throw new Error('Provide an absolute disposable Pack dev.mjs');
const { openDev } = await import(pathToFileURL(modulePath));
const identities = {
  controller: { via: 'key', role: 'worker', name: 'ocworker', id: 'controller-uid-fixture' },
  launcher: { via: 'key', role: 'worker', name: 'ocworker', id: 'launcher-fixture' },
  runner: { via: 'key', role: 'worker', name: 'ocworker', id: 'runner-uid-fixture' },
  operator: { via: 'key', role: 'admin', name: 'operator', id: 'operator-fixture' },
};

export async function fixture(
  t,
  { enabled = true, orderedControl = false, native = false, evidence, admission, exclusiveLaunch = false } = {},
) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tfc-1048-paired-'));
  const packPath = path.join(evidence?.shared ?? temp, 'pack');
  const dbPath = path.join(temp, 'completion.db');
  const authority = new Map();
  const taskV3 = process.env.OCW_TEST_TASK_V3 === '1' && evidence?.keys && exclusiveLaunch;
  const admissions = new Map();
  const phases = [];
  let startingRequest;
  const options = enabled
    ? {
        ...(taskV3 && {
          admissionPrincipal: identities.controller.id,
          verifyAdmissionExclusion: (binding) => {
            const { start, stateVersion, phase, invocation } = binding;
            const source = phase === 'start' ? startingRequest : admissions.get(start.claimIdentity);
            if (
              stateVersion !== 1 ||
              source?.queueId !== start.queueId ||
              source.claimIdentity !== start.claimIdentity ||
              source.generation !== start.generation ||
              source.attempt !== start.attempt
            )
              return false;
            if (!phase) return true;
            if (!['start', 'consume'].includes(phase) || source.invocation !== invocation) return false;
            phases.push(phase);
            return { binding, exclusive: true, validUntil: Date.now() + 5000 };
          },
        }),
        ordinaryLaunchControl: exclusiveLaunch,
        authorizeReconciliationController: (who) => who.id === identities.controller.id,
        ...(orderedControl && { authorizeReconciliationControl: (who) => who.id === identities.controller.id }),
        ordinaryEvidenceKeys: evidence?.keys,
        verifyReconciliationAuthority: evidence?.keys
          ? undefined
          : ({ principal, start, completionId, fence, reportId }) => {
              const expected = authority.get(completionId);
              if (
                principal !== identities.controller.id ||
                expected?.devId !== start.devId ||
                expected?.claimIdentity !== start.claimIdentity ||
                expected?.queueId !== start.queueId ||
                expected?.generation !== start.generation ||
                expected?.attempt !== start.attempt ||
                expected?.baseRev !== start.committedRev ||
                expected?.fence !== fence ||
                expected?.reportId !== reportId
              )
                return null;
              return expected.proof;
            },
      }
    : {};
  let pack = openDev(packPath, options);
  evidence?.open(packPath);
  if (native) {
    // Match the existing fixed native runner admission. This is a new disposable database.
    const seed = new DatabaseSync(path.join(packPath, 'dev.db'));
    try {
      seed.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('tasks',71000)").run();
    } finally {
      seed.close();
    }
  }
  let outbox = openTerminalReconciliationOutbox(dbPath);
  const counters = { starts: 0, terminalWrites: 0, snapshots: 0 };
  const faults = {
    startReply: false,
    terminalReply: false,
    receiptOffline: false,
    versionedStartGone: false,
    revokeReply: false,
    terminalBarrier: null,
  };
  function pauseTerminal() {
    let entered, release;
    const arrived = new Promise((resolve) => {
      entered = resolve;
    });
    const pause = new Promise((resolve) => {
      release = resolve;
    });
    faults.terminalBarrier = { entered, pause };
    return { arrived, release };
  }

  const credentials = Object.fromEntries(Object.keys(identities).map((role) => [role, randomUUID()]));
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    const role = Object.keys(credentials).find((name) => credentials[name] === token);
    const who = Object.hasOwn(identities, role) ? identities[role] : null;
    const parts = url.pathname.split('/').slice(2);
    // Изолированный адаптер маршрутов. Не заменяет проверку с настоящим сервером OCW.
    if (url.pathname.startsWith('/tasks/')) {
      assert.equal(req.headers['task-service-version'], 'v1');
      if (parts[0] === 'reconciliation-capability') parts.unshift('worker');
      else {
        const ref = decodeURIComponent(parts[0]);
        assert.match(ref, /^tfc:pack\/pack:[1-9]\d*$/);
        parts.splice(0, 1, 'tasks', ref.split(':').at(-1));
      }
    }
    function finish(status, data) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    }
    try {
      if (!who) return finish(401, {});
      if (req.method === 'PUT' && parts[0] === 'worker') counters.snapshots++;
      let content = '';
      for await (const chunk of req) content += chunk;
      if (
        req.method === 'POST' &&
        ['reconcile-start-exclusive', 'reconcile-start-ordered', 'reconcile-start', 'start'].includes(parts[2])
      )
        counters.starts++;
      if (faults.versionedStartGone && parts[2]?.startsWith('reconcile-start')) return finish(404, {});
      if (req.method === 'POST' && parts[2]?.startsWith('reconcile-attempt')) {
        counters.terminalWrites++;
        const barrier = faults.terminalBarrier;
        if (barrier) {
          faults.terminalBarrier = null;
          barrier.entered();
          await barrier.pause;
        }
      }
      if (faults.receiptOffline && parts[2] === 'reconcile-receipt') return finish(503, {});
      const body = content && JSON.parse(content);
      if (url.pathname.startsWith('/tasks/') && parts[0] === 'tasks') {
        const op = parts[2];
        const apiVersion = 'task-service/v1';
        if (!op) {
          const [code, { task }] = await pack.route('GET', parts, url.searchParams, null, who);
          return finish(code, {
            ...task,
            apiVersion,
            id: 'tfc:pack/pack:' + parts[1],
            _externalDevId: task.id,
            state: task.status,
          });
        }
        if (['start', 'start-receipt', 'inspect-start', 'reconcile-launch'].includes(op)) {
          assert.equal(role, op === 'inspect-start' ? 'controller' : 'launcher');
          const { claimIdentity, invocation } = body;
          assert.ok(invocation);
          if (op === 'start-receipt' && faults.admissionOffline) return finish(503, {});
          const starting = op === 'start';
          if (!starting) assert.deepEqual(admissions.get(claimIdentity), body);
          else startingRequest = body;
          const [code, data] = await pack.route(
            'POST',
            ['tasks', parts[1], starting ? 'start-admitted' : 'admitted-receipt'],
            url.searchParams,
            starting ? { ...body, stateVersion: 1, expiresAt: Date.now() + 14000 } : body,
            identities.controller,
          );
          if (starting) startingRequest = undefined;
          if (code !== 200) return finish(code, data);
          if (starting) {
            admissions.set(claimIdentity, body);
            if (faults.startReply) {
              faults.startReply = false;
              res.destroy();
              return;
            }
          }
          if (op === 'reconcile-launch') {
            await faults.beforeConsume?.();
            const [status, grant] = await pack.route(
              'POST',
              parts,
              url.searchParams,
              { claimIdentity, invocation, stateVersion: 1, expiresAt: Date.now() + 14000 },
              identities.controller,
            );
            if (status === 200) await faults.afterConsume?.();
            if (status === 200 && faults.launchReply) {
              faults.launchReply = false;
              res.destroy();
              return;
            }
            return finish(status, { ...data, ...grant, apiVersion });
          }
          return finish(code, { ...data, apiVersion, ...(op === 'inspect-start' && { recoveryOnly: true }) });
        }
      }
      const [status, payload] = await pack.route(req.method, parts, url.searchParams, body, who);
      if (status === 200 && parts[2] === 'reconciliation-check' && faults.checkReply) {
        faults.checkReply = false;
        res.destroy();
        return;
      }
      if (status === 200 && parts[2] === 'reconciliation-evidence' && faults.statementReply) {
        faults.statementReply = false;
        res.destroy();
        return;
      }
      if (status === 200 && parts[2] === 'reconcile-launch' && faults.launchReply) {
        faults.launchReply = false;
        res.destroy();
        return;
      }
      if (status === 200 && parts[2]?.startsWith('reconcile-start') && faults.startReply) {
        faults.startReply = false;
        res.destroy();
        return;
      }
      if (status === 200 && parts[2]?.startsWith('reconcile-attempt') && faults.terminalReply) {
        faults.terminalReply = false;
        res.destroy();
        return;
      }
      if (status === 200 && parts[2] === 'reconciliation-revoke' && faults.revokeReply) {
        faults.revokeReply = false;
        res.destroy();
        return;
      }
      finish(status, payload);
    } catch (e) {
      finish(e.status ?? 500, { error: e.message });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    outbox.close();
    evidence?.close();
    pack.close();
    await rm(temp, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/dev/`;
  const send = async (method, endpoint, body, who = 'controller') => {
    const r = await fetch(base + endpoint, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(native ? 8_000 : 2500),
      headers: {
        Authorization: `Bearer ${credentials[who]}`,
        'Content-Type': 'application/json',
        ...(native && { Connection: 'close' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    }).catch((cause) => {
      if (!native) throw cause;
      const route = endpoint.split('?')[0]; // Never emit headers or bodies.
      throw new Error(`Fixture ${method} ${route} failed`, { cause });
    });
    return { status: r.status, body: await r.json() };
  };
  const client = taskV3
    ? createOrdinaryTaskServiceReconciliation({
        url: new URL(base).origin,
        token: credentials.controller,
        launch: createTaskServiceLauncher({
          url: new URL(base).origin,
          token: credentials.launcher,
          project: 'isolated-testing',
        }),
        project: 'isolated-testing',
        refPrefix: 'tfc:pack/pack:',
      })
    : createTerminalReconciliation({
        enabled: true,
        orderedControl,
        exclusiveLaunch,
        signedEvidence: Boolean(evidence?.keys),
        send,
      });
  const idle = () => send('PUT', 'worker', { waiting: [], currentByExecutor: { main: null, freellmapi: null } });
  async function queue(previous = null, { deferSnapshot = false, prepared } = {}) {
    const t =
      prepared ??
      (previous
        ? await send('POST', `tasks/${previous.devId}/requeue`, {}, 'operator')
        : await send(
            'POST',
            'tasks',
            {
              title: 'fixture only',
              project: native ? 'fixture-site' : 'isolated-testing',
              status: 'queued',
              checklist: [evidence?.criterion ?? 'Verify checkout evidence'],
            },
            'operator',
          ));
    assert.equal(t.status, previous ? 200 : 201);
    let { task } = t.body;
    if (native && task.id === 71002) {
      // The pinned fixture is generation 2; simulate one return to todo, then requeue via the public fixture route.
      assert.equal((await send('PATCH', `tasks/${task.id}`, { status: 'todo' }, 'operator')).status, 200);
      const again = await send('POST', `tasks/${task.id}/requeue`, {}, 'operator');
      assert.equal(again.status, 200);
      task = again.body.task;
    }
    const start = {
      devId: task.id,
      queueId: randomUUID(),
      generation: task.queueGeneration,
      attempt: 1,
      project: task.project,
      claimIdentity: randomUUID(),
      holder: 'ocworker',
      baseRev: task.rev,
      executorId: 'main',
      profileId: 'ordinary-fixture',
    };
    if (admission) {
      const taskRow = admission(task);
      start.queueId = taskRow.id;
      start.executorId = 'freellmapi';
      start.profileId = taskRow.profileId;
    }
    if (deferSnapshot) return start;
    const published = await send('PUT', 'worker', {
      currentByExecutor: {
        [start.executorId]: {
          devId: task.id,
          queueId: start.queueId,
          queueGeneration: start.generation,
          project: start.project,
          trackerRev: start.baseRev,
          executorId: start.executorId,
          executionProfileId: start.profileId,
          ...(exclusiveLaunch ? { attempt: { number: start.attempt } } : {}),
        },
        [start.executorId === 'main' ? 'freellmapi' : 'main']: null,
      },
      waiting: [],
    });
    assert.equal(published.status, 200);
    return start;
  }
  async function complete(startReceipt, { effectVerified = !native } = {}) {
    assert.equal(effectVerified, true);
    const id = startReceipt.devId;
    assert.equal((await send('POST', `tasks/${id}/checks`, { done: [1] }, 'operator')).status, 200);
    const reported = await send('POST', `tasks/${id}/notes`, { text: 'synthetic accepted report', kind: 'report' });
    assert.equal(reported.status, 201);
    const reportId = reported.body.notes.find((n) => n.kind === 'report').id;
    const fence = await client.readFence(startReceipt);
    const intent = terminalIntent(startReceipt, fence);
    authority.set(intent.completionId, {
      ...intent,
      reportId,
      proof: { kind: 'accepted', safeTerminal: true, noCompetingClaim: true, deliverySatisfied: true, reportId },
    });
    assert.equal((await idle()).status, 200);
    return { intent, reportId };
  }
  return {
    send,
    phases,
    tracker: () =>
      new TfcPlansTracker({
        enabled: true,
        url: new URL(base).origin,
        token: credentials.controller,
        agentName: 'OCWorker',
      }),
    client,
    queue,
    complete: async (...args) => (await complete(...args)).intent,
    completeWithEffect: complete,
    bindCompletion(old, next) {
      assert.equal(native, true);
      assert.ok(authority.has(old));
      assert.equal(authority.has(next), false);
      authority.set(next, authority.get(old));
      authority.delete(old);
    },
    counters,
    faults,
    pauseTerminal,
    expireAuthority() {
      const fixtureDb = new DatabaseSync(path.join(packPath, 'dev.db'));
      try {
        fixtureDb.prepare('update worker_reconcile_control set expires_at=1').run();
      } finally {
        fixtureDb.close();
      }
    },
    get outbox() {
      return outbox;
    },
    downgrade() {
      pack.close();
      pack = openDev(packPath, { ...options, authorizeReconciliationControl: undefined });
    },
    restart() {
      pack.close();
      outbox.close();
      evidence?.close();
      pack = openDev(packPath, { ...options, ordinaryCheckPolicy: evidence?.policy });
      evidence?.open(packPath);
      outbox = openTerminalReconciliationOutbox(dbPath);
    },
  };
}
