import test from 'node:test';
import assert from 'node:assert/strict';
import { configuredModelRoute, validateGatewayRegistry, openAICompatibleEndpoints } from '../src/providers/index.mjs';
const now = 1760000000000;
const fixture = () => ({
  schema: 1,
  revision: 1,
  gateways: [
    {
      id: 'existing',
      label: 'NVIDIA',
      protocol: 'openai-chat-v1',
      baseURL: 'https://integrate.api.nvidia.com/v1',
      secretRef: 'nvidia-key',
      networkProfile: 'provider-tunnel',
    },
    {
      id: 'sybil-api',
      label: 'Sybil',
      protocol: 'openai-chat-v1',
      baseURL: 'https://api.hub.sybil.com/v1',
      secretRef: 'sybil-key',
      networkProfile: 'provider-tunnel',
    },
    {
      id: 'new-gateway',
      label: 'Arbitrary router',
      protocol: 'openai-chat-v1',
      baseURL: 'https://router.invalid/api/v1',
      secretRef: 'router-key',
      networkProfile: 'provider-tunnel',
    },
  ],
  providers: [
    { id: 'nvidia', label: 'Computer company', gatewayId: 'existing', parentProviderId: null },
    { id: 'sybil', label: 'Sybil models', gatewayId: 'sybil-api', parentProviderId: null },
    { id: 'nested', label: 'Nested', gatewayId: 'new-gateway', parentProviderId: 'router' },
    { id: 'router', label: 'Router', gatewayId: 'new-gateway', parentProviderId: null },
  ],
  models: [
    {
      id: 'm-one',
      label: 'Same model name',
      providerId: 'nvidia',
      upstreamModel: 'nvidia/example',
      tier: 'A',
      freeUntil: now + 1000,
      taskTokenLimit: 1000,
    },
    {
      id: 'm-two',
      label: 'Other model',
      providerId: 'nvidia',
      upstreamModel: 'nvidia/backup',
      tier: 'A',
      freeUntil: now + 1000,
      taskTokenLimit: 1000,
    },
    {
      id: 'm-sybil',
      label: 'Same model name',
      providerId: 'sybil',
      upstreamModel: 'nvidia/example',
      tier: 'A',
      freeUntil: now + 1000,
      taskTokenLimit: 1000,
    },
    {
      id: 'm-three',
      label: 'Nested model',
      providerId: 'nested',
      upstreamModel: 'org/model',
      tier: 'A',
      freeUntil: now + 1000,
      taskTokenLimit: 1000,
    },
  ],
  executors: [
    { id: 'one', label: 'Worker A', enabled: true, modelIds: ['m-one', 'm-two'] },
    { id: 'two', label: 'Worker B', enabled: true, modelIds: ['m-two', 'm-sybil'] },
    { id: 'three', label: 'Worker C', enabled: true, modelIds: ['m-three'] },
  ],
});
test('arbitrary third executor and nested provider; same provider independent of executor and label', () => {
  const x = fixture();
  const a = configuredModelRoute(x, 'one', 'm-one', now);
  const b = configuredModelRoute(x, 'two', 'm-two', now);
  const c = configuredModelRoute(x, 'three', 'm-three', now);
  assert.equal(a.providerId, b.providerId);
  assert.notEqual(a.executorId, b.executorId);
  assert.notEqual(a.modelId, b.modelId);
  assert.equal(c.chat, 'https://router.invalid/api/v1/chat/completions');
  assert.equal(c.catalog, 'https://router.invalid/api/v1/models');
  assert.equal(c.gatewayId, 'new-gateway');
  assert.equal(c.providerId, 'nested');
  assert.equal(configuredModelRoute(x, 'two', 'm-sybil', now).upstreamModel, a.upstreamModel);
  assert.throws(() => configuredModelRoute(x, 'one', 'm-sybil', now));
  assert.throws(() => configuredModelRoute(x, 'one', 'm-one', now + 1000));
  x.executors[1].enabled = false;
  assert.throws(() => configuredModelRoute(x, 'two', 'm-two', now));
});
test('unknown edges, duplicate identities, cross gateway parents, cycles, raw secrets and untrusted endpoints rejected', () => {
  for (const edit of [
    (x) => (x.providers[0].gatewayId = 'missing'),
    (x) => (x.providers[0].parentProviderId = 'router'),
    (x) => (x.providers[3].parentProviderId = 'nested'),
    (x) => (x.models[1].upstreamModel = x.models[0].upstreamModel),
    (x) => (x.models[1].taskTokenLimit = 15001),
    (x) => (x.gateways[0].apiKey = 'secret'),
    (x) => (x.gateways[0].baseURL = 'http://untrusted.invalid/v1'),
    (x) => (x.gateways[0].baseURL = 'https://user:password@router.invalid/v1'),
    (x) => (x.gateways[0].baseURL = 'https://router.invalid/v1?secret=yes'),
    (x) => (x.executors[0].modelIds = ['missing']),
  ]) {
    const x = fixture();
    edit(x);
    assert.throws(() => validateGatewayRegistry(x));
  }
  assert.equal(
    openAICompatibleEndpoints('http://127.0.0.1:3001/v1', { allowLoopback: true }).chat,
    'http://127.0.0.1:3001/v1/chat/completions',
  );
  assert.throws(() => openAICompatibleEndpoints('http://127.0.0.1:3001/v1'));
});
