// #1048 isolated controller adapter. Not invoked by either ordinary runner or production scheduler.
import { createHash, randomUUID } from 'node:crypto';
import { ENGINEERING_EVIDENCE_BYTES, ENGINEERING_EVIDENCE_PAYLOAD_BYTES } from './src/common/index.mjs';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HEX = /^[0-9a-f]{64}$/;
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const uuid = (v) => typeof v === 'string' && UUID.test(v);
const result = (state, fields = {}) => ({ state, ...fields });
const RECONCILE_KEYS = ['attempt', 'baseRev', 'claimIdentity', 'completionId', 'fence', 'generation', 'queueId'];
const intentDigest = (x) =>
  createHash('sha256')
    .update(JSON.stringify([x.devId, ...RECONCILE_KEYS.map((k) => x[k])]))
    .digest('hex');

function startReceipt(body, expected) {
  const x = body?.startReceipt;
  if (
    x?.schema !== 1 ||
    x.state !== 'current' ||
    x.devId !== expected.devId ||
    x.queueId !== expected.queueId ||
    x.generation !== expected.generation ||
    x.attempt !== expected.attempt ||
    (expected.branch !== undefined && body.task?.branch !== expected.branch) ||
    x.project !== expected.project ||
    x.claimIdentity !== expected.claimIdentity ||
    x.holder !== expected.holder ||
    !positive(x.committedRev) ||
    (expected.baseRev !== undefined && x.committedRev !== expected.baseRev + 1)
  )
    return null;
  return {
    schema: 1,
    state: 'current',
    devId: x.devId,
    queueId: x.queueId,
    generation: x.generation,
    attempt: x.attempt,
    project: x.project,
    claimIdentity: x.claimIdentity,
    holder: x.holder,
    committedRev: x.committedRev,
  };
}
function terminalReceipt(body, expected) {
  const x = body?.receipt;
  if (
    x?.schema !== 1 ||
    x.devId !== expected.devId ||
    x.completionId !== expected.completionId ||
    x.intentDigest !== intentDigest(expected) ||
    x.committedRev !== expected.baseRev + 1 ||
    !['review', 'todo'].includes(x.status) ||
    !positive(x.recordedAt)
  )
    return null;
  return {
    schema: 1,
    devId: x.devId,
    completionId: x.completionId,
    intentDigest: x.intentDigest,
    committedRev: x.committedRev,
    status: x.status,
    recordedAt: x.recordedAt,
  };
}

export function validateTerminalReconciliationReceipt(receipt, intent) {
  return validIntent(intent) ? terminalReceipt({ receipt }, intent) : null;
}

export function createTerminalReconciliation({
  enabled = false,
  orderedControl = false,
  exclusiveLaunch = false,
  signedEvidence = false,
  engineeringEvidence = false,
  send,
}) {
  // send is dedicated controller-only transport, must return raw HTTP {status,body} and never append "by".
  // It owns credential custody, timeout validation, target origin, TLS and redirect rejection.
  if (!enabled) return null;
  if (typeof send !== 'function') throw new TypeError('Dedicated reconciliation transport required');
  const get = (path) => send('GET', path);
  const post = (path, body) => send('POST', path, body);
  if (signedEvidence && !exclusiveLaunch) throw new TypeError('Для публикации нужен запуск v3');
  if (exclusiveLaunch && !orderedControl) throw new TypeError('Нужен упорядоченный протокол');
  const supported = exclusiveLaunch ? 'v3' : orderedControl ? 'v2' : 'v1';
  const suffix = orderedControl ? '-ordered' : '';
  function controlState(body, invocation) {
    const x = body?.control;
    if (x?.state === 'armed' && uuid(x.completionId) && positive(x.expiresAt))
      return { state: 'armed', completionId: x.completionId, expiresAt: x.expiresAt };
    if (exclusiveLaunch && ['revoked', 'stop-pending', 'stopped'].includes(x?.state)) {
      const expected = { revoked: 'unused', 'stop-pending': 'consumed', stopped: 'stopped' }[x.state];
      if (
        !invocation ||
        x.terminal !== 'revoked' ||
        x.launch?.state !== expected ||
        x.launch.claimIdentity !== invocation.claimIdentity ||
        x.launch.invocation !== invocation.invocation
      )
        return result('unknown');
      return { state: x.state, terminal: 'revoked', launch: { ...x.launch } };
    }
    if (['revoked', 'expired', 'committed'].includes(x?.state)) return result(x.state);
    return result('unknown');
  }
  async function readControl({ devId, claimIdentity }, invocation) {
    try {
      const r = await get(`tasks/${devId}/reconciliation-control?claimIdentity=${claimIdentity}`);
      return r.status === 200 ? controlState(r.body, invocation) : result('unknown');
    } catch {
      return result('unknown');
    }
  }
  async function mutateControl(binding, action, body, invocation) {
    let r;
    try {
      r = await post(`tasks/${binding.devId}/reconciliation-${action}`, body);
    } catch {
      /* Read back the exact server guard after an uncertain transition. */
    }
    if (r?.status === 200) return controlState(r.body, invocation);
    const current = await readControl(binding, invocation);
    if (['committed', 'revoked', 'expired', 'stop-pending', 'stopped'].includes(current.state)) return current;
    if (r?.status === 409) return result('conflict');
    if ([400, 401, 403, 404].includes(r?.status)) return result('held');
    return current;
  }
  async function revoke(receipt, invocation, readOnly = false) {
    if (!startReceipt({ startReceipt: receipt }, receipt)) throw new TypeError('Invalid exact stop authority');
    const { claimIdentity, queueId, generation, attempt, committedRev } = receipt;
    const scope =
      exclusiveLaunch && uuid(invocation) && (await negotiate(true)) === 'v3' ? { claimIdentity, invocation } : null;
    const r = readOnly
      ? await readControl(receipt, scope)
      : await mutateControl(
          receipt,
          'revoke',
          {
            claimIdentity,
            queueId,
            generation,
            attempt,
            baseRev: committedRev,
          },
          scope,
        );
    // "armed" and expiry are not acknowledgements of a durable revocation.
    return ['revoked', 'committed', 'stop-pending', 'stopped'].includes(r.state) ? r : result('unknown');
  }

  async function negotiate(requireOutcome = false, requireStop = false) {
    try {
      const r = await get('worker/reconciliation-capability');
      const c = r.body?.reconciliation;
      if (
        r.status === 200 &&
        c?.exactStartReceipt === true &&
        (!requireOutcome || c.revokeOutcome === 'terminal-launch-v1') &&
        (!requireStop || c.stopEvidence === 'revoked-pair-v1') &&
        (!signedEvidence || c.evidence === 'signed-pair-v1') &&
        c?.terminalReceipt === true &&
        (exclusiveLaunch
          ? c.version === 3 && c.controlFence === 'server-cas-v1' && c.launchFence === 'consume-once-v1'
          : orderedControl
            ? c.version === 2 && c.controlFence === 'server-cas-v1'
            : c.version === 1)
      )
        return supported;
      return [200, 403, 404].includes(r.status) ? 'unsupported' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }
  async function sendEvidence(binding, source, { payload, signature }, stopInvocation) {
    const { start } = binding;
    if (
      !['controller', 'witness'].includes(source) ||
      !startReceipt({ startReceipt: start }, start) ||
      typeof payload !== 'string' ||
      Buffer.byteLength(payload) >
        (engineeringEvidence && source === 'witness' ? ENGINEERING_EVIDENCE_PAYLOAD_BYTES : 16384) ||
      typeof signature !== 'string' ||
      signature.length !== 88
    )
      throw new TypeError('Некорректное свидетельство');
    const message = JSON.parse(payload);
    if (
      message.protocol !== 'ocw-ordinary-v1' ||
      message.source !== source ||
      !isDeepStrictEqual(message.record?.binding, binding)
    )
      throw new TypeError('Свидетельство другой попытки');
    const stop = stopInvocation !== null;
    if (stop && (!uuid(stopInvocation) || message.record.invocation !== stopInvocation))
      throw Error('Другая остановка');
    const request = { claimIdentity: start.claimIdentity, source, payload, signature };
    if (
      engineeringEvidence &&
      source === 'witness' &&
      Buffer.byteLength(JSON.stringify(request)) > ENGINEERING_EVIDENCE_BYTES
    )
      throw new TypeError('Некорректное свидетельство');
    if ((await negotiate(stop, stop)) !== supported) throw Error('Публикация не подтверждена');
    const r = await post(
      'tasks/' + start.devId + (stop ? '/reconciliation-stop-evidence' : '/reconciliation-evidence'),
      request,
    );
    if (stop) {
      const state = r.body?.stop?.state;
      if (
        r.status !== 200 ||
        !['evidence-pending', 'stopped'].includes(state) ||
        !isDeepStrictEqual(r.body.stop, { state, claimIdentity: start.claimIdentity, invocation: stopInvocation })
      )
        throw Error('Нет подтверждения записи остановки');
      return { state };
    }
    if (r.status !== 200 || !isDeepStrictEqual(r.body?.binding, binding))
      throw Error('Нет подтверждения записи свидетельства');
    return r.body;
  }
  async function readStart(expected) {
    try {
      const r = await get(`tasks/${expected.devId}/start-receipt?claimIdentity=${expected.claimIdentity}`);
      return r.status === 200 ? startReceipt(r.body, expected) : null;
    } catch {
      return null;
    }
  }
  async function startExact(expected, branch, invocation) {
    if (
      !positive(expected?.devId) ||
      !uuid(expected.queueId) ||
      !positive(expected.generation) ||
      !positive(expected.attempt) ||
      !uuid(expected.claimIdentity) ||
      typeof expected.project !== 'string' ||
      expected.project.length === 0 ||
      expected.holder !== 'ocworker' ||
      !positive(expected.baseRev) ||
      !['main', 'freellmapi'].includes(expected.executorId) ||
      typeof expected.profileId !== 'string' ||
      !/^[a-z][a-z0-9-]{0,47}$/.test(expected.profileId)
    )
      throw new TypeError('Invalid exact ordinary start');
    if ((await negotiate()) !== supported) return result('disabled');
    // Call once. Never infer a new start from a lost reply or from a new ordinary read.
    let response;
    try {
      response = await post(`tasks/${expected.devId}/reconcile-start${exclusiveLaunch ? '-exclusive' : suffix}`, {
        branch,
        ...(exclusiveLaunch ? { invocation } : {}),
        baseRev: expected.baseRev,
        executorId: expected.executorId,
        profileId: expected.profileId,
        queueClaim: {
          id: expected.queueId,
          generation: expected.generation,
          attempt: expected.attempt,
          claimIdentity: expected.claimIdentity,
        },
      });
    } catch {
      /* Probe exact receipt after lost reply. */
    }
    if (response && [400, 401, 403, 404].includes(response.status)) return result('rejected');
    const receipt = await readStart({ ...expected, branch });
    if (receipt) return result('started', { receipt });
    return result(response?.status === 409 ? 'conflict' : 'unknown');
  }
  // Чтение квитанции запуска позволяет узнать владельца, но не разрешает исполнение.
  async function startExclusive(expected, branch, invocation, saveAdmission) {
    if (!uuid(invocation) || typeof saveAdmission !== 'function') throw new TypeError('Нет привязки запуска');
    // В квитанции первого шага нет профиля и исполнителя. v3 допускает только этот маршрут.
    const assignment = Object.freeze({ ...expected });
    if (
      assignment.executorId !== 'freellmapi' ||
      assignment.profileId !== 'ordinary-local-code-v1' ||
      typeof branch !== 'string' ||
      !branch.trim() ||
      branch !== branch.trim()
    )
      return result('rejected');
    const accepted = await startExact(assignment, branch, invocation);
    if (accepted.state !== 'started') return accepted;
    const { receipt } = accepted;
    if (saveAdmission(Object.freeze(receipt)) !== true) return result('held');
    const claimIdentity = receipt.claimIdentity;
    try {
      const response = await post(`tasks/${receipt.devId}/reconcile-launch`, { claimIdentity, invocation });
      if (
        response.status === 200 &&
        response.body?.launch?.claimIdentity === claimIdentity &&
        response.body.launch.invocation === invocation
      )
        return accepted;
      if ([400, 401, 403, 404, 409].includes(response.status)) return result('held');
    } catch {
      /* Потеря ответа не даёт разрешения. */
    }
    return result('unknown');
  }
  async function readFence(receipt) {
    if (!startReceipt({ startReceipt: receipt }, receipt)) throw new TypeError('Invalid exact start receipt');
    try {
      const r = await get(`tasks/${receipt.devId}/reconciliation-fence?claimIdentity=${receipt.claimIdentity}`);
      return r.status === 200 && typeof r.body?.fence === 'string' && HEX.test(r.body.fence) ? r.body.fence : null;
    } catch {
      return null;
    }
  }
  async function readCommitted(intent) {
    try {
      const r = await get(`tasks/${intent.devId}/reconcile-receipt?completionId=${intent.completionId}`);
      return r.status === 200 ? terminalReceipt(r.body, intent) : null;
    } catch {
      return null;
    }
  }
  async function deliver(intent) {
    if (!validIntent(intent)) throw new TypeError('Invalid reconciliation intent');
    // Read first on resume, including after server state and the card itself have changed.
    const committed = await readCommitted(intent);
    if (committed) return result('committed', { receipt: committed });
    if ((await negotiate()) !== supported) return result('unknown');
    const { devId, ...body } = intent;
    if (orderedControl) {
      const armed = await mutateControl(intent, 'arm', body);
      if (armed.state === 'committed') {
        const receipt = await readCommitted(intent);
        return receipt ? result('committed', { receipt }) : result('unknown');
      }
      if (armed.state !== 'armed' || armed.completionId !== intent.completionId)
        return result(armed.state === 'unknown' ? 'unknown' : 'held');
    }
    let r;
    try {
      r = await post(`tasks/${devId}/reconcile-attempt${suffix}`, body);
    } catch {
      /* Uncertain write. Check durable receipt, never retry blindly inside this call. */
    }
    if (r?.status === 200) {
      const receipt = terminalReceipt(r.body, intent);
      if (receipt) return result('committed', { receipt });
    }
    const receipt = await readCommitted(intent);
    if (receipt) return result('committed', { receipt });
    return result(
      r?.status === 409
        ? 'conflict'
        : r?.status === 404
          ? 'held'
          : [400, 401, 403].includes(r?.status)
            ? 'rejected'
            : 'unknown',
    );
  }
  return {
    negotiate,
    ...(signedEvidence
      ? {
          publishEvidence: (binding, source, envelope) => sendEvidence(binding, source, envelope, null),
          publishStopEvidence: (binding, source, envelope, invocation) => {
            if (!uuid(invocation)) throw Error('Не указан запуск');
            return sendEvidence(binding, source, envelope, invocation);
          },
        }
      : {}),
    ...(exclusiveLaunch ? { startExclusive } : { startExact }),
    readStart,
    readFence,
    readReceipt: readCommitted,
    deliver,
    ...(orderedControl && { revoke }),
  };
}

const INTENT_KEYS = 'attempt,baseRev,claimIdentity,completionId,devId,fence,generation,queueId';
function validIntent(x) {
  return (
    x &&
    Object.keys(x).sort().join(',') === INTENT_KEYS &&
    positive(x.devId) &&
    positive(x.generation) &&
    positive(x.attempt) &&
    positive(x.baseRev) &&
    uuid(x.queueId) &&
    uuid(x.claimIdentity) &&
    uuid(x.completionId) &&
    typeof x.fence === 'string' &&
    HEX.test(x.fence)
  );
}
export function terminalIntent(receipt, fence, completionId = randomUUID()) {
  const intent = {
    devId: receipt.devId,
    queueId: receipt.queueId,
    generation: receipt.generation,
    attempt: receipt.attempt,
    claimIdentity: receipt.claimIdentity,
    baseRev: receipt.committedRev,
    fence,
    completionId,
  };
  if (!validIntent(intent)) throw new TypeError('Invalid reconciliation intent');
  return intent;
}

// The owner must open a dedicated private on-disk database in controller-only storage.
// Nothing here accesses the legacy controller/runner shared DB or installs a job.
export function openTerminalReconciliationOutbox(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`pragma journal_mode=wal;
    create table if not exists completion_intents (
      claim_identity text primary key, completion_id text not null unique, payload text not null, settled text);
    create table if not exists completion_recoveries (claim_identity text primary key, completion_id text not null unique, receipt text not null)`);
  const select = db.prepare('select * from completion_intents where claim_identity=?');
  const append = db.prepare(
    'insert into completion_intents values (?,?,?,NULL) on conflict(claim_identity) do nothing',
  );
  const settle = db.prepare(
    'update completion_intents set settled=? where claim_identity=? and completion_id=? and settled is null',
  );
  function closeIntent(intent, bytes) {
    if (!validIntent(intent)) throw new TypeError('Invalid reconciliation intent');
    const current = select.get(intent.claimIdentity);
    if (
      current?.completion_id !== intent.completionId ||
      !INTENT_KEYS.split(',').every((key) => JSON.parse(current.payload)[key] === intent[key])
    )
      throw new Error('Result is not for the sealed intent');
    settle.run(bytes, intent.claimIdentity, intent.completionId);
    if (select.get(intent.claimIdentity)?.settled !== bytes)
      throw new Error('Intent already settled with another result');
  }
  return {
    enqueue(intent) {
      if (!validIntent(intent)) throw new TypeError('Invalid reconciliation intent');
      const bytes = JSON.stringify(Object.fromEntries(INTENT_KEYS.split(',').map((key) => [key, intent[key]])));
      append.run(intent.claimIdentity, intent.completionId, bytes);
      if (select.get(intent.claimIdentity)?.payload !== bytes)
        throw new Error('Already sealed with another exact intent');
    },
    pending() {
      return db
        .prepare('select payload from completion_intents where settled is null order by rowid')
        .all()
        .map(({ payload }) => JSON.parse(payload));
    },
    settle(intent, receipt) {
      if (!validIntent(intent) || !terminalReceipt({ receipt }, intent))
        throw new TypeError('Invalid terminal receipt');
      closeIntent(intent, JSON.stringify(terminalReceipt({ receipt }, intent)));
    },
    recoverAccepted(intent, receipt) {
      const verified = terminalReceipt({ receipt }, intent);
      if (!validIntent(intent) || verified?.status !== 'review')
        throw new TypeError('Invalid historical accepted receipt');
      const row = select.get(intent.claimIdentity),
        encoded = JSON.stringify(verified);
      if (
        row?.completion_id !== intent.completionId ||
        !INTENT_KEYS.split(',').every((key) => JSON.parse(row.payload)[key] === intent[key])
      )
        throw Error('Recovery is not for original intent');
      const old = row.settled === null ? null : JSON.parse(row.settled);
      if (old && old.state !== 'held' && row.settled !== encoded)
        throw Error('Recovery conflicts with terminal result');
      db.prepare('insert into completion_recoveries values (?,?,?) on conflict(claim_identity) do nothing').run(
        intent.claimIdentity,
        intent.completionId,
        encoded,
      );
      const recovery = db
        .prepare('select * from completion_recoveries where claim_identity=?')
        .get(intent.claimIdentity);
      if (recovery?.completion_id !== intent.completionId || recovery.receipt !== encoded)
        throw Error('Recovery differs from prior receipt');
      if (row.settled === null) settle.run(encoded, intent.claimIdentity, intent.completionId);
    },
    hold(intent, reason) {
      if (!['conflict', 'held', 'rejected', 'attempt-budget-exhausted'].includes(reason))
        throw new TypeError('Invalid reconciliation hold reason');
      closeIntent(intent, JSON.stringify({ state: 'held', reason }));
    },
    close() {
      db.close();
    },
  };
}
