# Workspace snapshot v1

Optional `workspace` object: `schemaVersion:1`, `pre`, `post`, `consultation` arrays (maximum 20 each); `weekly` object or null; `repair` and `archive` default to `{status:'unpublished'}` without a verified owner receipt.

Each observation: `{project,queueId,queueGeneration:number|null,attemptNumber,observedAt,finding,source}`. Source is controller-pre/controller-post. Findings are an explicit known enum. Consultation additionally `{nextAction,requiresGrant:true}` from known controller advice; never execution. No arbitrary text, paths or grants.

Weekly: `{jobId,status,intervalMs,nextRunAt,lastAudit:null|{observedAt,complete,projectCount}}` from the exact config-bound existing scheduler job. Absent audit remains null; manual operator reports do not become scheduler facts. No argv/stdout/project paths. Snapshot collection time never substitutes observation time.

Empty arrays mean no published observations, not clean workspaces. Absent workspace means old producer. Pre is captured in controller-owned attempt metadata at audit time, not parsed from runner journal. Post is read only from durable controller attempt_results.

Weekly additionally: lastRunAt nullable; lastRunStatus unknown/succeeded/failed/partial. lastAudit includes counts whitelist active/protected/resumable/dirty/unmerged/cleanMerged/unavailable, unavailableProjects and unknownCounts:boolean. Malformed counts force partial; times derive lastResult.finishedAt.

Pre capture rereads the current running attempt after the asynchronous audit, matches generation/number/unit/directory and preserves concurrent markers. Pre generation is captured with that observation. Post generation requires matching protected result provenance; unknown identity stays null. Candidate tasks are selected by saved attempt/audit/creation timestamps, never queue order or snapshot clock.

Native weekly counts are sparse: an own plain counts object, including empty {}, denotes known zero omitted categories. A valid alias references a real non-alias project row; unavailable errors remain unavailable. Missing counts, invalid rows/aliases, dryRun other than true or truncation above 10000 projects produce unknown/partial.

## Owner receipts

Provisioning is a separate operator action under #1083. The root-owned directory
`/var/lib/ocw-workspace-receipts` and ancestors must have no group or world write access.
Its fixed children `archive` and `repair` are mode 2750, owned by the respective
dedicated non-root operator UID with a read-only controller group. Keep runners out of
that group and both owner accounts. Each publisher replaces only its own latest.json
(0640, single link, max 2048 bytes). The controller only reads the projection.
Missing, malformed or mismatched records remain unpublished. The scope is the last
published operation, not current state. No snapshot read opens the vault or runs Git.

The archive owner calls `publishArchive(plan, action, operationId)` under the closed
maintenance window. The operation ID is the digest in the successful .done filename.
The owner verifies the original plan, marker, bundle and current location before
publication. The reader also matches project, queue UUID, generation and completed
attempt. A new quarantine refuses unresolved tracker holds. Recovery remains available.
The tools owner calls `node workspace-tools.mjs DIR publishRepair JOB_ID` to project a
signed repair job and matching terminal journal event from one SQLite transaction.
The SHA-256 identifies the bundle or requested tool image. Failed repair does not
prove installation. Only the tool name is exposed for host-wide maintenance.

Repeat publication of the same receipt is safe. A conflicting or older timestamp is
rejected. If a publisher dies, verify the owner process is gone and reconcile the
private journal and latest.json before removing a stale publish.lock in a closed
window. Never repeat the original move or repair to recover publication.
