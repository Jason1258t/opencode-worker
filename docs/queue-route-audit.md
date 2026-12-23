# Offline queue migration inventory (B1 / #862)

This tool only reads immutable SQLite copies plus a **canonical TaskService snapshot**. It does not start the Worker, modify the tracker, migrate a database, create new UUIDs, change pause/claims, or authorize a task. A report covers supplied snapshots only, not the live system.

## Operator inputs

1. Establish an independently confirmed maintenance window with all relevant Worker controllers idle and paused. Freeze enough to establish a consistent source and destination cut; do not directly open active database files. Have the authorized operator create private, complete, **checkpointed standalone SQLite copies** of every relevant historical and current queue, including the intended destination. Do not copy just the main file of an active WAL database. The tool rejects adjacent `-wal`, `-shm`, or `-journal` files, hardlinks, symlinks (including ancestors), duplicate input file identities, and noncanonical paths. Use absolute `realpath` paths in an exclusively operator-controlled directory.
2. Independently obtain one full, untruncated canonical direct TaskService queue, plus authoritative detail reads for relevant doing/terminal tasks (including any locally held unknown effect). Do not combine inconsistent per-project pages or treat absence from the queued list as terminal confirmation. Normalize only the identity metadata into this JSON format. `queueOrder` is the canonical zero-based index of queued rows ordered by `queuedAt`, then numeric ID; nonqueued rows have `queueOrder:null`. `project:null` is unassigned, never a fallback. Preserve the adapter identity namespace `tfc:pack/pack:<devId>` separately from the logical Git project.

```json
{
  "schema": 1,
  "refPrefix": "tfc:pack/pack:",
  "completeQueued": true,
  "rows": [
    {
      "id": 12,
      "ref": "tfc:pack/pack:12",
      "project": "repo-a",
      "queueGeneration": 3,
      "queuedAt": 12345,
      "queueOrder": 0,
      "status": "queued",
      "workerMayTake": true
    }
  ]
}
```

3. Prepare the manifest with the exact current approved project names (do not derive defaults from text), exact logical identifiers for **all** relevant source copies, one destination copy, and SHA-256 pins of the canonical JSON and every DB file. Source IDs must be unique lower-case names. The manifest must itself be a standalone file with a canonical absolute path.

```json
{
  "schema": 1,
  "registry": ["repo-a", "repo-b"],
  "canonical": { "path": "/private/operator/canonical.json", "sha256": "<64 lowercase hex>" },
  "sources": [
    { "id": "control", "role": "source", "path": "/private/operator/control.db", "sha256": "<64 lowercase hex>" },
    {
      "id": "control-pair",
      "role": "source",
      "path": "/private/operator/control-pair.db",
      "sha256": "<64 lowercase hex>"
    },
    {
      "id": "control-1173",
      "role": "destination",
      "path": "/private/operator/control-1173.db",
      "sha256": "<64 lowercase hex>"
    }
  ]
}
```

Execute only against these copies:

```sh
node tools/queue-route-audit.mjs /private/operator/manifest.json
```

For Node >=24. It opens SQLite read-only with `immutable=1` and `query_only=ON`, runs quick_check, checks redundant columns vs JSON identity, and checks pins/identity again after reading. The report contains a digest of the manifest and input files and a deterministic report digest. It contains no task body, raw evidence, settings, error text, authorization keys, or file paths. `rowSha256` binds the exact persisted SQL/JSON row bytes for independent revalidation, not a proof of authority. Exit 2 means invalid input or a global hold. Invalid input (for example a corrupt DB or a bad pin) fails before reporting; ambiguous identities and unattached evidence emit a redacted report with `conflicts` and/or `diagnostics` and suppress every candidate. A known SQL task identity with malformed or absent legacy fields instead emits a per-row `validationFailures` list (fixed diagnostic names, no raw JSON), preserving all holds for that dev ID without suppressing unrelated unambiguous rows. Unknown SQL dev identity is globally held; malformed UUIDs are represented by hashes only. Invalid or missing metadata is never inferred, repaired or relabeled.

## Verdicts

- `safe-never-started`: only pending/blocked, zero attempts, no unknown lifecycle fields or execution/assignment evidence, matching positive generation/project/queue timestamp and permission in canonical queued row, no old execution/unknown effect for the same task. A blocked status remains blocked. Candidate means potentially copyable as an unchanged row; **not executable**.
- `already-present-exact`: candidate is already present in destination with matching identity. A repeated UUID in source and destination is accepted only with byte-identical persisted row and evidence table markers. Do not duplicate it.
- `hold-*`: preserve evidence and do nothing. Unknown project, missing/no longer queued canonical row, generation mismatch, ordering mismatch, prior attempts/terminal history, running, unexplained pre-agent error, or missing local match do not create a replacement UUID. Even a newer generation remains held if another generation has prior execution evidence until independently reconciled; do not infer safety from a local failed/completed status. A known pre-agent lost claim reply (like #944) and failed effect unknown (like #1024) remain held. Unknown lifecycle fields or dangling execution records are not ignored.
- Different UUIDs for one positive generation, multiple active UUIDs for one dev ID, or conflicting repeated UUIDs are collisions. No automatic migration or retry; the report fails closed globally.

The queued projection follows the explicit canonical order, with candidate UUIDs only. The inventory preserves source name, status, original generation, timestamp, source-order index and row digest. Before any real migration, verify a fresh canonical snapshot again, reconcile every hold and uncertain claim/effect independently, and validate the **actual** intended destination marker, queue UUID receipt, historical/analytics custody, backup and rollback. This audit never establishes that the controller can execute code or deliver a change to a repository.
