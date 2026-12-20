import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isolateProviderEnvironment } from '../config.mjs';

for (const [provider, allowed] of [
  ['nvidia', 'NVIDIA_API_KEY'],
  ['freellmapi', 'FREELLMAPI_API_KEY'],
  ['ollama', 'OLLAMA_API_KEY'],
  ['unknown', null],
]) {
  test(`Изоляция ключей: ${provider} сохраняет только свой ключ`, () => {
    const keys = {
      NVIDIA_API_KEY: 'synthetic-nvidia',
      FREELLMAPI_API_KEY: 'synthetic-freellm',
      OLLAMA_API_KEY: 'synthetic-ollama',
    };
    const result = isolateProviderEnvironment({ ...keys, PATH: '/synthetic/bin' }, {}, provider);
    assert.deepEqual(result, { PATH: '/synthetic/bin', ...(allowed ? { [allowed]: keys[allowed] } : {}) });
    assert.deepEqual(isolateProviderEnvironment({ PATH: '/synthetic/bin' }, {}, provider), { PATH: '/synthetic/bin' });
  });
}
