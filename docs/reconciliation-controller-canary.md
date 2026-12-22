# #1048 isolated controller witness consumer

This source-only adapter is unreferenced by production and defaults off. It extends the existing sealed receipt outbox with one explicitly allowlisted admission and one previously enrolled launch. No runner result or report prose can attest completion. No credentials, account changes, service configuration, grants, routes or scheduler hooks are provided here.

The composed controller must own both SQLite stores, create them under its private UID/storage and retain them through restart and rollback. The controller registers the launch while the positive independent systemd launch evidence is available: the exact pilot admission, boot, invocation, cgroup and PID, plus the Pack accepted ordinary-start receipt tied to controller-selected queue generation, attempt, task, project, profile and revision. A terminal record observed later can only match that frozen binding. The injected readWitness must read protected durable data from the independent witness under a distinct UID; its shape matches isolated-terminal-witness.mjs as authored in witness spike 423821f643149fc767540d852be03a4c32266002. This spike and its success phase are synthetic, not a production trust provider.

The independently scoped effect receipt must bind that same identity, including runner invocation, and the original Pack evidence fence. In the fixed canary, successful terminal proof also needs the independently verified mandatory checks and verified or explicitly not-required delivery; the report ID must be corroborated. Definitive process failure alone cannot return a task: a separate authenticated proof must confirm there was no effect to reconcile. The launcher/materialized evidence reader and effect reader must not use a model or runner's own UID, SQLite, or logs as authority.

A matching proof seals one intent. The controller never re-fences an intent, reclaims or restarts a task. A terminal outcome may be read back after Pack commits even if the request times out. Delivery reserves an attempt in the ledger before sending, under a recoverable lease; transport max time must be strictly below that lease. Default budget is two sends, after which only exact receipt read-back is allowed. Conflicts, an unexpected receipt, unresolved uncertainty and the proof deadline hold the row durably for an operator. Logs should use the state/reason only, not the admission or credential. Keep the one-row ledger and existing outbox durable; no automatic deletion/rotation while a Pack receipt can be read back. A later canary needs a separately provisioned scope and ledger; preserve archived identities during rollback.

Source acceptance: targeted fixtures model exact independent witnesses/effects, rollback-free immutable fence/outbox, stale/cancelled or wrong-identity rejection, concurrency reservation and bounded retries. Existing paired HTTP CI separately proves Pack same-revision human changes and transport response loss. Before real opt-in: prove dedicated UID and protected evidence reader custody, route-scoped Pack principal (not a generic worker key), machine-local trusted effect validation and persisted evidence construction, one separately approved canary, verified hold/rollback and no altered ordinary scheduler behavior.

## Ordered control extension

An explicitly ordered canary composes the v2 Pack protocol only. The controller durably enters stopping before revoke I/O, blocks further sends/resealing, and reports an unconfirmed stop until Pack acknowledges the exact irrevocable revoke (or returns the already committed exact terminal receipt). Do not wire a real stop action to local-only queue flags for an ordered pilot. Guard time is Pack-owned and the v2 URLs are distinct; a stale armed request cannot fall back to v1 in any supported adapter. Receipt readback and retries always use the original exact intent.

Enabling this remains out of scope. The controller deployment must use a separate Pack-route-scoped identity and wire routine stop/hold/reassign paths to the same Pack control transaction. If a rollback predates v2, disable the pilot scoped routes before replacing Pack, retain enrolled rows/outbox and resolve any in-flight reconciliation. A stop that never reached Pack cannot be promised to win against a prior commit.

## TaskService transport

`task-service-reconciliation.mjs` exposes an isolated adapter for a controller with its own OCW site-role
credential identified by `OCW_RECONCILIATION_KEY_ID`. Never supply this credential to the daemon or use the
daemon token for reconciliation. The adapter takes the OCW origin, one TaskRef, numeric task ID and the
original start request including project, note and optional branch. It exposes only the ordered v2 protocol
and recovery inspection. It cannot issue a launch. The transport timeout is three seconds per HTTP request.
Keep the controller lease longer than the entire multi-request delivery.

`registerTaskServiceAdmission` requires an independent protected live launch reader returning
`{ref,devId,launch,request}`. The two reads bracketing the remote inspection must match exactly.
The controller validates the launch and the lower-case holder `ocworker` against its fixed scope before
recording. Recovery inspection cannot reconstruct an expired live launch or authorize execution.
The controller still requires independent terminal and effect evidence. Production deployment of these
readers and the transactional queue exclusion verifier is tracked under #1089. This adapter does not wire
the runner's success, log or local state into the trusted evidence path.
