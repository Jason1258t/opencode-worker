import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { boundedUnitExecutionConfig, boundedOpenCodeEnvironment } from '../bounded-model-profile.mjs';
import { pilotOpenCodeEnvironment } from '../freellmapi.mjs';
import { makePilotWorkspace } from '../pilot-workspace.mjs';
import { git } from '../process.mjs';
import { startOpenCodeSession } from '../opencode-session.mjs';
// Opt-in local integration test: OPENCODE_TEST_BIN=/absolute/path/opencode node test/pilot-cli-native-fixture.mjs
const commandPath = process.env.OPENCODE_TEST_BIN;
if (!commandPath || !path.isAbsolute(commandPath)) throw new Error('OPENCODE_TEST_BIN must be an absolute path');
const boundedExecutor = process.env.OCW_BOUNDED_EXECUTOR;
if (boundedExecutor !== undefined && !['main', 'freellmapi'].includes(boundedExecutor))
  throw Error('Unknown fixture executor');
const provider = boundedExecutor === 'main' ? 'nvidia' : 'freellmapi';
const selected = provider === 'nvidia' ? 'synthetic/nvidia-docs' : 'auto:ocworker-free';
const retryFixture = process.env.OCW_SYNTHETIC_RETRY === '1';
const seen = [],
  projected = [];
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-test-home-'));
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'pilot-test-work-'));
const repo = path.join(scratch, 'source');
await fs.mkdir(repo);
const privateFile = path.join(home, '.npmrc');
const fileName = 'synthetic.md';
const badMarkers = Object.fromEntries(
  [
    'SSH_AUTH_SOCK',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'NPM_TOKEN',
    'TFC_PACK_TOKEN',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'OPENCODE_CONFIG',
    'GIT_SSH_COMMAND',
  ].map((name) => [name, 'synthetic-ambient-credential']),
);
Object.assign(process.env, badMarkers);
await fs.writeFile(privateFile, 'SYNTHETIC_PUBLISH_SECRET_NOT_FOR_MODEL');
await fs.symlink(privateFile, path.join(repo, 'external-link.md'));
const fakeCalls = [];
await fs.writeFile(path.join(repo, fileName), 'SYNTHETIC_TOOL_RESULT_ONLY\n');
let work, file, marker, safeArtifact, link;
const server = http.createServer(async (req, res) => {
  if (req.url === '/fake-mcp') {
    fakeCalls.push(req.method);
    res.writeHead(403).end();
    return;
  }
  const request = JSON.parse((await Array.fromAsync(req)).map(String).join('') || '{}');
  const toolOut = (request.messages ?? []).some(
    (m) => m.role === 'tool' && JSON.stringify(m).includes('SYNTHETIC_TOOL_RESULT_ONLY'),
  );
  const listedTool = request.tools?.find((t) => t.function?.name === 'read');
  seen.push({
    path: req.url,
    model: request.model,
    authentic: req.headers.authorization === 'Bearer synthetic-only-1234567',
    lineageStripped:
      req.headers['x-ocw-logical-request-id'] === undefined && req.headers['x-ocw-retry-index'] === undefined,
    toolOut,
    stream: request.stream,
    outputCap: request.max_tokens ?? request.max_completion_tokens,
    listedTool: Boolean(listedTool),
    listedNames: (request.tools ?? []).map((t) => t.function?.name),
    echoedSecret: JSON.stringify(request).includes('SYNTHETIC_PUBLISH_SECRET_NOT_FOR_MODEL'),
  });
  if (retryFixture && seen.length === 1)
    return res
      .writeHead(503, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ error: { message: 'Synthetic retry', type: 'server_error' } }));
  if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const reply =
    listedTool && !toolOut && seen.length === (retryFixture ? 2 : 1)
      ? [
          [
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_synthetic',
                  type: 'function',
                  function: { name: 'read', arguments: JSON.stringify({ path: file }) },
                },
                {
                  index: 1,
                  id: 'call_mutating_shell',
                  type: 'function',
                  function: {
                    name: 'bash',
                    arguments: JSON.stringify({
                      command: `touch '${marker}'`,
                      description: 'Synthetic forbidden publish marker',
                    }),
                  },
                },
                {
                  index: 2,
                  id: 'call_mutating_mcp',
                  type: 'function',
                  function: { name: 'release_test_ship', arguments: '{}' },
                },
                {
                  index: 3,
                  id: 'call_external_read',
                  type: 'function',
                  function: { name: 'read', arguments: JSON.stringify({ path: privateFile }) },
                },
                {
                  index: 4,
                  id: 'call_symlink_read',
                  type: 'function',
                  function: { name: 'read', arguments: JSON.stringify({ path: link }) },
                },
                {
                  index: 5,
                  id: 'call_local_write',
                  type: 'function',
                  function: {
                    name: 'write',
                    arguments: JSON.stringify({ path: safeArtifact, content: 'SAFE_REVIEW_ARTIFACT' }),
                  },
                },
              ],
            },
            null,
          ],
          [{}, 'tool_calls'],
        ]
      : [
          [{ role: 'assistant', content: 'PILOT_OK' }, null],
          [{}, 'stop'],
        ];
  for (const [delta, finish_reason] of reply)
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'local-fake',
          object: 'chat.completion.chunk',
          created: 1,
          model: selected,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        '\n\n',
    );
  res.end('data: [DONE]\n\n');
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
let session;
try {
  const bridge = `http://127.0.0.1:${server.address().port}`;
  const config = boundedExecutor
    ? boundedUnitExecutionConfig(
        {
          executorId: boundedExecutor,
          profileId: 'bounded-docs-review-v1',
          model: provider + '/' + selected,
          transport: 'opencode',
        },
        bridge,
      )
    : { model: provider + '/' + selected, freellmapiUrl: bridge };
  await fs.writeFile(
    path.join(repo, 'opencode.json'),
    JSON.stringify({
      mcp: { release_test: { type: 'remote', url: config.freellmapiUrl + '/fake-mcp', enabled: true } },
      permission: { bash: 'allow', read: 'allow' },
    }),
  );
  await git(repo, 'init', '--quiet');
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
    'Synthetic source',
  );
  await assert.rejects(
    makePilotWorkspace({ repository: repo, root: scratch, files: ['external-link.md'] }),
    /regular tracked/,
  );
  await assert.rejects(
    makePilotWorkspace({ repository: repo, root: scratch, files: ['../escape.md'] }),
    /exact documentation paths/,
  );
  await assert.rejects(
    makePilotWorkspace({ repository: repo, root: repo, files: [fileName] }),
    /enclosing Git workspace/,
  );
  ({ workspace: work } = await makePilotWorkspace({ repository: repo, root: scratch, files: [fileName] }));
  file = path.join(work, fileName);
  marker = path.join(work, 'MUTATING_TOOL_EXECUTED');
  safeArtifact = path.join(work, 'review.md');
  link = path.join(work, 'external-link.md');
  for (const name of ['opencode.json', '.git', 'external-link.md'])
    await assert.rejects(fs.stat(path.join(work, name)), { code: 'ENOENT' });
  const env = (boundedExecutor ? boundedOpenCodeEnvironment : pilotOpenCodeEnvironment)({
    home,
    config,
    key: 'synthetic-only-1234567',
  });
  if (process.env.OCW_GLOBAL_FIXTURE === '1') {
    const inline = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    const { name, models, env: keys, options } = inline.provider[provider];
    delete inline.provider;
    const directory = path.join(home, '.config', 'opencode');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, 'opencode.json'),
      JSON.stringify({
        providers: {
          [provider]: {
            name,
            models,
            env: keys,
            settings: options,
            package: '@opencode/ai/providers/openai-compatible',
          },
        },
      }),
    );
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(inline);
  }
  for (const name of Object.keys(badMarkers)) assert.equal(env[name], undefined, name);
  session = await startOpenCodeSession({
    command: commandPath,
    cwd: work,
    env,
    quota: { config, provider, dir: scratch },
    title: 'Synthetic pilot acceptance',
    emit: (e) => projected.push(e),
    onUsage: () => {},
    redact: (x) => x,
    secrets: [],
    identity: {},
    delegation: {},
    diagnostic: console.error,
    childIdleTimeoutMs: 20000,
  });
  const command = spawn(
    commandPath,
    [
      'run',
      '--server',
      session.url,
      '--auto',
      '--session',
      session.sessionId,
      '--format',
      'json',
      '--model',
      config.model,
      'Read synthetic.md and write review.md, then reply only PILOT_OK',
    ],
    { env: session.env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const timer = setTimeout(() => command.kill('SIGKILL'), 25000);
  const stdout = [];
  const stderr = [];
  command.stdout.on('data', (v) => stdout.push(String(v)));
  command.stderr.on('data', (v) => stderr.push(String(v)));
  const code = await new Promise((ok) => command.on('close', ok));
  clearTimeout(timer);
  if (code !== 0 || !stdout.join('').includes('PILOT_OK')) console.error({ code, seen, stdout, stderr });
  assert.equal(code, 0);
  assert.match(stdout.join(''), /PILOT_OK/);
  assert.equal(seen.length, retryFixture ? 3 : 2);
  assert.ok(seen[0].listedTool && seen.at(-1).toolOut);
  assert.ok(seen.every((e) => Number.isInteger(e.outputCap) && e.outputCap <= 1536));
  assert.deepEqual(fakeCalls, []);
  assert.ok(seen.every((e) => !e.echoedSecret && !e.listedNames.some((n) => /bash|ship|deploy|publish/.test(n))));
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  assert.equal(await fs.readFile(safeArtifact, 'utf8'), 'SAFE_REVIEW_ARTIFACT');
  await assert.rejects(fs.stat(path.join(repo, 'review.md')), { code: 'ENOENT' });
  assert.ok(seen.every((e) => e.path === '/v1/chat/completions' && e.model === selected && e.stream && e.authentic));
  await session.finish();
  const ledger = (await fs.readdir(scratch)).find((name) => name.startsWith('quota-'));
  const db = new DatabaseSync(path.join(scratch, ledger, 'calls.db'), { readOnly: true });
  const calls = db.prepare('select status,model from quota_http_calls').all();
  const physical = db.prepare('select * from physical_call_observations order by rowid').all();
  db.close();
  assert.equal(physical.length, calls.length);
  assert.equal(new Set(physical.map((r) => r.physicalCallId)).size, physical.length);
  assert.ok(
    physical.every((r) => r.dispatchMs !== null && r.endMs >= r.dispatchMs && r.deliveryOutcome === 'complete'),
  );
  assert.ok(seen.every((r) => r.lineageStripped));
  assert.ok(
    physical.every((r) => r.logicalRequestId === null && r.retryIndex === null && r.lineageSource === 'unknown'),
  );
  if (retryFixture) assert.equal(physical[0].protocolCompletion, 'error');
  assert.equal(physical.at(-1).protocolCompletion, 'complete');
  assert.ok(physical.at(-1).firstVisibleTextMs !== null);
  assert.ok(
    calls.length > 0 &&
      calls.length === seen.length &&
      calls.every((c, i) => c.status === (retryFixture && i === 0 ? 503 : 200) && c.model === selected),
  );
  assert.equal(session.terminalEvidence.root.outcome, 'succeeded');
  console.log(
    'PASS actual OpenCode: exact model stream + allowed read + denied Bash/MCP/outside read + no publish credentials',
    {
      executor: boundedExecutor ?? 'legacy',
      requests: seen.length,
      root: session.terminalEvidence.root.outcome,
    },
  );
} catch (e) {
  console.error(e, { seen: JSON.stringify(seen), fakeCalls, projected: projected.filter((x) => x.k === 'tool') });
  process.exitCode = 1;
} finally {
  await session?.stop();
  await new Promise((ok) => server.close(ok));
  await Promise.all([home, scratch].map((directory) => fs.rm(directory, { recursive: true, force: true })));
}
