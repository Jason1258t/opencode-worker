import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import createGateway from './gateway.mjs';
import { validateManifest } from './manifest.mjs';
import { isCompatible } from './registry.mjs';
import { run } from './adapters/agentarena.mjs';

const manifest = JSON.parse(fs.readFileSync(new URL('./cases/agentarena/manifest.json', import.meta.url), 'utf8'));
const demo = manifest.tests[0];

test('манифест переносим и не активируется до реальной приёмки', async () => {
  assert.deepEqual(validateManifest(manifest), { ok: true, errors: [] });
  assert.equal(
    isCompatible(manifest, { model: { role: 'assistant', capabilities: ['text', 'reasoning'] } }).compatible,
    false,
  );
  assert.equal(path.isAbsolute(demo.input.repoPath), false);
  assert.equal(path.isAbsolute(demo.input.taskPackPath), false);
  await assert.rejects(run({ ...demo.input, agents: ['not-part-of-demo'] }), /поставляемый demo-кейс/);
});

test('benchmark gateway видит результат demo-fixture без окружения оператора', { timeout: 15000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-agentarena-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const cli = path.join(temp, 'dist', 'index.js');
  fs.mkdirSync(path.dirname(cli));
  fs.writeFileSync(
    path.join(temp, 'package.json'),
    JSON.stringify({ type: 'module', name: '@agentarena/cli', version: '0.2.1', bin: { agentarena: 'dist/index.js' } }),
  );
  fs.writeFileSync(
    cli,
    `import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
assert.deepEqual(process.argv.slice(2),['run','--repo','.','--task','taskpack.yaml','--agents','demo-fast,demo-thorough']);
assert.ok(fs.existsSync('src/math.js'));
assert.ok(fs.existsSync('.git'));
assert.ok(fs.existsSync('taskpack.yaml'));
assert.notEqual(process.env.HOME,process.cwd());
assert.equal(path.dirname(process.env.HOME),path.dirname(process.cwd()));
assert.equal(process.env.NONSECRET_TEST_SENTINEL,undefined);
assert.equal(process.env.OPENAI_API_KEY,undefined);
assert.equal(process.env.AGENTARENA_BIN,undefined);
fs.mkdirSync('.agentarena/runs/demo-1',{recursive:true});
fs.writeFileSync('.agentarena/runs/demo-1/summary.json',JSON.stringify({results:[
  {agentId:'demo-fast',compositeScore:66.8,judgeResults:[{success:false},{success:false}]},
  {agentId:'demo-thorough',compositeScore:66.8,judgeResults:[{success:false},{success:false}]},
]}));
process.exitCode=1;`,
  );

  const keep = {};
  const values = { AGENTARENA_BIN: cli, OPENAI_API_KEY: 'synthetic-only', NONSECRET_TEST_SENTINEL: 'must-not-inherit' };
  for (const [k, v] of Object.entries(values)) {
    keep[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(keep)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const gate = createGateway({ runsDir: path.join(temp, 'runs') });
  const queued = gate.run({ testId: demo.id, adapter: demo.adapter, input: demo.input, config: { timeoutMs: 10000 } });
  assert.equal(queued.ok, true);
  let progress;
  for (let i = 0; i < 200; i++) {
    progress = gate.status({ runId: queued.runId });
    if (progress.status !== 'running') break;
    await sleep(50);
  }
  const result = gate.result({ runId: queued.runId });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(result.score, 66.8);
  assert.match(result.output, /demo-fast: score=66.8; judges=0\/2/);
  assert.match(result.output, /demo-thorough: score=66.8; judges=0\/2/);
});

test('без штатно заданного CLI демонстрация не запускается', async () => {
  const configured = process.env.AGENTARENA_BIN;
  delete process.env.AGENTARENA_BIN;
  try {
    await assert.rejects(run(demo.input), /абсолютный AGENTARENA_BIN/);
  } finally {
    if (configured !== undefined) process.env.AGENTARENA_BIN = configured;
  }
});
