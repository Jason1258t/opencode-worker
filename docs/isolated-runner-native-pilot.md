# Isolated actual runner pilot: not wired

This branch is a source/CI feasibility test for the separate host-UID
prerequisite of #1038/#1046 and controller-only authority of #1048. It changes no
production `Executor`, installer, systemd template, queue or configuration.
The test refuses non-GitHub-hosted CI. It uses two disposable Linux accounts,
root-owned code copied from exact checked-in source, and temporary runtime-only
units for one fixed command. The controller actor cannot select or invoke a
root command, file, arbitrary unit, URL, environment or argument vector: it
writes a bounded typed request to one kernel-confined inbox.
The allowlist is one synthetic project/dev ticket/generation/attempt profile
and four disjoint fixture request IDs, not production credentials or IDs.

The runner systemd unit has distinct host UID, no new privileges, strict
filesystem protection, private user/network namespaces and a private
controller health sentinel. The fixed command invokes Node with the existing
actual `runner.mjs` pilot fixture. Its tracker and model-command substitutes are
local loopback children inside the same isolated namespace; no external
request or production credential is used. It proves literal task/attempt
binding as carried through the actual runner, validated Markdown output, and a
stdout-only attempt failing without retry, plus command-shaped admission
rejection, supervised restart and independent controller health. A proven
synthetic exit/result does not authorize or certify a production task.

## First missing production prerequisite

`Executor.start`, `inspect`, `stop`, `journal`, `mode`, cgroup/UID liveness
and existing resume paths currently target the controller's user systemd
manager. Changing only start to a different UID would misroute controller
operations or retry an uncertain start. No code change here selects this path
from the real dispatcher.

Next source work before owner action: define an explicit default-off backend
binding that covers start, exact terminal readback, controller restart/resume,
cgroup stop/drain, bounded diagnostics/resource mode and fail-closed fallback
through one root-provisioned scope. Require a commit-before-dispatch record
with immutable admission and invocation identifiers. Unknown, unsupported or
unauthorized state may block, not silently route to the legacy UID. Verify
workspace, private config, tool/CDP and tracker token boundaries in the same
effective production profiles without any publisher token. Once all enabled
paths show custody and durable controller reconciliation under that contract,
the host owner must authorize the exact fixed service, account and group
provisioning and drained cutover. Then #1038 can use an independently isolated
publisher, approved HTTPS ingress and scoped key after the first full trusted
day; source/CI evidence alone does not close either card.

## Single enrolled lifecycle pilot

The lifecycle spike adds a separate `IsolatedPilotExecutor`. It is disabled
unless explicitly constructed by the synthetic fixture and never called by the
ordinary dispatcher. The profile admits exactly one fixture tuple and one ID
per mailbox. It has no switches for runner program, arbitrary paths, resource
changes, account, environment or endpoint. The fixture uses a root-provisioned
fixed service with a hard time/resource bound; starting a job does not confer
OS service-control authority.

- Start enqueues once by fsync and atomic no-replace publication; the fixed
  service claims before invoking the runner. Identical replay reads state and
  differing frames are rejected. The claim is not deleted on forgotten or
  interrupted invocation: restart without a terminal receipt holds rather than
  redispatches or falls back to the shared UID.
- Inspect/finalize require exact identity and a result owned by the enrolled
  runner, paired with a durable claim. Finalization writes one exact
  acknowledgement and retains all replay tombstones. Journal is typed evidence
  only; fixed normal mode is supported, other modes are rejected. Cancellation
  records a bound intent, checked before dispatch and after bounded execution;
  pending or uncertain termination is never represented as cancelled. The
  operation does not accept a unit name or send signals under controller UID.
- Result provenance is bounded to the fixed trusted fixture command. UID and
  file ownership are **not** evidence against arbitrary child code with the
  same UID and write access. The production path needs a result authority
  inaccessible to arbitrary script/model subprocesses, cgroup reaping proof,
  a running-cancellation contract, and controlled workspace/API access; until
  then no production selection, transparent resume or fallback is supported.
