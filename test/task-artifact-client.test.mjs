import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { uploadTaskArtifact } from '../task-artifact-client.mjs';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
test('Оператор переносит байты отдельным ключом и сверяет чтение, без Pack и демона', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ocw-artifact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = 'ocwa_' + randomBytes(32).toString('base64url'),
    ref = 'tfc:pack/pack:42',
    file = join(dir, 'попытка.tar.gz'),
    tokenFile = join(dir, 'key');
  const bytes = Buffer.from('isolated artifact'),
    digest = hash(bytes),
    fileId = 'a'.repeat(20);
  writeFileSync(file, bytes);
  writeFileSync(tokenFile, token, { mode: 0o600 });
  let mode = 'ok',
    posts = 0,
    gets = 0;
  let stored;
  let transfer;
  if (process.env.OCW_ARTIFACT_SERVER_DIR) {
    const { artifactTransfer } = await import(
      process.env.OCW_ARTIFACT_SERVER_DIR + '/ocw-server/lib/task-artifact-transfer.mjs'
    );
    transfer = artifactTransfer(
      {
        artifactContent: {
          put: async (id, input) => {
            assert.equal(id, ref);
            assert.deepEqual(input.bytes, bytes);
            const existed = Boolean(stored);
            stored = input;
            return {
              existed,
              artifact: { file_id: fileId, name: input.name, sha256: input.sha256, size: input.bytes.length },
            };
          },
          get: async (id, fid) => {
            assert.equal(id, ref);
            assert.equal(fid, fileId);
            return { bytes: stored.bytes, sha256: stored.sha256 };
          },
        },
      },
      hash(token),
      8 * 1024 * 1024,
    );
  }
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers['x-firebase-appcheck'], undefined);
    assert.equal(req.headers['x-ocw-artifact'], 'Bearer ' + token);
    assert.ok(req.url.startsWith('/tasks/' + encodeURIComponent(ref) + '/artifacts/'));
    if (req.method === 'POST') posts++;
    else gets++;
    if (mode === 'drop') {
      req.resume();
      res.destroy();
      return;
    }
    if (['403', '404', 'redirect'].includes(mode)) {
      req.resume();
      res.writeHead(mode === 'redirect' ? 302 : Number(mode), { location: 'http://127.0.0.1:1/forbidden' });
      res.end();
      return;
    }
    if (transfer && mode === 'ok') {
      try {
        await transfer(req, res, req.url.split('/').filter(Boolean));
      } catch (error) {
        res.writeHead(error.status ?? 500);
        res.end('{}');
      }
      return;
    }
    res.setHeader('Task-Service-Version', 'v1');
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), bytes);
      assert.equal(req.headers['x-file-sha256'], digest);
      assert.equal(decodeURIComponent(req.headers['x-file-name']), 'попытка.tar.gz');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: mode === 'ref' ? 'tfc:pack/pack:43' : ref,
          existed: false,
          artifact: {
            file_id: fileId,
            name: 'попытка.tar.gz',
            sha256: mode === 'sha' ? '0'.repeat(64) : digest,
            size: bytes.length,
          },
        }),
      );
    } else {
      res.setHeader('X-File-Sha256', digest);
      res.end(mode === 'corrupt' ? Buffer.from('corrupt') : bytes);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const options = { url: 'http://127.0.0.1:' + server.address().port, ref, file, tokenFile };
  const result = await uploadTaskArtifact(options);
  assert.equal(result.verified, true);
  assert.equal(result.artifact.sha256, digest);
  assert.equal(posts, 1);
  assert.equal(gets, 1);
  for (mode of ['403', '404', 'redirect', 'drop', 'sha', 'ref', 'corrupt']) {
    const before = posts;
    await assert.rejects(uploadTaskArtifact(options));
    assert.equal(posts, before + 1);
  }
  mode = 'ok';
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      new URL('../ocw.mjs', import.meta.url).pathname,
      'artifact',
      'upload',
      file,
      '--artifact-url',
      options.url,
      '--task-ref',
      ref,
      '--artifact-token-file',
      tokenFile,
    ],
    {
      env: {
        OCW_URL: 'http://127.0.0.1:1',
        OCW_TOKEN: 'forbidden',
        TFC_PACK_URL: 'http://127.0.0.1:1',
        TFC_PACK_TOKEN: 'forbidden',
      },
    },
  );
  assert.equal(JSON.parse(stdout).verified, true);
  assert.ok(!stdout.includes(token));
  const before = posts;
  writeFileSync(tokenFile, 'worker-key');
  await assert.rejects(uploadTaskArtifact(options), /отдельный токен/);
  writeFileSync(tokenFile, token);
  await assert.rejects(uploadTaskArtifact({ ...options, ref: '42' }), /TaskRef/);
  writeFileSync(file, Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(uploadTaskArtifact(options), /лимита/);
  assert.equal(posts, before);
});
