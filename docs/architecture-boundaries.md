# Architecture boundaries

This document defines the source-only architecture boundary check and the ratchet for existing flat legacy
runtime modules. The check is static: it parses the runtime JavaScript/TypeScript AST with the pinned TypeScript
compiler and never executes runtime modules, starts services or opens a database.

## Runtime tree and legacy registry

`docs/architecture-policy.json` controls the scan. Runtime extensions are `.mjs`, `.cjs`, `.js`, `.mts`, `.cts`,
`.ts` and `.tsx`. Hidden directories, tests, fixtures, dependencies, benchmarks, generated output, docs, tools and
deploy/broker directories are excluded, so only the actual runtime source tree is analyzed.

Existing root modules are a frozen legacy layer. `legacyModules` in the policy is an exact path-to-owner registry;
wildcard paths and wildcard owners are rejected by policy validation. Root modules in that registry may keep their
existing import edges (`legacy-edge` baseline entries), but new root modules or new legacy-to-legacy edge pairs are violations. Legacy responsibilities may enter new domains through the same public index and dependency direction rules, so migration does not require adding a historical exception.
Removing code or a legacy module makes old entries stale; remove them before PR acceptance.

New domain code lives under `src/<domain>/`, where `<domain>` is declared in `policy.domains`. Unknown domain
directories are violations. Cross-domain imports must resolve to the target domain's public index module
(`src/<target-domain>/index.*`); importing an internal file is a `deep-import` violation. Same-domain internal
imports are allowed. Domain code may not import legacy root modules unless the source domain is listed in
`forbidden.legacyImportAllowedDomains` (only `app`, which binds dependencies).

## Domain direction and forbidden imports

The policy direction matrix encodes the intended dependency flow:

- `app` binds application dependencies and may import all declared domains.
- `control` coordinates `tasks`, adapters and observation/reporting interfaces; `tasks` coordinates pure
  `scheduling`, execution/workspace/sandbox adapters, delivery/tracker adapters, quota reservations and common
  utilities.
- `providers` supplies observations and `quotas` owns reservations; ordinary domains may not import `providers`.
- `storage` owns persistence and concrete SQLite access. Other domains may not import `node:sqlite`, `sqlite3`,
  `better-sqlite3` or paths under `src/storage/sqlite/`.
- `telemetry`, `analytics` and `reports` communicate through interfaces; `reports` may read `analytics` and
  `telemetry`.
- `updates` has its own privileged release boundary and may import only `common`.
- `common` contains shared utilities, not policy, and may not import other domains.

Domain code may not import `app` unless it is `app` itself. HTTP imports (`node:http`, `node:https`, `node:http2`,
`http`, `https`, `http2`, `undici`) and environment access (`process.env` and `import.meta.env`, including bracket
forms) are forbidden outside `app`. Domain, direction, public-index, forbidden app/provider, concrete SQLite, HTTP
and environment violations are never baselineable.

Direct `store.db` access outside storage owners (`storage.ownerPrefixes` in the policy, currently `store.mjs` and
`src/storage/`) is a `direct-storage` violation. The detector covers dot access, optional chaining, bracket access,
optional bracket access and destructuring where statically visible.

## AST detections

For every scanned file the analyzer records static `import`, nested literal `export ... from`, `import ... = require`,
TypeScript `import('...')` type imports, literal dynamic `import('...')` and literal `require('...')` edges. Relative
imports resolve through normal repository-relative paths and TypeScript extension mappings (for example `.js` to
`.ts`/`.tsx`). Unresolved relative imports are reported. Non-literal computed dynamic imports and computed `require`
calls are reported as `computed-import`; they are never silently skipped.

Cycles are reported per strongly connected component, including self-cycles. Process launches are detected from
`node:child_process`/`child_process` imports (including default, namespace, named, require, destructured, element
access, `promisify(execFile)` and identifier aliases). Each call site reports the launch function and literal entry
argument when present, otherwise the normalized entry expression.

## Baseline schema and ratchet

`docs/architecture-baseline.json` is generated from the analyzer's actual output; it is never hand-written or
invented. The schema is:

```json
{
  "schemaVersion": 1,
  "policyVersion": 1,
  "entries": [
    {
      "id": "direct-storage:<sha256>:1",
      "kind": "direct-storage",
      "file": "worker.mjs",
      "line": 12,
      "column": 5,
      "site": "store.db",
      "owner": "app"
    }
  ]
}
```

Entries are sorted deterministically by file, line, column, kind, site and id. Every entry has an exact normalized
repository-relative POSIX `file`, positive `line`/`column`, non-empty `id`, `kind`, `site` and `owner`; wildcards in
`file`, `id` or `owner` are rejected, duplicate ids are rejected, and only policy `baselineKinds` (`cycle`,
`computed-import`, `process-launch`, `direct-storage`, `legacy-edge`, `unresolved-import`) are allowed. Domain and
policy violations are never baselineable.

Checking matches violations by stable identity plus kind, file, site and owning responsibility. Identity hashes the exact
path, site, normalized containing statement where applicable, cycle edges, and identical-occurrence number; line/column
are diagnostics. Unrelated line shifts do not expand exceptions. A new occurrence or changed call context fails; removed
entries can be deleted. Stale entries are reported; remove them in the same change to prevent reintroduction.
`policyVersion` must match. PR CI compares the candidate baseline with the exact base commit and rejects new or altered
exceptions even if the candidate regenerates its baseline. For the initial adoption CI derives the prior list from the
unchanged base tree. Deliberate future changes to the boundary policy require a separately reviewed policy change, not
an automatic baseline refresh. Owners are component responsibilities for legacy modules, not invented team members.

## Commands

Run the negative fixtures and the repository ratchet:

```sh
npm run architecture:test
npm run architecture:check
```

Machine-readable deterministic output (no timestamps, repository-relative paths only):

```sh
node test/architecture-check.mjs . --json
```

Refresh the baseline only after an audited unchanged source tree or an intentional removal/policy change:

```sh
npm run architecture:baseline
# equivalent:
node test/architecture-check.mjs . --generate-baseline docs/architecture-baseline.json
```

Generation refuses to write while non-baselineable violations exist and writes only the requested baseline file.
Normal `architecture:check` is read-only and has no filesystem side effects. Rollback: revert the single architecture-check PR (tooling, policy, baseline, dev dependency and CI). No installed runtime or data change. The npm `check` chain already runs
`architecture:test` and `architecture:check`; CI invokes `npm run check`, so no duplicate workflow step is needed.
`package.json` pins `typescript` to exact `6.0.3`; `package-lock.json` is regenerated by the parent workflow rather
than edited by hand.
