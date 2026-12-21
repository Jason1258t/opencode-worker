import test from 'node:test';
import assert from 'node:assert/strict';
import { readProfile, waitForRead } from '../opencode-session.mjs';
const server = { type: 'local', command: ['node', 'scripts/mcp/server-read.mjs'] };
test('Только штатное чтение TFC, без изменения прав и профилей', () => {
  const profile = (project = 'tfc-plans', attempt = {}, env = {}, s = server) => readProfile(project, attempt, env, s);
  const c = JSON.parse(profile());
  assert.deepEqual(Object.keys(c), ['mcp']);
  assert.deepEqual(Object.keys(c.mcp), ['tfc-pack-read']);
  assert.equal(c.mcp['tfc-pack-read'].environment.TFC_CODE_ONLY, '1');
  for (const opt of [{ pilot: true }, { ordinaryAdmission: {} }, { recovery: {} }])
    assert.equal(profile(undefined, opt), null);
  for (const env of [{ OPENCODE_CONFIG_CONTENT: '{}' }, { OCW_READ_CODE_ONLY: '0' }])
    assert.equal(profile(undefined, {}, env), null);
  assert.equal(profile('tfc-addons'), null);
  assert.equal(profile(undefined, {}, {}, { ...server, enabled: false }), null);
});
test('Ждём именно чтение, включая пустой каталог, без вечного ожидания', async () => {
  let count = 0;
  const request = async (path, options) => {
    assert.equal(path, '/api/mcp');
    assert.equal(options.headers['x-opencode-directory'], encodeURIComponent('/tmp/a b'));
    return {
      data: [
        { name: 'other', status: { status: 'connected' } },
        ...(++count === 1
          ? []
          : [{ name: 'tfc-pack-read', status: { status: count === 2 ? 'pending' : 'connected' } }]),
      ],
    };
  };
  assert.ok(await waitForRead(request, '/tmp/a b'));
  assert.equal(count, 3);
  assert.equal(await waitForRead(async () => ({ data: [] }), '/tmp', 30), false);
  assert.equal(
    await waitForRead(async () => {
      throw Error('offline');
    }, '/tmp'),
    false,
  );
});
