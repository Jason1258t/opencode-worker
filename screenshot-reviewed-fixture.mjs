import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

const MAX_FILE = 512 * 1024;
const MAX_TOTAL = 2 * 1024 * 1024;
const hex = /^[a-f0-9]{64}$/;
const assets = /^assets\/[a-zA-Z0-9_.-]+\.(js|css|woff2)$/;
const pages = Object.freeze([
  Object.freeze({
    id: 'freellmapi-mobile',
    path: '/dev/freellmapi',
    page: 'dev/freellmapi/index.html',
    width: 390,
    height: 844,
  }),
  Object.freeze({ id: 'worker-dashboard', path: '/dev', page: 'dev/index.html', width: 1440, height: 900 }),
]);
const mime = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
});
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const invalid = () => new TypeError('Invalid reviewed screenshot fixture');
const expectsKeys = (obj, keys) =>
  obj &&
  Object.getPrototypeOf(obj) === Object.prototype &&
  Object.keys(obj).length === keys.length &&
  keys.every((key) => Object.hasOwn(obj, key));

async function readImmutable(root, relative, max) {
  const segments = relative.split('/');
  let dir = root;
  for (const segment of segments.slice(0, -1)) {
    dir = path.join(dir, segment);
    if (!(await lstat(dir)).isDirectory()) throw invalid();
  }
  const file = await open(path.join(dir, segments.at(-1)), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > max) throw invalid();
    const bytes = Buffer.alloc(stat.size);
    let at = 0;
    while (at < bytes.length) {
      const result = await file.read(bytes, at, bytes.length - at, at);
      if (!result.bytesRead) throw invalid();
      at += result.bytesRead;
    }
    const check = await file.read(Buffer.alloc(1), 0, 1, bytes.length);
    if (check.bytesRead) throw invalid();
    return bytes;
  } finally {
    await file.close();
  }
}

/** Inputs only from the trusted coordinator, never the task. Root must be immutable during loading. */
export async function reviewFixture(root, expectedManifestSha256) {
  if (!path.isAbsolute(root) || !hex.test(expectedManifestSha256 ?? '') || (await realpath(root)) !== root)
    throw invalid();
  const raw = await readImmutable(root, 'fixture-manifest.json', 32 * 1024);
  if (sha(raw) !== expectedManifestSha256) throw invalid();
  const manifest = JSON.parse(raw);
  if (
    !expectsKeys(manifest, ['schema', 'routes', 'files']) ||
    manifest.schema !== 1 ||
    !Array.isArray(manifest.routes) ||
    manifest.routes.length !== pages.length ||
    !Array.isArray(manifest.files) ||
    manifest.files.length > 40
  )
    throw invalid();
  for (let i = 0; i < pages.length; i++) {
    const route = manifest.routes[i];
    const expected = pages[i];
    if (!expectsKeys(route, Object.keys(expected)) || Object.keys(expected).some((key) => route[key] !== expected[key]))
      throw invalid();
  }
  let previous = '';
  let total = 0;
  const byPath = new Map();
  for (const file of manifest.files) {
    if (
      !expectsKeys(file, ['path', 'bytes', 'sha256']) ||
      typeof file.path !== 'string' ||
      file.path <= previous ||
      !(assets.test(file.path) || pages.some((route) => route.page === file.path)) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 1 ||
      file.bytes > MAX_FILE ||
      typeof file.sha256 !== 'string' ||
      !hex.test(file.sha256)
    )
      throw invalid();
    total += file.bytes;
    if (total > MAX_TOTAL) throw invalid();
    previous = file.path;
    const bytes = await readImmutable(root, file.path, file.bytes);
    if (bytes.length !== file.bytes || sha(bytes) !== file.sha256) throw invalid();
    byPath.set(file.path, bytes);
  }
  if (pages.some((p) => !byPath.has(p.page))) throw invalid();

  // Immutable bytes are captured in this closure; no request maps to an OS path.
  return Object.freeze({
    digest: expectedManifestSha256,
    routes: pages,
    async serve() {
      const server = createServer({ headersTimeout: 2000, requestTimeout: 4000, maxHeaderSize: 4096 }, (req, res) => {
        const route = pages.find((candidate) => candidate.path === req.url);
        const file = route?.page ?? (assets.test(req.url?.slice(1) ?? '') ? req.url.slice(1) : null);
        const bytes = byPath.get(file);
        if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${server.address().port}` || !bytes) {
          res.writeHead(404, { Connection: 'close' }).end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': mime[path.extname(file)],
          'Content-Length': bytes.length,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; worker-src 'self'; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'",
        });
        res.end(bytes);
      });
      server.maxConnections = 15;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return Object.freeze({
        port: server.address().port,
        async close() {
          await new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
          });
        },
      });
    },
  });
}

/** In-process only. Never expose this coordinator as a model-facing endpoint. */
export async function captureReviewedFixture(fixture, runtime, browserOptions, requestedId, returnPng = false) {
  const { renderReviewedScreenshot } = await import('./browser-preflight.mjs');
  const routes =
    requestedId === undefined ? fixture.routes : fixture.routes.filter((route) => route.id === requestedId);
  if (!routes.length || (returnPng && routes.length !== 1)) throw invalid();
  const server = await fixture.serve();
  try {
    const receipts = [];
    for (const route of routes) {
      const { png, metadata } = await renderReviewedScreenshot(runtime, browserOptions, route.id, server.port);
      receipts.push(
        Object.freeze({
          fixture: route.id,
          route: route.path,
          manifestSha256: fixture.digest,
          pngSha256: sha(png),
          bytes: metadata.bytes,
          width: metadata.width,
          height: metadata.height,
          ...(metadata.chromiumSandbox && { chromiumSandbox: 'PID namespaces + Seccomp-BPF' }),
          ...(returnPng && { png }),
        }),
      );
    }
    return receipts;
  } finally {
    await server.close();
  }
}
