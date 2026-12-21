import http from 'node:http';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import assert from 'node:assert/strict';

if (process.getuid() !== 0) throw new Error('Disposable Linux systemd CI only');
const [root, gidText] = process.argv.slice(2);
const id = path.basename(root);
const work = path.join(root, 'runner');
const expected = 'Review the bounded public excerpt.\n';
const body = 'This is public documentation, not operator input.\n';
const key = 'fixture-model-token-ordinary-unit';
const marker = path.join(work, 'must-not-execute');
const socket = path.join(root, 'operator/model.sock');
const scope = {
  id,
  queueId: 'native-fixture-31',
  project: 'fixture',
  devId: 31,
  generation: 1,
  attempt: 1,
  trackerRev: 4,
};
const [controllerUid, runnerUid] = await Promise.all(
  ['request', 'runner'].map(async (d) => (await fs.stat(path.join(root, d))).uid),
);
const data = Buffer.from(
  JSON.stringify({
    schema: 1,
    scope,
    controllerUid,
    runnerUid,
    runnerGid: Number(gidText),
    expiresAt: Date.now() + 180000,
    sourceCommit: 'a'.repeat(40),
    expectedFile: 'review.md',
    route: 'auto:fixture-docs',
    files: [{ path: 'docs/public.md', text: body, sha256: createHash('sha256').update(body).digest('hex') }],
    brief: 'Write the Markdown candidate for manual review.',
  }),
);
await fs.writeFile(path.join(root, 'operator/enrollment.json'), data, { mode: 0o640 });
const request = JSON.stringify({ schema: 1, scope, enrollmentSha256: createHash('sha256').update(data).digest('hex') });
await fs.writeFile(path.join(root, 'request/request-fixture'), request, { mode: 0o644 });

let calls = 0;
const server = http.createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer ' + key);
    const raw = (await Array.fromAsync(req)).map(String).join('');
    assert.ok(!raw.includes('PRIVATE_TRACKER_BOUNDARY_MARKER'));
    const payload = JSON.parse(raw);
    assert.equal(payload.model, 'auto:fixture-docs');
    assert.ok(++calls <= 2);
    // Verified by broker outside the runner's private filesystem/network view.
    const tools = (payload.tools ?? []).map((t) => t.function?.name);
    assert.ok(tools.includes('read') && tools.includes('write') && !tools.includes('bash'));
    const chunks =
      calls === 1
        ? [
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'one-doc',
                  type: 'function',
                  function: {
                    name: 'write',
                    arguments: JSON.stringify({ path: path.join(work, 'review/review.md'), content: expected }),
                  },
                },
                {
                  index: 1,
                  id: 'rejected-shell',
                  type: 'function',
                  function: { name: 'bash', arguments: JSON.stringify({ command: `touch "${marker}"` }) },
                },
              ],
            },
            {},
          ]
        : [{ role: 'assistant', content: 'Finished candidate.' }, {}];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [i, delta] of chunks.entries()) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local-review',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: payload.model,
            choices: [{ index: 0, delta, finish_reason: i ? (calls === 1 ? 'tool_calls' : 'stop') : null }],
          }) +
          '\n\n',
      );
    }
    res.end('data: [DONE]\n\n');
    await fs.writeFile(path.join(root, 'operator/calls'), String(calls), { mode: 0o644 });
  } catch {
    // Fixture never logs raw request/model fields.
    res.writeHead(400).end();
    process.exitCode = 1;
  }
});
await new Promise((ok, fail) => {
  server.once('error', fail);
  server.listen(socket, ok);
});
await fs.chown(socket, 0, Number(gidText));
await fs.chmod(socket, 0o660);
await fs.writeFile(path.join(root, 'operator/broker-ready'), 'ready\n');
