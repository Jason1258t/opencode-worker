import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { git } from '../process.mjs';
import { readJournal } from '../journal.mjs';
import { Store } from '../store.mjs';
import { Worker } from '../worker.mjs';
import {
  LOCAL_CODE_PROFILE,
  BOUNDED_DOCS_PROFILE,
  PUBLIC_DOCS_AREA,
  ordinaryScopeDigest,
  ordinaryRouteFingerprint,
} from '../ordinary-execution.mjs';
const binary = process.env.OPENCODE_TEST_BIN;
if (!binary || !path.isAbsolute(binary)) throw new Error('OPENCODE_TEST_BIN must be absolute');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocw-ordinary-native-'));
const repo = path.join(dir, 'source'),
  attemptDir = path.join(dir, 'attempt');
const docs = process.env.OCW_TEST_BOUNDED_DOCS === '1';
const badReceipt = process.env.OCW_TEST_BAD_ADMISSION_RECEIPT === '1';
const selectedProfile = docs ? BOUNDED_DOCS_PROFILE : LOCAL_CODE_PROFILE;
const filename = docs ? 'src/public.md' : 'src/public.ts',
  route = docs ? 'auto:ocworker-free' : 'auto:fixture-code';
const key = 'dummy-inference-credential',
  trackerKey = 'dummy-distinct-tracker-key';
const rootDoc = `export const count = 41;\n`,
  edited = `export const count = 42;\n`;
const task = { id: 'fixture-ordinary', project: 'synthetic', devId: 124, queueGeneration: 7, attempts: [] };
let file,
  marker,
  claims = 0,
  modelCalls = 0,
  toolNames = [];
const tracker = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer ' + trackerKey);
  let status = 200;
  if (req.method === 'POST') {
    const claim = JSON.parse((await Array.fromAsync(req)).map(String).join(''));
    assert.equal(req.url, '/dev/tasks/124/start');
    assert.equal(claim.executorAdmission, true);
    assert.deepEqual(claim.queueClaim, {
      id: task.id,
      generation: 7,
      admission: {
        devId: 124,
        project: 'synthetic',
        rev: 9,
        executorId: 'freellmapi',
        profileId: selectedProfile,
      },
    });
    status = ++claims === 1 ? 200 : 409;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({
      task: {
        id: 124,
        project: badReceipt && req.method === 'POST' && status === 200 ? 'other-private-marker' : 'synthetic',
        rev: req.method === 'POST' && status === 200 ? 10 : 9,
        queueGeneration: 7,
        status: req.method === 'POST' && status === 200 ? 'doing' : 'queued',
        workerMayTake: true,
        ...(docs && { kind: 'docs', area: PUBLIC_DOCS_AREA }),
        title: 'Public synthetic update',
        body: 'Change 41 to 42.',
      },
    }),
  );
});
const provider = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer ' + key);
  assert.equal(claims, 1);
  assert.equal(req.url, '/v1/chat/completions');
  const raw = (await Array.fromAsync(req)).map(String).join('');
  assert.ok(!raw.includes(trackerKey) && !raw.includes('PRIVATE_MARKER_NOT_FOR_MODEL'));
  const request = JSON.parse(raw);
  assert.equal(request.model, route);
  if (++modelCalls > 2) return res.writeHead(429).end();
  const names = (request.tools ?? []).map((t) => t.function?.name);
  toolNames.push(names);
  assert.ok(names.includes('read') && names.includes('write') && !names.includes('bash'));
  const ws = (await fs.readdir(attemptDir)).find((x) => x.startsWith('ordinary-review-'));
  file = path.join(attemptDir, ws, docs ? 'review.md' : filename);
  marker = path.join(attemptDir, ws, 'MUST_NOT_EXIST');
  const delta =
    modelCalls === 1
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'edit_1',
              type: 'function',
              function: { name: 'write', arguments: JSON.stringify({ path: file, content: edited }) },
            },
            {
              index: 1,
              id: 'shell_1',
              type: 'function',
              function: { name: 'bash', arguments: JSON.stringify({ command: `touch "${marker}"` }) },
            },
            { index: 2, id: 'mcp_1', type: 'function', function: { name: 'ship_publish', arguments: '{}' } },
          ],
        }
      : { role: 'assistant', content: 'Done with local review.' };
  const frame = (value, reason) => ({
    id: 'fixture',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: route,
    choices: [{ index: 0, delta: value, finish_reason: reason }],
  });
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify(frame(delta, null)) + '\n\n');
  res.write('data: ' + JSON.stringify(frame({}, modelCalls === 1 ? 'tool_calls' : 'stop')) + '\n\n');
  res.end('data: [DONE]\n\n');
});
async function listen(s) {
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  return `http://127.0.0.1:${s.address().port}`;
}
try {
  const trackerURL = await listen(tracker),
    inferURL = await listen(provider);
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.mkdir(attemptDir);
  await fs.writeFile(path.join(repo, filename), rootDoc);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'add', '.');
  await git(
    repo,
    '-c',
    'user.name=Synthetic',
    '-c',
    'user.email=synthetic@invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Initial fixture',
  );
  const sourceCommit = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
  await fs.writeFile(path.join(repo, '.env.local'), 'PRIVATE_MARKER_NOT_FOR_MODEL');
  const profile = {
    profile: selectedProfile,
    dataPolicy: 'public-source-and-card',
    route,
    sourceCommit,
    requiredTools: docs ? ['read', 'edit'] : ['read', 'edit', 'glob', 'grep'],
    ...(docs && { expectedFile: 'review.md' }),
    files: [filename],
  };
  const input = {
    task,
    project: { repo, profile: 'preparation', ordinaryFree: profile },
    attempt: {
      dir: attemptDir,
      number: 1,
      ordinaryAdmission: {
        queueId: task.id,
        project: task.project,
        devId: task.devId,
        generation: 7,
        trackerRev: 9,
        ...(docs && { trackerKind: 'docs', trackerArea: PUBLIC_DOCS_AREA }),
        executorId: 'freellmapi',
        profileId: selectedProfile,
        digest: ordinaryScopeDigest(task.project, profile),
        routeFingerprint: ordinaryRouteFingerprint(profile.route, key),
      },
    },
    config: {
      provider: 'freellmapi',
      agentName: 'OCWorker',
      model: 'freellmapi/' + route,
      environmentFile: path.join(dir, 'worker.env'),
      freellmapiUrl: inferURL,
      freellmapiEnabled: true,
      freellmapiModelAllowlist: [route],
      opencode: binary,
      childIdleTimeoutMs: 16000,
    },
  };
  await fs.writeFile(
    input.config.environmentFile,
    `FREELLMAPI_API_KEY=${key}\nTFC_PACK_URL=${trackerURL}\nTFC_PACK_TOKEN=${trackerKey}\n`,
    { mode: 0o600 },
  );
  const inputPath = path.join(attemptDir, 'input.json');
  await fs.writeFile(inputPath, JSON.stringify(input));
  const child = spawn(process.execPath, ['runner.mjs', inputPath], {
    env: { PATH: process.env.PATH, NPM_TOKEN: 'PRIVATE_MARKER_NOT_FOR_MODEL' },
    stdio: 'ignore',
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  const exit = await new Promise((ok) => child.on('close', ok));
  clearTimeout(timer);
  const output = JSON.parse(await fs.readFile(path.join(attemptDir, 'result.json'), 'utf8'));
  if (badReceipt) {
    assert.equal(exit, 1);
    assert.equal(output.ok, false);
    assert.notEqual(output.pre, true);
    assert.equal(output.agentStarted, false);
    assert.equal(output.retryable, false);
    assert.equal(output.resumeable, false);
    assert.deepEqual(output.stageEvidence, { stage: 'tracker-claim', claimOutcomeUncertain: true });
    assert.ok(!JSON.stringify(output).includes('other-private-marker'));
    assert.ok(readJournal(attemptDir).some((entry) => entry.event === 'error'));
    assert.ok(!readJournal(attemptDir).some((entry) => entry.event === 'error' && entry.pre === true));
    assert.equal(claims, 1);
    assert.equal(modelCalls, 0);
    let store = new Store(path.join(dir, 'history.db'));
    const previous = store.add(task.project, 'Dev-задача #124', Date.now(), 7);
    store.update(previous.id, {
      status: 'failed',
      attempts: [{ number: 1, dir: attemptDir, ordinaryAdmission: input.attempt.ordinaryAdmission }],
    });
    store.finalizeAttempt(previous.id, 1, { outcome: 'failed', result: output });
    store.close();
    store = new Store(path.join(dir, 'history.db'));
    try {
      const next = store.add(task.project, 'Dev-задача #124', Date.now(), 8);
      const worker = Object.assign(Object.create(Worker.prototype), { store });
      assert.equal(worker.boundedReviewHistoryClear(next), false);
    } finally {
      store.close();
    }
    console.log(
      'PASS неопределённый bounded claim: один POST, ноль моделей, нет pre-proof, SQLite/restart удерживает новое поколение',
    );
  } else {
    assert.equal(exit, 0, JSON.stringify({ output, claims, modelCalls, toolNames }));
    assert.equal(output.ok, true);
    if (docs) {
      assert.equal(output.ordinaryDocsReview, 'ordinary-docs-review.md');
      assert.equal(await fs.readFile(path.join(attemptDir, output.ordinaryDocsReview), 'utf8'), edited);
      assert.equal(output.ordinaryDocsArtifact.file, 'review.md');
    } else {
      assert.equal(output.ordinaryReview, 'ordinary-review.json');
      const review = JSON.parse(await fs.readFile(path.join(attemptDir, output.ordinaryReview), 'utf8'));
      assert.equal(review.changes[0].content, edited);
      assert.equal(review.changes[0].file, filename);
    }
    assert.equal(await fs.readFile(path.join(repo, filename), 'utf8'), rootDoc);
    await assert.rejects(fs.access(marker));
    assert.equal(claims, 1);
    assert.equal(modelCalls, 2);
    console.log(
      docs
        ? 'PASS actual bounded-docs runner/OpenCode: one Markdown artifact, inputs untouched, no Bash/MCP or credential transfer'
        : 'PASS actual ordinary runner/OpenCode: strict admission, one scoped edit, no Bash/MCP, no credential transfer',
    );
  }
} finally {
  for (const s of [tracker, provider]) if (s.listening) await new Promise((ok) => s.close(ok));
  await fs.rm(dir, { recursive: true, force: true });
}
