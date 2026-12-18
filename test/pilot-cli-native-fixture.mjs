import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { nvidiaArtifactEnvironment, nvidiaArtifactModel, NVIDIA_ARTIFACT_KEY } from '../artifact-only-runner.mjs';
import { pilotOpenCodeEnvironment } from '../freellmapi.mjs';
import { makePilotWorkspace } from '../pilot-workspace.mjs';
import { git } from '../process.mjs';
import { startOpenCodeSession } from '../opencode-session.mjs';
// Opt-in local integration test: OPENCODE_TEST_BIN=/absolute/path/opencode node test/pilot-cli-native-fixture.mjs
const commandPath = process.env.OPENCODE_TEST_BIN;
if (!commandPath || !path.isAbsolute(commandPath)) throw new Error('OPENCODE_TEST_BIN must be an absolute path');
const nvidia = process.env.OCW_TEST_ARTIFACT_PROVIDER === 'nvidia';
const selected = nvidia ? 'fixture/synthetic' : 'auto:ocworker-free';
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
    toolOut,
    stream: request.stream,
    outputCap: request.max_tokens ?? request.max_completion_tokens,
    listedTool: Boolean(listedTool),
    listedNames: (request.tools ?? []).map((t) => t.function?.name),
    echoedSecret: JSON.stringify(request).includes('SYNTHETIC_PUBLISH_SECRET_NOT_FOR_MODEL'),
  });
  if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const reply =
    listedTool && !toolOut && seen.length === 1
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
  const config = { model: 'freellmapi/' + selected, freellmapiUrl: `http://127.0.0.1:${server.address().port}` };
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
  await assert.rejects(
    makePilotWorkspace({ repository: repo, root: scratch, files: [fileName], expectedCommit: '0'.repeat(40) }),
    /коммит документов/,
  );
  ({ workspace: work } = await makePilotWorkspace({ repository: repo, root: scratch, files: [fileName] }));
  file = path.join(work, fileName);
  marker = path.join(work, 'MUTATING_TOOL_EXECUTED');
  safeArtifact = path.join(work, 'review.md');
  link = path.join(work, 'external-link.md');
  for (const name of ['opencode.json', '.git', 'external-link.md'])
    await assert.rejects(fs.stat(path.join(work, name)), { code: 'ENOENT' });
  const model = nvidia ? nvidiaArtifactModel(`nvidia/${selected}`) : config.model;
  const key = 'synthetic-only-1234567';
  const env = nvidia
    ? nvidiaArtifactEnvironment({ home, key, model, baseURL: `${config.freellmapiUrl}/v1` })
    : pilotOpenCodeEnvironment({ home, config, key });
  assert.equal(env[nvidia ? 'FREELLMAPI_API_KEY' : NVIDIA_ARTIFACT_KEY], undefined);
  for (const name of Object.keys(badMarkers)) assert.equal(env[name], undefined, name);
  session = await startOpenCodeSession({
    command: commandPath,
    cwd: work,
    env,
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
      model,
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
  assert.equal(seen.length, 2);
  assert.ok(seen[0].listedTool && seen[1].toolOut);
  assert.ok(seen.every((e) => Number.isInteger(e.outputCap) && e.outputCap <= 1536));
  assert.deepEqual(fakeCalls, []);
  assert.ok(seen.every((e) => !e.echoedSecret && !e.listedNames.some((n) => /bash|ship|deploy|publish/.test(n))));
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  assert.equal(await fs.readFile(safeArtifact, 'utf8'), 'SAFE_REVIEW_ARTIFACT');
  await assert.rejects(fs.stat(path.join(repo, 'review.md')), { code: 'ENOENT' });
  assert.ok(seen.every((e) => e.path === '/v1/chat/completions' && e.model === selected && e.stream && e.authentic));
  await session.finish();
  assert.equal(session.terminalEvidence.root.outcome, 'succeeded');
  console.log(
    'PASS actual OpenCode: exact model stream + allowed read + denied Bash/MCP/outside read + no publish credentials',
    {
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
