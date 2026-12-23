// Настоящие SDK HTTP, TLS и CONNECT; никаких провайдеров или inference.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
const component = fs.realpathSync(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-sdk-proxy-'));
const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: 'ignore' });
openssl(
  'req',
  '-x509',
  '-newkey',
  'rsa:2048',
  '-nodes',
  '-keyout',
  'key.pem',
  '-out',
  'cert.pem',
  '-days',
  '1',
  '-subj',
  '/CN=offline-sdk-proxy',
  '-addext',
  'subjectAltName=IP:127.0.0.1,IP:127.0.0.2',
);
let origins = 0,
  connects = 0,
  deny = false;
const sockets = new Set();
const origin = https.createServer(
  { key: fs.readFileSync(root + '/key.pem'), cert: fs.readFileSync(root + '/cert.pem') },
  async (req, res) => {
    origins++;
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, method: req.method, body }));
  },
);
const proxy = http.createServer();
proxy.on('connect', (req, client, head) => {
  connects++;
  sockets.add(client);
  client.on('close', () => sockets.delete(client));
  if (deny) {
    client.end('HTTP/1.1 503 Held\r\nConnection: close\r\n\r\n');
    return;
  }
  const upstream = net.connect(origin.address().port, '127.0.0.1', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  sockets.add(upstream);
  upstream.on('close', () => sockets.delete(upstream));
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
});
origin.listen(0, '127.0.0.1');
proxy.listen(0, '127.0.0.1');
await Promise.all([once(origin, 'listening'), once(proxy, 'listening')]);
fs.copyFileSync(new URL('../tools/opencode-persistence/opencode.mjs', import.meta.url), root + '/opencode.mjs');
const sdk = pathToFileURL(component + '/node_modules/@opencode/ai/dist/route/executor.js').href;
const effect = pathToFileURL(component + '/node_modules/effect/dist/index.js').href;
const httpModule = pathToFileURL(component + '/node_modules/effect/dist/http/index.js').href;
fs.writeFileSync(
  root + '/bootstrap.mjs',
  `import {Effect} from ${JSON.stringify(effect)};import {HttpClientRequest} from ${JSON.stringify(httpModule)};import * as Executor from ${JSON.stringify(sdk)};
export async function runPersistentStdio(){let failed=false;try{const result=await Effect.runPromise(Effect.scoped(Effect.gen(function*(){const executor=yield* Executor.Service;const request=HttpClientRequest.post(process.env.PROOF_URL).pipe(HttpClientRequest.bodyText('fixture-body'));const response=yield*executor.execute(request);return yield* response.text;})).pipe(Effect.provide(Executor.fetchLayer)));const parsed=JSON.parse(result);if(!parsed.ok||parsed.method!=='POST'||parsed.body!=='fixture-body')throw Error('response');for(const route of ['/models','/oauth/token']){const r=await fetch(new URL(route,process.env.PROOF_URL),{method:route.includes('oauth')?'POST':'GET'});if(!r.ok)throw Error('auxiliary');await r.text();}}catch{failed=true;}console.log(JSON.stringify({failed}));}
`,
);
async function probe({ bypass = false, trusted = true, failed = false }) {
  const before = { origins, connects };
  const child = spawn(
    process.execPath,
    [root + '/opencode.mjs', 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
    {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        HTTPS_PROXY: `http://fixture:password@127.0.0.1:${proxy.address().port}`,
        NO_PROXY: bypass ? '127.0.0.1' : '',
        OPENCODE_PASSWORD: 'fixture-lease',
        PROOF_URL: `https://${bypass ? '127.0.0.1' : '127.0.0.2'}:${origin.address().port}/v1/chat/completions`,
        ...(trusted ? { NODE_EXTRA_CA_CERTS: root + '/cert.pem' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.resume();
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  const [code] = await once(child, 'exit');
  clearTimeout(timer);
  assert.equal(code, 0);
  assert.equal(JSON.parse(out.trim()).failed, failed);
  if (failed) {
    assert.equal(origins - before.origins, 0);
    assert.equal(connects - before.connects, 1);
  } else {
    assert.equal(origins - before.origins, 3);
    assert.equal(bypass ? connects - before.connects === 0 : connects - before.connects >= 1, true);
  }
}
async function invalidProxy() {
  const marker = 'unique-private-proxy-credential-417';
  const before = { origins, connects };
  const child = spawn(
    process.execPath,
    [root + '/opencode.mjs', 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
    {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        HTTPS_PROXY: `http://${marker}:password@%invalid`,
        OPENCODE_PASSWORD: 'fixture-lease',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  const [code] = await once(child, 'exit');
  clearTimeout(timer);
  assert.notEqual(code, 0);
  assert.ok(output.includes('Private stdio proxy configuration is invalid'));
  assert.ok(!output.includes(marker));
  assert.ok(!output.includes('%invalid'));
  assert.ok(!output.includes('password@'));
  assert.equal(origins, before.origins);
  assert.equal(connects, before.connects);
}
try {
  await invalidProxy();
  await probe({});
  await probe({ bypass: true });
  deny = true;
  await probe({ failed: true });
  deny = false;
  await probe({ trusted: false, failed: true });
  console.log(
    JSON.stringify({
      sdkExecutor: true,
      catalogAuthGlobalFetch: true,
      httpsConnect: true,
      noProxy: true,
      proxyFailureHeld: true,
      tlsFailureHeld: true,
      repeatedPost: false,
      invalidProxyRedacted: true,
      modelCalls: 0,
    }),
  );
} finally {
  for (const socket of sockets) socket.destroy();
  origin.closeAllConnections();
  proxy.closeAllConnections();
  await Promise.all([new Promise((r) => origin.close(r)), new Promise((r) => proxy.close(r))]);
  fs.rmSync(root, { recursive: true, force: true });
}
