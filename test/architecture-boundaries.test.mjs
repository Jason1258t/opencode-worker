import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeRepository,
  createBaseline,
  evaluateBaseline,
  loadPolicy,
  validateBaseline,
  validatePolicy,
} from './architecture-analyzer.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
const CHECK_SCRIPT = fileURLToPath(new URL('./architecture-check.mjs', import.meta.url));
const defaultPolicy = loadPolicy();

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readFixture(name) {
  return fs.readFileSync(path.join(TEST_DIR, `fixtures/architecture/${name}.txt`), 'utf8');
}

function makeRepo(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocw-architecture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

function analyze(root) {
  return analyzeRepository({ root, policy: defaultPolicy });
}

function snapshotTree(root) {
  const snapshot = {};
  function visit(directory, relativeDirectory) {
    const entries = fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => compareNames(left.name, right.name));
    for (const entry of entries) {
      const relative = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute, relative);
      } else if (entry.isFile()) {
        snapshot[relative] = fs.readFileSync(absolute, 'utf8');
      }
    }
  }
  visit(root, '');
  return snapshot;
}

test('policy registers the exact legacy root modules and rejects negative policy fixture', () => {
  assert.deepEqual(validatePolicy(defaultPolicy), []);
  const rootModules = fs
    .readdirSync(REPO_ROOT)
    .filter((name) => name.endsWith('.mjs'))
    .sort(compareNames);
  assert.ok(rootModules.every((name) => Object.hasOwn(defaultPolicy.legacyModules, name)));
  assert.ok(Object.keys(defaultPolicy.legacyModules).every((name) => !/[*?[\]{}]/.test(name)));

  const invalid = JSON.parse(fs.readFileSync(path.join(TEST_DIR, 'architecture-policy.json'), 'utf8'));
  const errors = validatePolicy(invalid);
  assert.ok(errors.some((error) => error.includes('must not allow wildcard')));
  assert.ok(errors.some((error) => error.includes('unknown domain')));
});

test('negative fixture: new and self cycles are detected deterministically', (t) => {
  const root = makeRepo(t, {
    'src/common/architecture-fixture-cycle-a.mjs': readFixture('cycle-a.mjs'),
    'src/common/architecture-fixture-cycle-b.mjs': readFixture('cycle-b.mjs'),
  });
  const report = analyze(root);
  assert.deepEqual(report, analyze(root));
  const cycles = report.violations.filter((violation) => violation.kind === 'cycle');
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0].selfCycle, false);
  assert.deepEqual(cycles[0].members, [
    'src/common/architecture-fixture-cycle-a.mjs',
    'src/common/architecture-fixture-cycle-b.mjs',
  ]);

  const selfRoot = makeRepo(t, {
    'src/common/architecture-fixture-self-cycle.mjs': readFixture('self-cycle.mjs'),
  });
  const selfReport = analyze(selfRoot);
  const selfCycles = selfReport.violations.filter((violation) => violation.kind === 'cycle');
  assert.equal(selfCycles.length, 1);
  assert.equal(selfCycles[0].selfCycle, true);
  assert.deepEqual(selfCycles[0].members, ['src/common/architecture-fixture-self-cycle.mjs']);
});

test('negative fixture: cross-domain deep import fails at the public index boundary', (t) => {
  const root = makeRepo(t, {
    'src/tasks/consumer.ts': readFixture('deep-import.ts'),
    'src/scheduling/internal/secret.ts': readFixture('domain-secret.ts'),
  });
  const report = analyze(root);
  assert.deepEqual(
    report.violations.map((violation) => violation.kind),
    ['deep-import'],
  );
  const [violation] = report.violations;
  assert.equal(violation.file, 'src/tasks/consumer.ts');
  assert.equal(violation.owner, 'tasks');
  assert.ok(violation.site.endsWith('->src/scheduling/internal/secret.ts'));
  assert.equal(violation.baselineable, false);
});

test('negative fixture: forbidden app, provider, sqlite, HTTP and environment imports', (t) => {
  const root = makeRepo(t, {
    'src/app/index.ts': readFixture('domain-app-index.ts'),
    'src/providers/index.ts': readFixture('domain-provider-index.ts'),
    'src/tasks/forbidden.ts': readFixture('domain-forbidden.ts'),
  });
  const report = analyze(root);
  const kinds = new Set(report.violations.map((violation) => violation.kind));
  for (const kind of [
    'forbidden-import-app',
    'forbidden-import-provider',
    'forbidden-concrete-sqlite',
    'forbidden-http-import',
    'forbidden-environment',
    'forbidden-domain-direction',
  ]) {
    assert.ok(kinds.has(kind), `missing ${kind}`);
  }
  assert.ok(report.violations.every((violation) => violation.file === 'src/tasks/forbidden.ts'));
  assert.equal(kinds.has('deep-import'), false);
});

test('negative fixture: direct store.db access outside storage including optional and bracket forms', (t) => {
  const root = makeRepo(t, {
    'src/common/storage.ts': readFixture('direct-storage.ts'),
  });
  const report = analyze(root);
  const storage = report.violations.filter((violation) => violation.kind === 'direct-storage');
  assert.equal(storage.length, 5);
  assert.deepEqual(
    storage.map((violation) => violation.site),
    ['store.db', 'store.db', "store['db']", "store['db']", 'worker.store.db'],
  );
  assert.ok(storage.every((violation) => violation.file === 'src/common/storage.ts' && violation.owner === 'common'));
  assert.equal(report.violations.length, 5);

  const ownedRoot = makeRepo(t, {
    'src/storage/store.ts': readFixture('direct-storage.ts'),
  });
  const ownedReport = analyze(ownedRoot);
  assert.equal(ownedReport.violations.filter((violation) => violation.kind === 'direct-storage').length, 0);
});

test('negative fixture: computed dynamic import and computed require are reported unresolved', (t) => {
  const root = makeRepo(t, {
    'src/common/computed-require.cjs': readFixture('computed-require.cjs'),
    'src/common/dynamic.ts': readFixture('dynamic-import.ts'),
  });
  const report = analyze(root);
  const computed = report.violations.filter((violation) => violation.kind === 'computed-import');
  assert.equal(computed.length, 2);
  assert.deepEqual(computed.map((violation) => violation.site).sort(compareNames), ['import(name)', 'require(name)']);
  assert.ok(computed.every((violation) => violation.baselineable));
  assert.equal(report.violations.length, 2);
});

test('negative fixture: aliased and namespace process launches retain literal entry', (t) => {
  const root = makeRepo(t, {
    'src/common/process-launch.ts': readFixture('process-launch.ts'),
  });
  const report = analyze(root);
  const launches = report.violations.filter((violation) => violation.kind === 'process-launch');
  assert.deepEqual(
    launches.map((violation) => violation.site),
    ['spawn:fixture-bin', 'execFile:fixture-tool', 'spawn:fixture-other', 'spawn:fixture-bracket'],
  );
  assert.equal(report.violations.length, 4);
});

test('nested literal static, export and dynamic imports resolve to one edge', (t) => {
  const root = makeRepo(t, {
    'src/common/imports.mjs': readFixture('data.mjs'),
    'src/common/target.ts': readFixture('target.ts'),
  });
  const report = analyze(root);
  assert.deepEqual(report.graph['src/common/imports.mjs'], ['src/common/target.ts']);
  assert.equal(report.edges.length, 1);
  assert.equal(report.violations.length, 0);
});

test('baseline is deterministic, exact, rejects wildcards and ratchets new or removed sites', (t) => {
  const root = makeRepo(t, {
    'src/common/storage.ts': readFixture('direct-storage.ts'),
  });
  const report = analyze(root);
  assert.deepEqual(report, analyze(root));
  assert.equal(JSON.stringify(report).includes(root), false);

  const baseline = createBaseline(report, defaultPolicy);
  assert.deepEqual(validateBaseline(baseline, defaultPolicy), []);
  assert.ok(baseline.entries.every((entry) => entry.file === 'src/common/storage.ts' && entry.owner === 'common'));
  const accepted = evaluateBaseline(report, baseline, defaultPolicy);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.baselined.length, report.violations.length);
  assert.equal(accepted.newViolations.length, 0);
  assert.equal(accepted.stale.length, 0);

  fs.writeFileSync(path.join(root, 'src/common/storage.ts'), readFixture('clean.ts'));
  const clean = analyze(root);
  assert.equal(clean.violations.length, 0);
  const removed = evaluateBaseline(clean, baseline, defaultPolicy);
  assert.equal(removed.ok, true);
  assert.equal(removed.stale.length, baseline.entries.length);

  fs.writeFileSync(
    path.join(root, 'src/common/storage.ts'),
    `${readFixture('direct-storage.ts')}\nexport const extra = (store) => store.db;\n`,
  );
  const changed = analyze(root);
  const newSite = evaluateBaseline(changed, baseline, defaultPolicy);
  assert.equal(newSite.ok, false);
  assert.equal(newSite.newViolations.filter((violation) => violation.kind === 'direct-storage').length, 1);

  const wrongOwner = { ...baseline, entries: baseline.entries.map((entry) => ({ ...entry, owner: 'other-owner' })) };
  assert.equal(evaluateBaseline(report, wrongOwner, defaultPolicy).ok, false);
  fs.writeFileSync(
    path.join(root, 'src/common/storage.ts'),
    `// unrelated comment
${readFixture('direct-storage.ts')}`,
  );
  const shifted = evaluateBaseline(analyze(root), baseline, defaultPolicy);
  assert.equal(shifted.ok, true);
  assert.equal(shifted.stale.length, 0);

  const wildcard = {
    ...baseline,
    entries: [{ ...baseline.entries[0], file: 'src/common/*.ts', owner: 'common*' }],
  };
  const wildcardErrors = validateBaseline(wildcard, defaultPolicy);
  assert.ok(wildcardErrors.some((error) => error.includes('file must be an exact normalized relative path')));
  assert.ok(wildcardErrors.some((error) => error.includes('owner must not use wildcards')));

  const hardKind = {
    ...baseline,
    entries: [{ ...baseline.entries[0], id: 'deep-import:src/common/storage.ts:1:1', kind: 'deep-import' }],
  };
  assert.ok(validateBaseline(hardKind, defaultPolicy).some((error) => error.includes('not baselineable')));
});

test('CLI check is read-only and baseline generation is deterministic or refuses hard violations', (t) => {
  const root = makeRepo(t, {
    'src/common/storage.ts': readFixture('direct-storage.ts'),
  });
  const report = analyze(root);
  const baseline = createBaseline(report, defaultPolicy);
  const baselinePath = path.join(root, 'docs', 'architecture-baseline.json');
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  const before = snapshotTree(root);

  const output = execFileSync(process.execPath, [CHECK_SCRIPT, root, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const outputAgain = execFileSync(process.execPath, [CHECK_SCRIPT, root, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(outputAgain, output);
  const parsed = JSON.parse(output);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.baselinedCount, report.violations.length);
  assert.equal(parsed.newViolations.length, 0);
  assert.equal(parsed.hardViolations.length, 0);
  assert.equal(parsed.errors.length, 0);
  assert.deepEqual(snapshotTree(root), before);

  const generatedPath = path.join(root, 'docs', 'generated-baseline.json');
  const generatedOutput = execFileSync(
    process.execPath,
    [CHECK_SCRIPT, root, '--generate-baseline', generatedPath, '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  const generated = JSON.parse(generatedOutput);
  assert.equal(generated.generated, true);
  assert.equal(generated.entries, baseline.entries.length);
  assert.deepEqual(JSON.parse(fs.readFileSync(generatedPath, 'utf8')), baseline);

  const hardRoot = makeRepo(t, {
    'src/tasks/consumer.ts': readFixture('deep-import.ts'),
    'src/scheduling/internal/secret.ts': readFixture('domain-secret.ts'),
  });
  const hardTarget = path.join(hardRoot, 'docs', 'baseline.json');
  assert.throws(
    () =>
      execFileSync(process.execPath, [CHECK_SCRIPT, hardRoot, '--generate-baseline', hardTarget, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    (error) => error.status === 1 && error.stdout.includes('"generated": false'),
  );
  assert.equal(fs.existsSync(hardTarget), false);
});

test('adding or regenerating a new exception cannot pass the PR ratchet', (t) => {
  const root = makeRepo(t, { 'src/common/storage.ts': readFixture('direct-storage.ts') });
  const prior = createBaseline(analyze(root), defaultPolicy);
  const old = path.join(root, 'docs', 'prior.json');
  const current = path.join(root, 'docs', 'architecture-baseline.json');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, JSON.stringify(prior));
  fs.writeFileSync(
    path.join(root, 'src/common/storage.ts'),
    `${readFixture('direct-storage.ts')}\nexport const extra = (store) => store.db;\n`,
  );
  const regenerated = createBaseline(analyze(root), defaultPolicy);
  fs.writeFileSync(current, JSON.stringify(regenerated));
  assert.throws(
    () =>
      execFileSync(process.execPath, [CHECK_SCRIPT, root, '--ratchet-against', old, '--json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    (error) => error.status === 1 && error.stdout.includes('new or altered baseline exception'),
  );
  fs.writeFileSync(path.join(root, 'src/common/storage.ts'), readFixture('clean.ts'));
  fs.writeFileSync(current, JSON.stringify(createBaseline(analyze(root), defaultPolicy)));
  assert.equal(
    JSON.parse(
      execFileSync(process.execPath, [CHECK_SCRIPT, root, '--ratchet-against', old, '--json'], { encoding: 'utf8' }),
    ).ok,
    true,
  );
});

test('new edge inside an existing cycle is rejected, even when membership is unchanged', (t) => {
  const root = makeRepo(t, {
    'src/common/a.ts': "import './b.js';",
    'src/common/b.ts': "import './c.js';",
    'src/common/c.ts': "import './a.js';",
  });
  const baseline = createBaseline(analyze(root), defaultPolicy);
  fs.writeFileSync(path.join(root, 'src/common/a.ts'), "import './b.js';\nimport './c.js';");
  const checked = evaluateBaseline(analyze(root), baseline, defaultPolicy);
  assert.equal(checked.ok, false);
  assert.equal(checked.newViolations.filter((v) => v.kind === 'cycle').length, 1);
});

test('legacy composition can migrate into a public domain API, but not its internal module', (t) => {
  const root = makeRepo(t, {
    'serve.mjs': "import './src/tasks/index.js';",
    'src/tasks/index.ts': "export { value } from './internal.js';",
    'src/tasks/internal.ts': 'export const value = 1;',
  });
  assert.equal(analyze(root).violations.length, 0);
  fs.writeFileSync(path.join(root, 'serve.mjs'), "import './src/tasks/internal.js';");
  assert.ok(analyze(root).violations.some((v) => v.kind === 'deep-import'));
});
