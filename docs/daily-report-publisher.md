# #960: durable outbox, runtime not wired

`DailyReportPublisher` is a controller-side unit, not a live service. By default it is off: no database, timer, credential or request. No `serve.mjs`, configuration environment, or runner is connected to it. A future host may drive `tick()` only after a separately reviewed transport, runner isolation and authorization.

- A tick considers the last completed calendar date in the configured time zone (no retrospective rebuild of days without a row). It reads metadata via the injected source only when no sealed row exists for the canonical key. The first envelope is committed to SQLite before any transport call. Retries reuse those exact bytes and never read new metadata for the same row.
- The outbox admits up to eight pending rows, has a single time-bounded claim and fences late replies by attempt number. It retries network, 408/429/5xx and malformed success up to six attempts (deadline seven days, capped backoff and optional normalized Retry-After). 200 requires `existed: true`, 201 requires `existed: false`, both require the canonical receipt ID. 409 stops the affected row; 401/403 creates a durable publisher hold (including across restart), with no automated exit. Terminal payloads are removed after 30 days; the authorization hold itself is separate and carries no payload. Restarts do not regenerate an existing day's payload. No model calls are involved.
- The injected adapter receives `{ method, path, body, redirect, signal }` and returns `{ status, body, retryAfterMs? }`. It must enforce the abort deadline and disallow redirects/fallback; local tests pass only synthetic bytes over loopback. It must not log raw requests or response/error bodies.

## Required before real transport or activation

Server-side scoped #1046 source accepts HTTPS + exact raw `POST /dev/daily-reports` (no trailing slash or query), dedicated `X-TFC-Daily-Report-Authorization: Bearer …`, no generic `Authorization`. A separately approved broker or service identity must supply the scoped header without revealing the credential to this module, the runner or the model. The same UID/controller capability and file access must be checked explicitly: mode 0600 or leaving a token out of an environment is not proof of isolation. Do not mount or provision a key until the credential boundary between service and runner, exact egress, proxy header forwarding and redaction, revocation, and rollback are proven. No broad Pack key fallback. Stop the publisher and revoke the key before rolling back the scoped server path.

The fixture verifies SQLite seal, concurrent claim, lost response, exact replay after restart/process exit, retry limits, conflict, and authorization hold. It does not prove a running deployment, actual credential custody, proxy handling or server ingress. These remain separate acceptance.

## Optional Linux wiring (#1046)

The historical description above applies to the reusable outbox. The optional
`deploy/daily-report/` units add a distinct systemd oneshot and one timer; the
main installer/updater does not install or activate them. The controller's
`OCW_DAILY_EXPORT_TZ` (absent by default) emits only a bounded typed snapshot at
`/var/lib/ocw-daily-inbox/report.json` for the preceding local date. It does
not write a delivery database or open a network request. Export once per date per
controller lifetime; restart may replace the input, but the publisher never
reseals a day already in its SQLite. Missing/stale/malformed/overflowed input
does not create an empty report. Prior sealed backlog may still retry.

Enable only after staged acceptance and explicit owner approval:

1. Verify the exact Pack release serves the restricted POST, including forwarding
   only the required scoped header, no secret logging and neither redirects nor
   route fallback. Prepare a dedicated short-lived, revocable publisher-only
   credential using the server's штатная CLI. No ordinary worker/admin key.
2. Provision the **separate** non-login system user/group `ocw-daily-report`
   (not the worker UID). The only shared filesystem object is its read-only
   metadata inbox: setgid directory `/var/lib/ocw-daily-inbox`, group
   `ocw-daily-report`, mode 2750, owned by the controller service UID. The
   publisher must not be added to the worker's groups. Verify it reads the inbox
   but not worker DB/runner state; verify the worker/runner cannot read the
   credential path, systemd credential copy, publisher SQLite or root-owned
   service/code paths. No systemd/capability/sudo grant to the controller.
   Fail closed on installations where runners can write as the exporter or
   reach the exporter DB/inbox: distinct verified OS identities, files and
   groups are a prerequisite for production, not just different strings in
   configuration. The publisher rejects equal or missing UIDs and accepts only
   regular inbox files owned by the configured exporter. Shared-UID deployment
   is unsupported: a validated envelope alone does not attest its origin.
3. As host owner, install matching reviewed `daily-report-service.mjs`,
   `daily-report-input.mjs`, `daily-report-publisher.mjs`, `daily-report.mjs`
   beneath root-owned `/opt/ocw-daily-publisher` (not any worker-writable
   worktree, release symlink, or state directory) and install units as root.
   Confirm `/usr/bin/node` is the approved Node ≥24 and verify the units.
   Use root-only `/etc/ocw-daily-publisher/pack-daily-reports` (raw scoped
   token without a Bearer prefix). The environment file defines
   `OCW_DAILY_PUBLISH=1`, `OCW_DAILY_REPORT_TZ` (must match export TZ), and
   `OCW_PACK_REPORT_ORIGIN` (exact HTTPS origin, no slash/path/query); it
   also sets `OCW_DAILY_EXPORTER_UID` and `OCW_DAILY_RUNNER_UID` to the verified
   distinct numerical IDs and never contains the credential. `LoadCredential` supplies it only to the
   separate service. Enable metadata export on the controller through its
   operator-owned drop-in. Pick the actual approved HTTPS origin; egress is the
   fixed POST via ordinary certificate/hostname verification.
4. Only after checks and explicit opt-in via `/etc/ocw-daily-publisher/enabled`,
   run the service once and confirm exact Pack receipt and authenticated portal
   read. Verify timer next-run, isolated failure, restart/receipt reuse; never
   use production report evidence to run a different second attempt. CLI output
   logs only outbox state and a bounded reason code.
5. Rollback: stop/disable timer and oneshot first, remove enable marker, revoke
   scoped key before reverting receiver, disable controller exporter. Preserve
   isolated outbox and receipts; don't remove or change worker queue/DB.

### Selecting an authoritative producer on the installed Pack contract

The pinned Pack `c4f3d68b` does **not** have a sufficient authoritative daily
attempt ledger. `worker_start_receipt` has one current row per task and is
rejected after status/revision/assignment or generation change; it is not a
terminal outcome or acceptance. The worker snapshot is a bounded replaceable
worker submission, not authoritative retained history. Generic reports are
uploaded artifacts, and `daily_reports` is the output, not a source. Do not
derive an apparently complete report from established task status, snapshot
history, uploaded artifacts, or receipt times alone. A later durable terminal
event ledger would be a separate contract and is not required for this wiring.

Existing ordinary and sandbox code call `systemd-run --user`; namespace
`PrivateUsers=yes` does not prove a distinct host UID. In particular, ordinary
runner presence/fallback currently filters `/proc` to the controller UID. An
operator must stage the isolated mode on disposable attempts before relying on
it. A dedicated publisher or root-owned file alone does not make input from a
shared-UID controller and runner trustworthy.

**Bounded rollout order:**

1. On a disposable worker lane, verify an already supported distinct runner
   launch service or stage a narrowly scoped fixed runner unit/backend. No
   general-purpose privileged command broker. Keep original worker functional as
   rollback. Validate normal and sandbox paths, executor fallback and resume,
   cgroup stop/cleanup, immutable task IDs, permitted worktree and artifact
   handoff, CDP group policy, network and tracker confidentiality. No production
   switch until every enabled runner route, including fallback, cannot write
   exporter state/inbox or act as exporter. A separate service running as the same
   UID does not count, and a single isolated slot on a mixed-trust exporter does
   not count.
2. On production, only an authorized operator can provision verified accounts,
   groups, isolated runner launch, root-owned reviewed publisher code/service,
   and establish a clean cutover between trust domains. The first reportable day
   must be a **whole** civil day in that audited isolated regime. Set
   `OCW_DAILY_FIRST_DATE=YYYY-MM-DD` (same configured timezone) and start with
   fresh publisher state for a new trust domain; prior state is a retained
   archive, not live input. Before that day has completed the entrypoint does not
   open credentials or an outbox. No backfill of earlier shared-UID history.
3. Independently validate the chosen exact HTTPS ingress: accepted request
   forwards the dedicated header only to the scoped Pack endpoint, and logs
   (proxy, upstream access/errors, service and TLS terminator) omit it; no URL
   token/redirect/fallback, generic authorization unchanged. The legacy proxy is
   known to **strip** that header, not a usable ingress proof. Use a disposable
   stage first; any production proxy edit and issuance of the short-lived scoped
   credential are separate host-owner/security actions. Do not log either in
   smoke output.
4. Only then enable; record one actual scheduled sealed delivery and optional
   safe replay with a matching receipt, authenticated portal read, resulting
   service/timer/queue states and smoke across both owners. On failure disable and
   revoke before any scoped receiver rollback, preserve committed receipts and
   publisher SQLite. Credential-authority faults must not silently clear the
   durable hold or generate new bytes for an already sealed row.

The Linux CI OCI fixture has no external network, uses disposable UID changes
only inside the container, mounts checkout read-only, and tests actual processes,
POSIX ownership and mode, three distinct identities, and the production
entrypoint with a dummy credential and durable outbox. It does not install a
system unit or change the runner host, and it does not prove the actual
`systemd` credential copy mount, production UIDs/groups, TLS ingress, or live
timer/portal.

### Native fixed-command staging gate (not an Executor backend)

`daily-report-native-boundary` uses only disposable GitHub-hosted Linux with a
real systemd system manager. It proves one controller-owned typed inbox can
trigger a root-provisioned **fixed** unit without the controller executing
sudo or selecting an executable, command, argument vector, unit name, or
destination. The unit runs as a second host UID, keeps a private user/network
namespace and standard sandbox properties, writes only its bounded result,
and is observed by the controller. An unexpected command-shaped input is
rejected with no result for that ID; a supervised fixture restart and a later
normal filesystem-triggered request succeed. An independent controller health
sentinel and the manager still respond. The earlier OCI proof separately covers
the third publisher UID and production publisher entrypoint.

This is the smallest viable primitive, **not** a wired production runner. Do
not install these CI units on a worker host. Existing `Executor.start`,
`inspect/stop/journal/mode`, `SandboxBackend` and resume all use the user
manager's dynamic units and currently do not speak this narrow handoff.
A real pilot may reuse only a fixed system-unit entrypoint with short typed
attempt IDs, exact allowlisted project/task admission, no root shell and a
controller-observed terminal result bound to the same admitted attempt. It
needs a durable per-attempt record before launch, duplicate/foreign result
rejection, independent liveness/fencing, controlled workspace and credential
handoff, and coverage of all enabled execution/fallback/resume routes. The
fixture's result is runner output, not proof of terminal acceptance. An
operator must provision or approve the exact production unit/accounts and
drain the old shared-UID cohort before the first full trusted day.

The native CI job also stages the publisher service with temporary identities,
paths, Node 24 and a private network. It checks missing credential refusal,
a synthetic systemd credential copy during startup, access denial for runner
and controller, and an empty inbox blocking publication. No timer is started.
This does not certify day coverage, a production proxy or live identities.

For systemd copies with mode 0440, Linux requires the distribution acl package
at /usr/bin/getfacl. Only root:root with the exact read-only named publisher
ACL and no group or other access is accepted. Missing tooling or additional
entries fail closed. The check uses the open descriptor, never the token value.
