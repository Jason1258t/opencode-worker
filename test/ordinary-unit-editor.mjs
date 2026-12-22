// Фиксированный одноразовый редактор. Команда и пути не поступают от модели.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';

assert.equal(process.platform, 'linux');
assert.match(process.env.INVOCATION_ID ?? '', /^[a-f0-9]{32}$/);
assert.equal(process.argv[2], join(process.cwd(), 'input.json'));
const input = JSON.parse(await readFile('input.json', 'utf8'));
assert.equal(input.profile, 'ordinary-unit-fixture');
for (let i = 0; i < 160; i++) {
  const grant = await readFile('release.json', 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (grant) {
    assert.deepEqual(JSON.parse(grant), { ...input, systemd: process.env.INVOCATION_ID });
    assert.equal(await readFile('edit/value.js', 'utf8'), 'export const value = 1;');
    await writeFile('edit/value.js', 'export const value = 2;');
    await writeFile(
      'result.json',
      JSON.stringify({ ok: true, ordinaryReview: 'ordinary-review.json', systemd: process.env.INVOCATION_ID }),
      { flag: 'wx' },
    );
    break;
  }
  assert.ok(i < 159);
  await delay(50);
}
