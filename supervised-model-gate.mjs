import { openAICompatibleEndpoints } from './src/providers/index.mjs';
import { ENGINEERING_PROFILE, validSybilRoute } from './src/common/index.mjs';
import { readRegistration, registrationContext } from './supervised-registration.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import {
  boundedCallBudget,
  boundedCallLimits,
  boundedCallBudgetEncoding,
  ENGINEERING_CALL_DURATION_MS,
} from './bounded-call-budget.mjs';
import { boundedUnitExecutionConfig } from './bounded-model-profile.mjs';
import { quotaJournal } from './quota-journal.mjs';
import { createQuotaRelay, protectedInferenceRetry } from './quota-opencode.mjs';
import { publishProtectedSocket } from './protected-socket-publication.mjs';
import { dispatchScopeHash, loadDispatchEnrollment } from './supervised-broker.mjs';
const deny = () => {
  throw Error('Канал модели удержан');
};
const digest = (value) => createHash('sha256').update(value).digest();
const hex = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const safe = (x) => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(x);

// База создаётся один раз при зачислении. Запуск после сбоя никогда не создаёт отсутствующую базу.
function gateIdentity({ scopeHash, descriptor, policy, sessionHash, credential }) {
  const { boundedExecutorProvider: provider } = boundedUnitExecutionConfig(descriptor, 'http://127.0.0.1:1');
  const model = descriptor.model.slice(provider.length + 1);
  if (
    !hex(scopeHash) ||
    !hex(sessionHash) ||
    typeof credential !== 'string' ||
    !/^[!-~]{16,512}$/.test(credential) ||
    digest(credential).toString('hex') === sessionHash ||
    descriptor.transport !== 'opencode' ||
    policy?.executorId !== descriptor.executorId ||
    policy.model !== descriptor.model ||
    policy.transport !== descriptor.transport ||
    !Number.isSafeInteger(policy.expiresAt) ||
    policy.expiresAt <= Date.now() ||
    policy.reserveTokens !== 15000 ||
    policy.ok !== true ||
    !hex(policy.scopeDigest)
  )
    deny();
  const free = provider === 'freellmapi',
    sybil = provider === 'sybil';
  if (
    sybil
      ? policy.budgetBasis !== 'owner-sybil-free' ||
        !validSybilRoute(policy.providerRoute, descriptor.executorId) ||
        policy.providerRoute.model !== descriptor.model ||
        policy.expiresAt > policy.providerRoute.freeUntil ||
        Date.now() >= policy.providerRoute.freeUntil
      : free
        ? policy.budgetBasis !== 'owner-task-budget'
        : policy.budgetBasis !== 'owner-unlimited'
  )
    deny();
  const identity = JSON.stringify([
    scopeHash,
    descriptor.executorId,
    provider,
    model,
    descriptor.transport,
    policy.scopeDigest,
    policy.expiresAt,
    policy.budgetBasis,
    sessionHash,
    digest(credential).toString('hex'),
    ...(sybil ? [policy.providerRoute] : []),
  ]);
  return { identity, model, provider, free, sybil };
}

const durationFor = (descriptor) =>
  descriptor.profileId === ENGINEERING_PROFILE ? ENGINEERING_CALL_DURATION_MS : boundedCallLimits.durationMs;

function routeBinding(route, model) {
  if (
    route?.profile !== model ||
    route.freeOnly !== true ||
    route.fallback !== false ||
    route.retries !== 0 ||
    ![route.provider, route.model, route.keyRecord].every(safe) ||
    !['groq', 'cloudflare', 'ovh', 'openrouter', 'unorouter'].includes(route.provider) ||
    !Number.isSafeInteger(route.expiresAt) ||
    route.expiresAt <= Date.now()
  )
    deny();
  return JSON.stringify([route.provider, route.model, route.keyRecord]);
}

export function enrollModelGate(db, options, route) {
  const { identity, model, free } = gateIdentity(options);
  const binding = free ? routeBinding(route, model) : null;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare("select 1 from sqlite_master where type='table'").get()) deny();
    db.exec('CREATE TABLE model_gate(id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT NOT NULL,route TEXT)');
    db.prepare('INSERT INTO model_gate VALUES(1,?,?)').run(identity, binding);
    boundedCallBudget(db, model, Date.now, {
      deferUntilVerifiedDispatch: true,
      durationMs: durationFor(options.descriptor),
    });
    quotaJournal(db);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function modelGateRelay(options) {
  const { db, scopeHash, sessionHash, credential, verifyLive, verifyRoute, env = {}, policy, accountGate } = options;
  const { identity, model, provider, free, sybil } = gateIdentity(options);
  if (
    typeof verifyLive !== 'function' ||
    (free && typeof verifyRoute !== 'function') ||
    (sybil && (!accountGate || typeof accountGate.reserve !== 'function' || typeof accountGate.throttle !== 'function'))
  )
    deny();
  if (!db.prepare('select 1 from bounded_call_budget where id=1').get()) deny();
  const pinned = db.prepare('select identity from model_gate where id=1').get();
  if (pinned?.identity !== identity) deny();
  const budget = boundedCallBudget(db, model, Date.now, {
    deferUntilVerifiedDispatch: true,
    durationMs: durationFor(options.descriptor),
  });
  const absoluteDeadline = () => Math.min(policy.expiresAt, sybil ? policy.providerRoute.freeUntil : Infinity);
  const currentDeadline = () => Math.min(budget.deadline || absoluteDeadline(), absoluteDeadline());
  const baseURL = free
    ? 'http://127.0.0.1:3001/v1'
    : sybil
      ? 'https://api.hub.sybil.com/v1'
      : 'https://integrate.api.nvidia.com/v1';
  const target = new URL(openAICompatibleEndpoints(baseURL, { allowLoopback: free }).chat);
  const gate = {
    // Bound body read while the per-attempt model clock is still unarmed.
    preflightDeadline: () => Math.min(currentDeadline(), Date.now() + budget.durationMs),
    ...(options.descriptor.profileId === ENGINEERING_PROFILE && !free && { networkRetry: protectedInferenceRetry }),
    authorization: 'Bearer ' + credential,
    beforeDispatch() {
      if (budget.deadline <= 0 || Date.now() >= currentDeadline() || verifyLive(scopeHash) !== true) deny();
      if (sybil) accountGate.reserve(scopeHash, policy.providerRoute.freeUntil);
    },
    ...(sybil && {
      response(r) {
        if (r.statusCode === 429) accountGate.throttle(scopeHash, r.headers['retry-after']);
      },
    }),
    authenticated(req) {
      const tokens = req.headersDistinct.authorization;
      return (
        tokens?.length === 1 &&
        tokens[0].startsWith('Bearer ') &&
        timingSafeEqual(digest(tokens[0].slice(7)), Buffer.from(sessionHash, 'hex'))
      );
    },
    allow(bytes) {
      if (Date.now() >= currentDeadline() || verifyLive(scopeHash) !== true) return false;
      let body;
      try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch {
        return false;
      }
      if (
        !body ||
        body.model !== model ||
        !Array.isArray(body.messages) ||
        Object.keys(body).some(
          (k) =>
            ![
              'model',
              'messages',
              'tools',
              'tool_choice',
              'stream',
              'stream_options',
              'max_tokens',
              'max_completion_tokens',
              'temperature',
              'top_p',
              'stop',
              'seed',
              'presence_penalty',
              'frequency_penalty',
              'n',
              'best_of',
              'parallel_tool_calls',
            ].includes(k),
        )
      )
        return false;
      if (!free) return budget.armVerifiedDispatch(absoluteDeadline());
      try {
        const route = verifyRoute(scopeHash);
        return db.prepare('select route from model_gate where id=1').get()?.route === routeBinding(route, model)
          ? budget.armVerifiedDispatch(Math.min(absoluteDeadline(), route.expiresAt))
          : false;
      } catch {
        return false;
      }
    },
  };
  return createQuotaRelay({ target, provider, prefix: '/v1', env, journal: quotaJournal(db), budget, gate });
}

export async function publishModelGate(id, { runnerGid, ...options }) {
  const { root, enrollment } = loadDispatchEnrollment(id);
  const scopeHash = dispatchScopeHash(enrollment);
  const uid = process.getuid();
  if (
    !uid ||
    [enrollment.controllerUid, enrollment.runnerUid, enrollment.witnessUid].includes(uid) ||
    [enrollment.supervisorControlGid, enrollment.witnessReadGid].includes(runnerGid) ||
    enrollment.request.executorId !== options.descriptor.executorId ||
    enrollment.request.profileId !== options.descriptor.profileId ||
    enrollment.admission.expiresAt < options.policy.expiresAt
  )
    deny();
  const { spec } = registrationContext(id);
  if (
    spec.scopeDigest !== options.policy.scopeDigest ||
    spec.gateUid !== uid ||
    spec.documents.runnerGid !== runnerGid ||
    !isDeepStrictEqual(spec.descriptor, options.descriptor)
  )
    deny();
  const directory = join(root, 'model-private');
  const path = join(directory, 'calls.db');
  let identity;
  function validateDirectory() {
    if (dispatchScopeHash(loadDispatchEnrollment(id).enrollment) !== scopeHash) deny();
    const dir = lstatSync(directory),
      file = lstatSync(path);
    const current = [dir.dev, dir.ino, file.dev, file.ino];
    if (identity && !isDeepStrictEqual(identity, current)) deny();
    identity = current;
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const side = lstatSync(path + suffix, { throwIfNoEntry: false });
      if (side && (!side.isFile() || side.uid !== uid || side.nlink !== 1 || (side.mode & 0o7077) !== 0)) deny();
    }
    if (
      !dir.isDirectory() ||
      dir.uid !== uid ||
      (dir.mode & 0o7777) !== 0o700 ||
      !file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== uid ||
      (file.mode & 0o7777) !== 0o600
    )
      deny();
  }
  validateDirectory();
  const db = new DatabaseSync(path);
  let relay;
  try {
    validateDirectory();
    relay = modelGateRelay({
      ...options,
      db,
      scopeHash,
      verifyLive: () => {
        try {
          validateDirectory();
          const { record, spec: registered } = readRegistration(id);
          return (
            record.scopeHash === scopeHash &&
            isDeepStrictEqual(spec, registered) &&
            options.verifyLive(scopeHash, record) === true
          );
        } catch {
          return false;
        }
      },
    });
    await publishProtectedSocket(relay.server, join(root, 'model/model.sock'), {
      uid,
      gid: runnerGid,
      validateDirectory,
    });
    const close = async () => {
      await relay.close();
      db.close();
    };
    close.assertReady = () => {
      validateDirectory();
      const saved = db
        .prepare('select calls,output_reserved,expires_at,limits_json from bounded_call_budget where id=1')
        .get();
      if (
        !saved ||
        saved.calls !== 0 ||
        saved.output_reserved !== 0 ||
        options.policy.expiresAt <= Date.now() ||
        !Number.isSafeInteger(saved.expires_at) ||
        saved.expires_at < 0 ||
        (saved.expires_at === 0 &&
          ![boundedCallBudgetEncoding(true), boundedCallBudgetEncoding(true, durationFor(options.descriptor))].includes(
            saved.limits_json,
          )) ||
        (saved.expires_at !== 0 && saved.expires_at <= Date.now())
      )
        deny();
      if (
        options.policy.budgetBasis === 'owner-sybil-free' &&
        options.accountGate.ready(scopeHash, options.policy.providerRoute.freeUntil) !== true
      )
        deny();
      if (
        options.policy.budgetBasis === 'owner-task-budget' &&
        db.prepare('select route from model_gate where id=1').get()?.route !==
          routeBinding(options.verifyRoute(scopeHash), options.descriptor.model.slice('freellmapi/'.length))
      )
        deny();
    };
    return close;
  } catch (e) {
    await relay?.close();
    db.close();
    throw e;
  }
}
