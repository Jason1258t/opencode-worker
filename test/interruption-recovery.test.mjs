import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createToolRecoveryEvidence, safeStreamRecovery, memoryReplay } from '../interruption-recovery.mjs';

test('only exact no-tools NVIDIA stream interruption may resume once', () => {
  const attempt = { number: 1, provider: 'nvidia', model: 'nvidia/test' };
  const task = { id: 'synthetic', attempts: [attempt] };
  const result = {
    ok: false,
    agentStarted: true,
    resumeable: true,
    toolUsed: false,
    sessionId: 'root',
    provenance: { queueId: task.id, attemptNumber: 1, rootSessionId: 'root' },
  };
  assert.equal(safeStreamRecovery(task, attempt, result), true);
  for (const unsafe of [{ toolUsed: undefined }, { toolUsed: true }, { provenance: null }, { sessionId: 'child' }])
    assert.equal(safeStreamRecovery(task, attempt, { ...result, ...unsafe }), false);
  assert.equal(safeStreamRecovery(task, { ...attempt, provider: 'freellmapi' }, result), false);
  assert.equal(
    safeStreamRecovery({ ...task, attempts: [{ ...attempt, recovery: { note: 'verified-stream' } }] }, attempt, result),
    false,
  );
});

test('a completed native read is distinguishable from unknown or active actions', () => {
  const evidence = createToolRecoveryEvidence();
  evidence.observe({ k: 'tool', id: 'one', name: 'read', status: 'running' });
  assert.equal(evidence.completedReadOnly(), false);
  evidence.observe({ k: 'tool', id: 'one', name: 'read', status: 'completed' });
  assert.equal(evidence.completedReadOnly(), true);
  evidence.observe({ k: 'tool', id: 'two', name: 'shell', status: 'completed' });
  assert.equal(evidence.completedReadOnly(), false);
});

test('memory-idle требует непрерывного журнала исходной сессии без неизвестных действий', () => {
  const replay = (events) => {
    const proof = memoryReplay('ses_root');
    events.forEach(([type, fields = {}, seq], index) =>
      proof.accept({ type, durable: { seq: seq ?? index + 1 }, data: { sessionID: 'ses_root', ...fields } }),
    );
    return proof.complete();
  };
  const start = ['session.execution.started'],
    stop = ['session.execution.interrupted'];
  const input = ['tool.input.started', { name: 'read', id: 'r' }],
    call = ['tool.called', { id: 'r' }],
    done = ['tool.success', { id: 'r' }];
  assert.equal(replay([start, stop]), true);
  assert.equal(replay([start, input, call, done, stop]), true);
  for (const events of [
    [start],
    [stop],
    [start, start, stop],
    [start, stop, stop],
    [start, ['session.execution.interrupted', {}, 3]],
    [start, ['session.execution.interrupted', { sessionID: 'ses_other' }]],
    [start, input, call, stop],
    [start, input, ['session.tool.called', { name: 'bash', id: 'r' }], done, stop],
    [start, ['session.tool.input.started', { name: 'bash', id: 'r' }], stop],
    [start, call, done, stop],
    [start, ['tool.input.started', { name: 'bash', id: 'r' }], call, done, stop],
    [start, ['message', { metadata: { sessionID: 'ses_child' } }], stop],
    [start, ['session.execution.succeeded'], stop],
  ])
    assert.equal(replay(events), false, JSON.stringify(events));
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { watchMemoryStop } from '../interruption-recovery.mjs';
import { startOpenCodeSession, readSSE } from '../opencode-session.mjs';

test('при проверке прерывания нельзя пропустить повреждённый или оборванный кадр', async () => {
  for (const data of ['data: {bad}\n\n', 'data: {}\n', 'data: {']) {
    await assert.rejects(readSSE([Buffer.from(data)], () => {}, undefined, true));
  }
});

test('локальный API OpenCode подтверждает адресное прерывание и повторное чтение журнала', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-memory-api-'));
  const command = path.join(cwd, 'fixture');
  fs.writeFileSync(
    command,
    `#!/usr/bin/env node
const http=require('node:http');
let interrupted=false;
const server=http.createServer((req,res)=>{
 const url=new URL(req.url,'http://127.0.0.1');
 const send=data=>res.end(JSON.stringify(data));
 if(url.pathname==='/api/event'){res.write(': ready\\n\\n');return;}
 if(url.pathname==='/api/info') return send({});
 if(url.pathname==='/api/session') return send({data:req.method==='POST'?{id:'ses_root'}:[]});
 if(url.pathname==='/api/session/ses_root/interrupt'&&req.method==='POST'){
   interrupted=true;return send({interrupted:true});
 }
 if(url.pathname==='/api/session/ses_root')return send({data:{id:'ses_root',outcome:interrupted?'interrupted':'running',time:{idle:Date.now()}}});
 if(url.pathname==='/api/experimental/session/ses_root/log'){
   const events=['session.execution.started'];
   if(interrupted) events.push('session.execution.interrupted');
   events.forEach((type,i)=>{if(i+1>Number(url.searchParams.get('after'))) res.write('data: '+JSON.stringify({type,created:Date.now(),durable:{seq:i+1},data:{sessionID:'ses_root'}})+'\\n\\n');});
   return res.end();
 }
 res.writeHead(404);res.end();
});
server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({url:'http://127.0.0.1:'+server.address().port})));
process.stdin.resume();process.stdin.on('end',()=>process.exit(0));
`,
    { mode: 0o700 },
  );
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const started = Date.now();
  const session = await startOpenCodeSession({
    cwd,
    command,
    env: { PATH: process.env.PATH },
    title: 'fixture',
    emit: () => {},
    diagnostic: () => {},
    redact: (x) => x,
    secrets: () => [],
  });
  const received = Promise.withResolvers();
  const watcher = watchMemoryStop(cwd, {
    interruptForMemory: async () => {
      const result = await session.interruptForMemory();
      received.resolve(result);
      return result;
    },
  });
  try {
    const nonce = 'a'.repeat(32);
    fs.writeFileSync(path.join(cwd, 'memory-stop.request'), nonce);
    assert.equal(await Promise.race([received.promise, delay(3000, false, { ref: false })]), true);
    assert.equal(await watcher.close(), nonce);
    await session.finish();
    assert.equal(await session.verifyMemoryStop(started), true);
    assert.equal(await session.verifyMemoryStop(Date.now() + 10000), false);
  } finally {
    watcher.close();
    await session.stop();
  }
});
