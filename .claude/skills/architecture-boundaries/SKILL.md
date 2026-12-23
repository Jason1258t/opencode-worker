---
name: architecture-boundaries
description: Repeat the source-only architecture boundary check and audit its exact baseline without production access or check side effects.
---

# Architecture boundary check

Use for changes under `src/`, domain module imports, boundary policy updates and legacy runtime ratchet work. Read
`docs/architecture-boundaries.md` first.

## Repeatable workflow

1. Work in an isolated candidate checkout on Node >= 24 after `npm ci` from the owning worktree procedure. Do not
   access production, credentials, SSH, APIs, model endpoints or installed services.
2. Run the negative fixtures and the repository ratchet from the repository root:

   ```sh
   npm run architecture:test
   npm run architecture:check
   ```

   `architecture:test` builds disposable fixture repositories in the OS temp directory and removes them; it covers
   cycles, self-cycles, deep imports, forbidden domain imports, direct `store.db` access, computed imports, process
   launch aliases, literal imports, baseline ratcheting and CLI read-only behavior. `architecture:check` only reads
   the candidate tree.

3. For deterministic machine-readable evidence:

   ```sh
   node test/architecture-check.mjs . --json
   ```

   Paths are repository-relative POSIX paths; no timestamps are emitted.

## Baseline rules

- Never hand-write or hand-edit `docs/architecture-baseline.json` and never widen a baseline entry into a path or
  owner wildcard. The baseline schema is documented in `docs/architecture-boundaries.md`.
- Generate or refresh the baseline only from an audited unchanged source tree after an intentional source removal or
  reviewed policy change:

  ```sh
  node test/architecture-check.mjs . --generate-baseline docs/architecture-baseline.json
  ```

  Generation refuses to run while hard (non-baselineable) violations exist. Record the command, schema version,
  policy version and entry count in the task report. The reviewed baseline is loaded automatically from
  `docs/architecture-baseline.json`.

- Domain direction, deep import, public index, forbidden app/provider, concrete SQLite, HTTP and environment
  violations are never baselineable and must be fixed in source. New cycles, computed imports, process launches,
  direct `store.db` sites, legacy root edge pairs and unresolved imports fail unless the exact site is in the reviewed
  baseline. Removing a source violation makes its old baseline entry stale; PR CI requires removing it and rejects widening the baseline.
