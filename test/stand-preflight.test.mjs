import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { standPreflight, standFactsText } from '../stand.mjs';

const ready = [
  'Стенд через мост отправителя: worker 0.13.0: готов.',
  'SHA256 выпуска: ' + 'a'.repeat(64) + '.',
  'Пакет SDK отправителя: 0.13.0 (aaaaaaaa).',
].join('\n');
const unavailable = 'Стенд через мост отправителя: worker 0.13.0: НЕДОСТУПЕН.';
const jobs = 'стенд свободен\n' + ready + '\nзаданий нет';

async function probe(t, runtime, queue = jobs) {
  const workflowRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'stand-read-'));
  t.after(() => fs.rmSync(workflowRepo, { recursive: true, force: true }));
  const log = path.join(workflowRepo, 'calls');
  fs.mkdirSync(path.join(workflowRepo, 'scripts'));
  fs.writeFileSync(
    path.join(workflowRepo, 'scripts/mcp-call.mjs'),
    `
 import fs from 'node:fs';
 const log=process.env.LOG;
 const args=process.argv.slice(2);
 const previous=fs.existsSync(log)?fs.readFileSync(log,'utf8'):'';
 fs.appendFileSync(log,JSON.stringify(args)+'\\n');
 const responses=JSON.parse(process.env[args[1]]);
 const response=responses[previous.includes(args[1])?1:0];
 if(response===null){console.error('EAI_AGAIN');process.exit(1)}
 console.log(response);
 `,
  );
  const pair = (value) => JSON.stringify(Array.isArray(value) ? value : [value, value]);
  const result = await standPreflight({
    workflowRepo,
    env: { TFC_STAND_TARGET: 'fixture', LOG: log, stand_runtime: pair(runtime), stand_jobs: pair(queue) },
  });
  const calls = fs
    .readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  for (const args of calls) {
    assert.ok(['stand_runtime', 'stand_jobs'].includes(args[1]));
    assert.deepEqual(args, ['tfc-pack', args[1], '{}', '--timeout', '60']);
  }
  return { result, calls: calls.map((x) => x[1]) };
}

test('отрицательный статус при коде 0 исключает ложную блокировку даже при доступной очереди', async (t) => {
  const { result } = await probe(t, unavailable);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, ['stand_runtime']);
  assert.doesNotMatch(standFactsText(result), /мост отвечает|Самопроверка прошла/);
});
test('пустой ответ и неизвестный формат не подтверждают готовность', async (t) => {
  for (const text of ['', 'возможно готов', 'Runtime очереди: версия неизвестна; проверьте связь с home-server.']) {
    const { result } = await probe(t, text);
    assert.equal(result.ok, false);
  }
});
test('устаревший или недоступный runtime очереди нельзя замаскировать заметкой задания', async (t) => {
  for (const text of [
    unavailable,
    ready.replaceAll('0.13.0', '0.12.0'),
    ready.replace('a'.repeat(64), 'a'.repeat(63) + 'b'),
    ready.split('\n')[0],
    ready.replace('(aaaaaaaa)', '(bbbbbbbb)'),
    'Runtime очереди: ТРЕБУЕТ ОБНОВЛЕНИЯ',
  ]) {
    const { result } = await probe(t, ready, 'стенд свободен\n' + text + '\nзадача — ' + ready);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures, ['stand_jobs']);
  }
});
test('повтор после временного сбоя ограничен чтением, занятый стенд отвечает', async (t) => {
  const { result, calls } = await probe(
    t,
    [null, ready],
    jobs.replace('стенд свободен', 'стенд занят заданием другой стороны (владелец очереди или другой отправитель)'),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['stand_runtime', 'stand_runtime', 'stand_jobs']);
  assert.match(standFactsText(result), /не повторяй stand_submit/i);
});
test('две неудачи чтения не мешают второму инструменту и не разрешают новую отправку', async (t) => {
  const { result, calls } = await probe(t, null);
  assert.deepEqual(calls, ['stand_runtime', 'stand_runtime', 'stand_jobs']);
  assert.equal(result.ok, false);
  assert.match(standFactsText(result), /не повторяй stand_submit/i);
});

test('самостоятельный стенд и checkout сверяются с JSON второй строки очереди', async (t) => {
  const queue = (status) => 'стенд свободен\nRuntime очереди: актуален — ' + JSON.stringify(status) + '\nзаданий нет';
  const sha256 = 'a'.repeat(64);
  const runtime = 'Самостоятельный стенд 0.13.0: готов.\nSHA256 выпуска: ' + sha256 + '.\nИсполнитель TFC: 42.';
  const standalone = { ok: true, standalone: true, worker: { pid: 42 }, identity: { version: '0.13.0', sha256 } };
  assert.equal((await probe(t, runtime, queue(standalone))).result.ok, true);
  assert.equal(
    (await probe(t, runtime, queue({ ...standalone, identity: { version: '0.13.0', sha256: 'b'.repeat(64) } }))).result
      .ok,
    false,
  );
  const head = 'a'.repeat(40);
  const checkout = {
    ok: true,
    worker: { pid: 42, head },
    head,
    upstream: head,
    branch: 'main',
    dirty: false,
    ahead: 0,
    behind: 0,
  };
  const text =
    'Runtime очереди: актуален — HEAD aaaaaaaa, origin/main aaaaaaaa, ветка main, впереди 0, позади 0, изменения нет\nИсполнитель 42 загрузил aaaaaaaa.';
  assert.equal((await probe(t, text, queue(checkout))).result.ok, true);
  assert.equal((await probe(t, text, queue({ ...checkout, worker: null }))).result.ok, false);
  assert.equal((await probe(t, runtime, queue({ ...standalone, worker: null }))).result.ok, false);
  assert.equal(
    (await probe(t, text.replace('Исполнитель 42 загрузил aaaaaaaa.', 'Исполнитель не запущен.'), queue(checkout)))
      .result.ok,
    false,
  );
  assert.equal((await probe(t, text, queue({ ...checkout, worker: { pid: 43, head } }))).result.ok, false);
  assert.equal(
    (await probe(t, text, queue({ ...checkout, head: 'b'.repeat(40), upstream: 'b'.repeat(40) }))).result.ok,
    false,
  );
  assert.equal((await probe(t, text, queue(standalone))).result.ok, false);
  assert.equal((await probe(t, text, queue(checkout).replace('{', '!'))).result.ok, false);
});
