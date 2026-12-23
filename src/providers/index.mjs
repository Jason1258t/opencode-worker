const ID = /^[a-z][a-z0-9-]{0,62}$/;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const bad = (message) => {
  throw Error('Gateway registry: ' + message);
};
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const validId = (v) => typeof v === 'string' && ID.test(v);
const validLabel = (v) => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= 120;
const validateRows = (rows, label, check) => {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 1024) bad(label);
  const seen = new Set();
  for (const row of rows) {
    if (!validId(row?.id) || !validLabel(row.label) || seen.has(row.id)) bad(label);
    seen.add(row.id);
    check(row);
  }
  return seen;
};

/** A trusted configuration value only: the returned URL never derives from a request. */
export function openAICompatibleEndpoints(baseURL, { allowLoopback = false } = {}) {
  let base;
  try {
    base = new URL(baseURL);
  } catch {
    bad('endpoint');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if (
    typeof baseURL !== 'string' ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !(base.protocol === 'https:' || (allowLoopback && loopback && base.protocol === 'http:')) ||
    !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*\/?$/.test(base.pathname)
  )
    bad('endpoint');
  const prefix = base.href.replace(/\/+$/, '');
  return Object.freeze({ chat: prefix + '/chat/completions', catalog: prefix + '/models' });
}

/** V1 is an inventory/policy proposal, never a dispatch grant or proof of free quota. */
export function validateGatewayRegistry(value) {
  if (
    !exact(value, ['schema', 'revision', 'gateways', 'providers', 'models', 'executors']) ||
    value.schema !== 1 ||
    !positive(value.revision)
  )
    bad('schema');
  const gateways = validateRows(value.gateways, 'gateways', (g) => {
    if (
      !exact(g, ['id', 'label', 'protocol', 'baseURL', 'secretRef', 'networkProfile']) ||
      g.protocol !== 'openai-chat-v1' ||
      !validId(g.secretRef) ||
      !validId(g.networkProfile)
    )
      bad('gateway');
    openAICompatibleEndpoints(g.baseURL);
  });
  const providers = validateRows(value.providers, 'providers', (p) => {
    if (
      !exact(p, ['id', 'label', 'gatewayId', 'parentProviderId']) ||
      !gateways.has(p.gatewayId) ||
      (p.parentProviderId !== null && !validId(p.parentProviderId))
    )
      bad('provider');
  });
  for (const provider of value.providers) {
    const seen = new Set([provider.id]);
    let cursor = provider;
    while (cursor.parentProviderId !== null) {
      if (!providers.has(cursor.parentProviderId) || seen.has(cursor.parentProviderId)) bad('provider hierarchy');
      seen.add(cursor.parentProviderId);
      cursor = value.providers.find((p) => p.id === cursor.parentProviderId);
      if (cursor.gatewayId !== provider.gatewayId) bad('provider hierarchy gateway');
    }
  }
  const modelIds = validateRows(value.models, 'models', (m) => {
    if (
      !exact(m, ['id', 'label', 'providerId', 'upstreamModel', 'tier', 'freeUntil', 'taskTokenLimit']) ||
      !providers.has(m.providerId) ||
      typeof m.upstreamModel !== 'string' ||
      !MODEL.test(m.upstreamModel) ||
      !['S', 'A', 'B', 'C'].includes(m.tier) ||
      !positive(m.freeUntil) ||
      !positive(m.taskTokenLimit) ||
      m.taskTokenLimit > 15000
    )
      bad('model');
  });
  const identities = new Set();
  for (const m of value.models) {
    const identity = JSON.stringify([m.providerId, m.upstreamModel]);
    if (identities.has(identity)) bad('duplicate model identity');
    identities.add(identity);
  }
  validateRows(value.executors, 'executors', (e) => {
    if (
      !exact(e, ['id', 'label', 'enabled', 'modelIds']) ||
      typeof e.enabled !== 'boolean' ||
      !Array.isArray(e.modelIds) ||
      e.modelIds.length < 1 ||
      new Set(e.modelIds).size !== e.modelIds.length ||
      e.modelIds.some((id) => !modelIds.has(id))
    )
      bad('executor');
  });
  return structuredClone(value);
}

/** Resolve one configured eligible route; callers must separately check catalog, policy and lease. */
export function configuredModelRoute(registry, executorId, modelId, now) {
  const validated = validateGatewayRegistry(registry);
  const executor = validated.executors.find((e) => e.id === executorId && e.enabled);
  const model = validated.models.find((m) => m.id === modelId);
  if (!positive(now) || !executor?.modelIds.includes(modelId) || !model || now >= model.freeUntil)
    bad('route unavailable');
  const provider = validated.providers.find((p) => p.id === model.providerId);
  const gateway = validated.gateways.find((g) => g.id === provider.gatewayId);
  return {
    revision: validated.revision,
    executorId,
    gatewayId: gateway.id,
    providerId: provider.id,
    modelId,
    upstreamModel: model.upstreamModel,
    tier: model.tier,
    freeUntil: model.freeUntil,
    taskTokenLimit: model.taskTokenLimit,
    secretRef: gateway.secretRef,
    networkProfile: gateway.networkProfile,
    ...openAICompatibleEndpoints(gateway.baseURL),
  };
}
