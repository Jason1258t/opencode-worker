import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
const candidate = process.env.QC_REPO;
if (!candidate) throw new Error('Нужен QC_REPO — путь к worktree кандидата');
const root = path.resolve(candidate);
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-quality-evidence-'));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-quality-scratch-'));
const home = path.join(scratch, 'home');
fs.mkdirSync(home, { mode: 0o700 });
const cliEnv = { PATH: process.env.PATH, HOME: home, TMPDIR: scratch, XDG_CONFIG_HOME: path.join(home, '.config') };
const oldEnv = process.env;
process.env = { ...cliEnv };
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.protocol, 'http:');
  return originalFetch(url, options);
};
let store, api, raw;
try {
  const { createApi } = await import(path.join(root, 'api.mjs'));
  const { Store } = await import(path.join(root, 'store.mjs'));
  const { qualitySummary } = await import(path.join(root, 'quality-cases.mjs'));
  const guard = path.join(scratch, 'network-denied.mjs');
  fs.writeFileSync(guard, "globalThis.fetch=()=>{throw new Error('Внешняя сеть запрещена в приёмке')};");
  const command = (args) =>
    JSON.parse(
      execFileSync(process.execPath, ['--import', guard, path.join(root, 'ocw.mjs'), 'quality', ...args], {
        env: cliEnv,
        timeout: 15000,
        encoding: 'utf8',
      }),
    );
  const catalog = command(['catalog']);
  assert.equal(catalog.cases.length, 3);
  assert.ok(catalog.evaluatorHash);
  assert.ok(!JSON.stringify(catalog).includes('holdout'));
  const provenance = {
    project: 'fixture',
    executor: 'fixture-only',
    requestedModel: 'fixture/model',
    harness: 'offline-fixture',
    harnessVersion: '1',
    configHash: 'fixture-config',
    sourceRevision: 'fixture-revision',
  };
  const responses = {
    'sum-fix': '{"operator":"+"}',
    'tool-json': '{"name":"read_file","arguments":{"path":"docs/STATE.md"}}',
    'russian-instruction': '{"answer":"да"}',
  };
  const call = (id, response, outcome = 'completed', errorClass) => ({
    physicalCallId: id,
    retryIndex: 0,
    startedAt: 1000,
    endedAt: 1100,
    actualModel: outcome === 'completed' ? 'fixture/actual' : null,
    httpStatus: errorClass === 'rate-limit' ? 429 : null,
    outcome,
    ...(response !== undefined ? { response } : {}),
    ...(errorClass ? { errorClass } : {}),
  });
  const make = (id) => ({
    schemaVersion: 1,
    runId: id,
    sourceKind: 'synthetic',
    datasetHash: catalog.datasetHash,
    provenance,
    cases: catalog.cases.map((c) => ({
      caseId: c.id,
      logicalRequestId: id + ':' + c.id,
      calls: [call(id + ':' + c.id, responses[c.id])],
    })),
  });
  const file = path.join(scratch, 'input.json'),
    db = path.join(scratch, 'isolated.db');
  const evaluate = (input) => {
    fs.writeFileSync(file, JSON.stringify(input));
    return command(['evaluate', '--file', file, '--db', db]);
  };
  let checks = 0;
  const yes = make('positive');
  const positive = evaluate(yes);
  assert.equal(positive.record.passed, 3);
  assert.equal(positive.record.qualityMeasured, false);
  assert.equal(positive.record.modelQualityScore, null);
  checks++;
  const same = evaluate(yes);
  assert.equal(same.duplicate, true);
  assert.deepEqual(same.record, positive.record);
  checks++;
  const negative = make('negative');
  negative.cases[0].calls[0].response = '{"operator":"-"}';
  negative.cases[1].calls[0].response = '{"name":"read_file","arguments":{"path":"wrong"}}';
  negative.cases[2].calls[0].response = '{"answer":"yes"}';
  assert.equal(evaluate(negative).record.failed, 3);
  checks++;
  const retry = make('retry');
  retry.cases[0].calls = [
    call('first-429', undefined, 'failed', 'rate-limit'),
    { ...call('after-429', responses['sum-fix']), retryIndex: 1, startedAt: 1200, endedAt: 1300 },
  ];
  const r = evaluate(retry);
  assert.equal(r.record.passed, 3);
  const saved = command(['show', 'retry', '--db', db]);
  assert.equal(saved.calls.length, 4);
  assert.equal(saved.calls.find((c) => c.physicalCallId === 'first-429').errorClass, 'rate-limit');
  assert.equal(saved.cases[0].firstAttemptPassed, false);
  checks++;
  for (const errorClass of ['timeout', 'network', 'server', 'tool', 'unknown']) {
    const input = make('error-' + errorClass);
    input.cases[0].calls = [call('physical-' + errorClass, undefined, 'failed', errorClass)];
    const result = evaluate(input);
    assert.equal(result.record.cases[0].verdict, 'unverified');
    assert.equal(result.record.cases[0].score, null);
    checks++;
  }
  const partialFailure = make('partial-timeout');
  partialFailure.cases[0].calls = [call('partial-call', '{"operator":', 'failed', 'timeout')];
  assert.equal(evaluate(partialFailure).record.cases[0].verdict, 'unverified');
  assert.ok(command(['show', 'partial-timeout', '--db', db]).calls[0].responseHash);
  checks++;
  const cancelled = make('cancelled');
  cancelled.cases[0].calls = [call('cancelled-call', undefined, 'cancelled')];
  assert.equal(evaluate(cancelled).record.cases[0].logicalOutcome, 'cancelled');
  checks++;
  const partial = make('partial');
  partial.cases = partial.cases.slice(0, 1);
  assert.equal(evaluate(partial).record.unverified, 2);
  checks++;
  const recorded = make('recorded');
  recorded.sourceKind = 'recorded';
  assert.equal(evaluate(recorded).record.provenanceStatus, 'caller-recorded-unverified');
  assert.equal(evaluate(recorded).record.modelQualityScore, null);
  checks++;
  function rejected(input) {
    fs.writeFileSync(file, JSON.stringify(input));
    const p = spawnSync(
      process.execPath,
      ['--import', guard, path.join(root, 'ocw.mjs'), 'quality', 'evaluate', '--file', file, '--db', db],
      { env: cliEnv, timeout: 15000, encoding: 'utf8' },
    );
    assert.equal(p.signal, null);
    assert.notEqual(p.status, null);
    assert.notEqual(p.status, 0);
    checks++;
  }
  const changed = make('positive');
  changed.cases[0].calls[0].response = '{"operator":"-"}';
  rejected(changed);
  const collision = make('collision');
  collision.cases[1].calls[0].physicalCallId = collision.cases[0].calls[0].physicalCallId;
  rejected(collision);
  const wrongHash = make('wrong-hash');
  wrongHash.datasetHash = 'wrong';
  rejected(wrongHash);
  const wrongRetry = make('wrong-retry');
  wrongRetry.cases[0].calls[0].retryIndex = 1;
  rejected(wrongRetry);
  const snapshot = command(['show', 'positive', '--db', db]);
  assert.ok(snapshot.calls.every((c) => c.responseHash && !('response' in c)));
  assert.ok(!JSON.stringify(snapshot).includes('"operator"'));
  checks++;
  store = new Store(db);
  const before = store.db.prepare('select count(*) as n from generation_events').get().n;
  assert.equal(before, 0);
  assert.equal(store.outboxPending().length, 0);
  assert.equal(qualitySummary(store.db).qualityMeasured, false);
  checks++;
  api = createApi({ store, config: { token: 'fixture-only' }, attachScheduler() {} }).listen(0, '127.0.0.1');
  await once(api, 'listening');
  try {
    const url = `http://127.0.0.1:${api.address().port}/stats/quality`;
    assert.equal((await fetch(url)).status, 401);
    const headers = { Authorization: 'Bearer fixture-only' };
    assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://fixture.invalid' } })).status, 403);
    const response = await fetch(url + '/retry', { headers });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).calls.length, 4);
    assert.equal((await fetch(url + '/missing', { headers })).status, 404);
    checks++;
  } finally {
    await new Promise((r) => api.close(r));
    store.db.close();
    store = null;
    api = null;
  }
  raw = new DatabaseSync(db, { readOnly: true });
  const ledger = raw
    .prepare(
      'select run_id,physical_call_id,outcome,error_class from objective_quality_calls where run_id=? order by retry_index',
    )
    .all('retry');
  raw.close();
  raw = null;
  fs.writeFileSync(path.join(out, 'ledger.json'), JSON.stringify(ledger, null, 2));
  fs.writeFileSync(
    path.join(out, 'verdict.json'),
    JSON.stringify(
      {
        status: 'synthetic-only',
        checks,
        modelQualityMeasured: false,
        networkRequestsToModels: 0,
        catalog,
        positive: positive.record,
        retry: saved,
      },
      null,
      2,
    ),
  );
  fs.unlinkSync(file);
  fs.unlinkSync(guard);
  fs.unlinkSync(db);
  for (const suffix of ['-wal', '-shm']) fs.rmSync(db + suffix, { force: true });
  assert.equal(checks, 20);
  const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const revision = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const status = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(
    path.join(out, 'provenance.json'),
    JSON.stringify(
      {
        historicalAttachment: 'file:TbuR6lXr4sSHcUhCY8XS',
        historicalSource: '78445d8d1c1aa4b679c234414700c3bb9e78d1ab',
        historicalScriptHash: '320debd6a93cc62b4bbec4dc75739fc58b40c6d667eb32e53a62609cb59ac150',
        pr71Merge: 'e186ae391e2e9229e0f18eaa1d45410210f3dd80',
        candidateRevision: revision,
        candidateDirty: Boolean(status),
        node: process.version,
        scriptHash: hash(new URL(import.meta.url)),
        modules: Object.fromEntries(
          ['ocw.mjs', 'api.mjs', 'store.mjs', 'quality-cases.mjs', 'quality-runner.mjs'].map((name) => [
            name,
            hash(path.join(root, name)),
          ]),
        ),
        checks,
        sourceKind: 'synthetic',
        qualityMeasured: false,
        networkRequestsToModels: 0,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ checks, passed: true, evidence: out, modelQualityMeasured: false }, null, 2));
} finally {
  try {
    if (api) {
      api.closeAllConnections();
      await new Promise((resolve) => api.close(resolve));
    }
  } finally {
    try {
      raw?.close();
      store?.db.close();
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
      globalThis.fetch = originalFetch;
      process.env = oldEnv;
      assert.equal(fs.existsSync(scratch), false);
      fs.writeFileSync(path.join(out, 'cleanup.json'), JSON.stringify({ scratchRemoved: true }, null, 2));
    }
  }
}
