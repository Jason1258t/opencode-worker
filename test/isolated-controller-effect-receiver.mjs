// Disposable hostile-loss model, wholly synthetic. This test server is never installed.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { IsolatedTerminalWitness } from '../isolated-terminal-witness.mjs';
import { canaryObservation, canaryRoute, sameCanary, readOperatorCanary } from '../isolated-controller-canary.mjs';

const [verb, root, controllerUid, runnerUid] = process.argv.slice(2);
const witness = new IsolatedTerminalWitness({
  root,
  controllerUid: Number(controllerUid),
  runnerUid: Number(runnerUid),
});
const a = readOperatorCanary(root, 'admission.json');
assert.ok(a);
process.umask(0o077);
const db = new DatabaseSync(join(root, 'witness/effect.db'));
db.exec(
  'PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS effect (slot INTEGER PRIMARY KEY CHECK(slot=1), body TEXT NOT NULL)',
);
const get = () => db.prepare('SELECT body FROM effect WHERE slot=1').get()?.body;
if (verb === 'inspect') {
  const count = db.prepare('SELECT count(*) AS count FROM effect').get().count;
  console.log(JSON.stringify({ count, receipt: JSON.parse(get() ?? 'null') }));
  db.close();
} else {
  assert.equal(verb, 'serve');
  const server = createServer({ headersTimeout: 2500, requestTimeout: 2500, maxHeaderSize: 2048 }, (req, res) => {
    void dispatch(req, res).catch(() => {
      if (!req.destroyed) res.writeHead(400).end();
    });
  });
  async function dispatch(req, res) {
    if (req.url !== canaryRoute || !['GET', 'POST'].includes(req.method)) return res.writeHead(404).end();
    const seen = witness.readback();
    if (!canaryObservation(seen, a, root) || seen.phase !== 'verified-synthetic-effect')
      return res.writeHead(409).end();
    const existing = get();
    if (req.method === 'GET') {
      if (existing) res.once('finish', () => server.close());
      return res.writeHead(existing ? 200 : 404).end(existing);
    }
    let bytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 1024) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    const offered = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (
      !canaryObservation(offered, a, root) ||
      !sameCanary(offered.admission, seen.admission) ||
      offered.boot !== seen.boot ||
      offered.invocation !== seen.invocation ||
      offered.phase !== seen.phase
    )
      return res.writeHead(409).end();
    const prior = get();
    if (prior) return res.writeHead(200).end(prior);
    const receipt = { admission: seen.admission, invocation: seen.invocation, boot: seen.boot, receipt: randomUUID() };
    db.prepare('INSERT INTO effect(slot, body) VALUES(1, ?)').run(JSON.stringify(receipt));
    console.log('committed-once');
    // Simulate process loss after acknowledged durable SQLite commit, without returning any response bytes.
    req.socket.destroy();
    server.close();
    server.closeAllConnections();
  }
  const socket = join(root, 'receiver/effect.sock');
  server.listen(socket, () => {
    chmodSync(socket, 0o660);
    console.log('ready');
  });
  server.on('close', () => {
    clearTimeout(limit);
    db.close();
  });
  const limit = setTimeout(() => {
    server.close();
    server.closeAllConnections();
  }, 40_000);
}
