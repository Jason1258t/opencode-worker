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
