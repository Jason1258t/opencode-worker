import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedBridgeURL, boundedUnitExecutionConfig, boundedOpenCodeEnvironment } from '../bounded-model-profile.mjs';

const bridge = 'http://127.0.0.1:32123';
const key = 'synthetic-inference-only-credential';
const fixture = (executorId) => ({
  executorId,
  profileId: 'bounded-docs-review-v1',
  model: executorId === 'main' ? 'nvidia/synthetic/docs' : 'freellmapi/auto:ocw-groq',
  transport: 'opencode',
});
for (const executorId of ['main', 'freellmapi'])
  test(`${executorId}: один existing bridge/model/key и одинаковые read/edit permissions`, () => {
    const descriptor = fixture(executorId),
      before = structuredClone(descriptor);
    const config = boundedUnitExecutionConfig(descriptor, bridge);
    const provider = executorId === 'main' ? 'nvidia' : 'freellmapi';
    assert.deepEqual(descriptor, before);
    assert.equal(config.passiveQuotaJournal, true);
    assert.equal(config.boundedExecutorProvider, provider);
    assert.equal(config.boundedModelBridge, bridge);
    const env = boundedOpenCodeEnvironment({ home: '/synthetic/home', config, key });
    const inline = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(inline.enabled_providers, [provider]);
    assert.deepEqual(Object.keys(inline.provider), [provider]);
    assert.equal(inline.model, descriptor.model);
    assert.equal(inline.small_model, descriptor.model);
    assert.equal(inline.provider[provider].options.baseURL, bridge + '/v1');
    assert.deepEqual(inline.permission, { '*': 'deny', external_directory: 'deny', read: 'allow', edit: 'allow' });
    assert.deepEqual(inline.mcp, {});
    assert.ok(!env.OPENCODE_CONFIG_CONTENT.includes(key));
    assert.equal(env[provider === 'nvidia' ? 'NVIDIA_API_KEY' : 'FREELLMAPI_API_KEY'], key);
    assert.equal(env[provider === 'nvidia' ? 'FREELLMAPI_API_KEY' : 'NVIDIA_API_KEY'], undefined);
    for (const name of [
      'TFC_PACK_TOKEN',
      'OCW_TASK_TOKEN',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'SSH_AUTH_SOCK',
      'HTTP_PROXY',
      'HTTPS_PROXY',
    ])
      assert.equal(env[name], undefined, name);
    assert.equal(env.OPENCODE_DISABLE_MODELS_FETCH, '1');
    assert.equal(env.OPENCODE_DISABLE_AUTOUPDATE, '1');
    assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  });
test('factory не принимает другой executor/profile, общий alias, URL или несовпавший provider', () => {
  for (const change of [
    { executorId: 'other' },
    { profileId: 'ordinary-local-code-v1' },
    { model: 'other/auto:ocw-groq' },
    { model: 'nvidia/' },
    { transport: 'https://other' },
    { command: '/bad' },
  ])
    assert.throws(() => boundedUnitExecutionConfig({ ...fixture('main'), ...change }, bridge));
  assert.throws(() =>
    boundedUnitExecutionConfig({ ...fixture('freellmapi'), model: 'freellmapi/auto:default' }, bridge),
  );
  const config = boundedUnitExecutionConfig(fixture('main'), bridge);
  assert.throws(() =>
    boundedOpenCodeEnvironment({
      home: '/synthetic',
      config: { ...config, boundedExecutorProvider: 'freellmapi' },
      key,
    }),
  );
  for (const url of [
    'https://remote.invalid',
    'http://remote.invalid:80',
    'http://localhost:32123',
    'http://127.0.0.1',
    'http://user:pass@127.0.0.1:32123',
    'http://127.0.0.1:32123/path',
    'http://127.0.0.1:32123/?key=bad',
    'http://127.0.0.1:32123/#fragment',
  ])
    assert.throws(() => boundedBridgeURL(url), url);
});

test('Второй исполнитель получает только NVIDIA при прямом маршруте', () => {
  const config = boundedUnitExecutionConfig({ ...fixture('main'), executorId: 'freellmapi' }, bridge);
  const env = boundedOpenCodeEnvironment({ home: '/tmp/fixture', key: 'test', config });
  assert.equal(config.boundedExecutorId, 'freellmapi');
  assert.equal(env.NVIDIA_API_KEY, 'test');
  assert.equal(env.FREELLMAPI_API_KEY, undefined);
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT).enabled_providers, ['nvidia']);
});
