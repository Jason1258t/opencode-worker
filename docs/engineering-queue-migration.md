# Engineering queue activation: root-owned migration cut

This is an offline root initializer, not permission to start jobs. The exact two tools are included by the installed release's `copy-runtime-domains.sh`; run from the verified installed release or identically pinned root staging, not a mutable working checkout. Preserve all
old controller databases/attempt artifacts as separate private archives. Do not
open their live SQLite files as copies. Obtain new checkpointed snapshots of
every historical/current queue and a complete direct TaskService snapshot in
an independently confirmed idle/paused maintenance window, including details
for uncertain effects. Follow `queue-route-audit.md`; use its exact manifest
and digest. Keep the original root-owned archive files, not just the summary.

Create root-owned, non-group/world-writable directories (all ancestors likewise)
for the snapshots, a **new, absent** stateDir under a root-owned parent, and a
separate root-owned runtime gate. Keep the audit and snapshots root-private
(mode 0600). A root-owned activation input is:

```json
{
  "schema": 1,
  "mode": "hold",
  "stateDir": "/var/lib/ocw-migrations/engineering-v1",
  "uid": 1001,
  "gid": 1001,
  "gatePath": "/etc/ocw-migrations/engineering-v1.json",
  "source": {
    "engineering": true,
    "projects": ["repo-a", "repo-b"],
    "refPrefix": "tfc:pack/pack:",
    "url": "https://canonical.example"
  },
  "capturedAt": 12345,
  "auditPath": "/var/lib/ocw-migrations/archive/manifest.json",
  "auditManifestSha256": "<exact manifest digest>",
  "auditReportSha256": "<exact full rerun report digest>",
  "seed": [
    {
      "source": "control",
      "queueId": "<original uuid>",
      "devId": 1080,
      "generation": 1,
      "project": "repo-a",
      "queuedAt": 12345,
      "rowSha256": "<exact audit row digest>"
    }
  ],
  "release": []
}
```

With UID/GID of the actual worker and capture time from the verified paused
snapshot, run `sudo node tools/queue-route-seed.mjs /root-owned/activation.json`.
It re-runs the audit against pinned copies and validates each exact seed, then
creates only the explicitly selected never-started rows in the new paused DB.
The original SQL/JSON bytes, UUID, generation, timestamp and metadata are
copied unchanged. The gate binds stateDir, UID, exact canonical registry and
source, audit/manifest/canonical digests, seed IDs, every known historical or
canonical held ID, and the complete ordered canonical projection. It is
root-owned (readable only by the worker group), and the DB carries its exact digest. `GET /migration/queue`, local status and the authenticated Worker snapshot expose the complete pinned canonical cut, per-row hold disposition and original seed UUID only where actually present, archive source IDs/digests and historical record count. This is a separate read-only projection, not an executable waiting list or a synthetic attempt history. The site can continue showing the canonical TaskService queue; no replacement UUID is generated for unseen rows. The initializer never modifies
old DBs, archives or the tracker. If interrupted, preserve the partial directory
and inspect; no overwrite, no retry in that directory.

A global conflict or unattached evidence forces HOLD and cannot be waived
by listing a seed. Individually safe-looking rows may be copied while held,
not launched. Only a fresh complete conflict-free audit may request
`mode:"release"` with an explicit nonempty subset of eligible original UUIDs;
this still initializes paused. A separate independent reconciliation of
unknown effects/collisions is necessary before any global HOLD can be
released; this tool does not invent a waiver or relabel history.

Set root-controlled service env `OCW_ENGINEERING_MIGRATION_MANIFEST` to the
exact generated gate file and choose the matching engineering stateDir.
Startup rejects missing/tampered gates/markers, mismatched source, extra DB
rows or altered held seeds. A held controller observes but never opens the
supervised launch pool; local resume, queue assignment and task mutations
cannot bypass it. A release must have a fresh direct queue read matching
the exact canonical cut (same project, generation, timestamp, order); only an
already reserved exact seed may disappear from that list. Unrelated change,
stale read, network error or the 15-minute capture deadline holds new
dispatches until independently revalidated. Existing supervision must still
verify the actual current claim, consumed permit, semantic checker, and
terminal receipt. No new UUID is manufactured by engineering synchronization;
new or changed rows require a separately approved migration/reconciliation.

For the known B1 backlog, #944 generation 3 and #1024 generation 2 have
uncertain prior execution/claim effects; #1020/#1052 also have historical hold
evidence. Preserve them without automatic adoption. #1078 (JAR acquisition and
pack configuration/recipes), #1079 (host NeoForge test-profile update), and
#269 (modpack economy research) currently have no verified canonical project;
keep them unassigned, never silently resolve them to Pack or site. #1080 and
#1133 may be explicitly selected only if a fresh archived audit independently
confirms their original UUID/generation/metadata. The earlier redacted global
HOLD receipt is evidence, not sufficient activation input.

## Explicit new-origin canary cohort (does not release legacy holds)

When old history has a global HOLD, a newly **created** owner-authorized canary
may be admitted as a separate cohort, not a legacy migration candidate.
Use activation `mode:"new-origin"` with `release:[]`, at most two explicitly
listed new tasks in distinct approved projects, and these extra fields:

- `historicalCutAt`: independently recorded prior audit cut time in epoch ms.
  Each canary's authoritative creation time must be strictly after this cut.
- `historicalFence`: `{receiptPath,receiptSha256,reportSha256,sourceCounts:[{id,count}]}`.
  Keep the exact verified prior redacted audit receipt root-private and pinned.
  The initializer compares prior report ID, all four historical source identities
  (control/control-direct/control-pair/control-1173), prior total and precise
  per-source counts and known relevant local row identities/status/attempt
  evidence to the newly preserved complete snapshots. Byte-different backup
  digests are exposed explicitly in the gate; they are not called equal.
  The root owner attests the timestamp and continuous old-controller pause.
- `trackerSiteUrl`: exact HTTPS task page base for new local task labels.
- `newOrigin`: one entry per approved canary
  `{devId,project,generation:1,queuedAt,receiptPath,receiptSha256,titleSha256,bodySha256}`.
  The receipt is a root-private combined direct TaskService proof
  `{schema:1,kind:"task-service-direct-new-origin-v1",origin,openObservedAt,queuedObservedAt,open,queued}`
  with the **actual raw** server response captured after creation while still
  open (rev1, generation0/null, no claim or outcome) and the actual direct GET
  after first queue (generation1, higher rev, no claim or outcome, workerMayTake
  true). The open card may be workerMayTake=false. Both must identify the same
  canonical TaskRef, project, creation timestamp, title, body, kind and area.
  Root verifies the original saved open-receipt pin before combining; queued
  proof and capture timestamp must match the fresh canonical ordered cut.
  Title/body SHA256 pins are explicit operator-approved content identity.

A new-origin task must have **no known historical local dev ID** in any of the
fresh complete four archived snapshots, no mismatched JSON identity or orphan
evidence matching that ID, and no presence in the prior canonical/known-local
receipt. Merely absent from local history never grants authority. A root-only
persistent sibling `new-origin-ledger/` under the fixed migration state parent
reserves each exact TaskRef/UUID once with exclusive creation and fsync **before**
initializing the new database. Never delete or relocate this ledger; a failed
bootstrap consumes the reservation and needs independent reconciliation, not
another UUID. The root initializer alone generates the new UUID, returns it
with the exact project, first generation and revision for supervised enrollment,
and starts paused. Do not initialize a new state prefix to bypass the ledger.

The gate's release list in new-origin mode consists only of those newly
reserved canaries; all old seeds including #1080/#1133, all prior uncertain
effects, and all unassigned projects remain held. Fresh assigned canary rows
without actual creation proof are shown in the canonical projection as
`lineage:no-local-record`, no UUID, never launched. Known older generation or
ambiguous identity remains `lineage:local-history-hold`. A separate prior audit
proof supports creating the canary before the next owner-operated fresh archive
copy, while preserving all source DBs and not pretending the copies were made
earlier.

New-origin enrollment may take up to 60 minutes from the fresh canonical
capture; the normal root supervisor grant, fresh direct queue TTL and exact
canonical revision/creation time still gate actual execution. Any changed or
missing unrelated row holds new dispatch; no retry or replacement UUID after
an expired gate. This is not a blanket release of global historical HOLD.
