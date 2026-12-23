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

## Stage 2D: automatic, independent fresh-origin grants (no archive reset)

The immutable initial gate and all historical dispositions remain unchanged.
A root-owned origin ledger next to that exact gate, `<gatePath>.origins/`,
can grant only newly created canonical cards. It has a root-protected
`policy.json` with these exact fields:

- `schema: 1`, `gateSha256`, `sourceMarker`: exact original immutable migration.
- `projects`: explicit subset of its registered projects.
- `publicKey`: Ed25519 public key PEM; independent private key root-only.
- `grantMs`: finite per-card dispatch window, maximum 24h.
- `trackerSiteUrl`: pinned HTTPS canonical tracker page.

Do not reuse the operator key, model key or worker read token as signing key.
Create the directory with root ownership, no writable group/world modes and
read/traverse permissions for the controller/provisioner; public policy and
signed records are root-owned and non-writable to them. Keep the signer,
independent canonical GET-only token and observation directory root-private.
The observation directory must be on the same filesystem as the ledger.
The issuer's root-private JSON spec contains exactly `auditPath` (original pinned
audit manifest), `gatePath`, `gid` (controller-readable group),
`observationDir`, `readerTokenFile`, `signingKeyFile`.

Run `node tools/queue-origin-ledger.mjs <spec>` as an operator-owned systemd
oneshot on a short timer (e.g. 15 seconds). The command never writes to the
TaskService, pauses/resumes the worker, resets archives, or runs a model.
A freshly created task must be observed via exact canonical GET while still open,
revision 1 and generation 0/null, after the original migration cut.
Then a separately observed queued generation 1 must match its identity,
project, body/title and creation time, with no claims or closure. A task
created and queued before any open observation remains held rather than
manufacturing a receipt. The issuer revalidates the archived inventory and
excludes every old dev ID, queue ID and diagnostic collision. It publishes
exactly one signed immutable record per new dev ID with a fixed new queue UUID.
No operator approval is needed per task within the preapproved policy.

The controller verifies signature, scope, task/row digests and deadline, then
adopts that exact record in one SQLite transaction with a durable identity
marker. Newly queued unproved rows remain held; they do not enable historical
seeds. The original seed window continues to expire normally. Every dispatch
still requires the independent supervised lane, current exact tracker row and
the existing canonical admission and execution guards. A changed revision,
project, body, queue generation, queue position, missing proof, expired grant
or any prior attempt cannot start through this path.

### Controlled successor generation (separate from fresh origin)

Do not reissue a fresh grant for an older or previously granted ID, including
a never-admitted attempt. A separate audited successor mechanism must verify
the original root grant, exact canonical closure/no-start and physical release
receipt; observe an explicit canonical withdrawal/requeue or another authorized
new generation; bind the new revision, generation and distinct UUID to the
predecessor proof; retain all archived and local history. Until implemented,
such tasks remain held. Unknown historical IDs must never be treated as new.

### Issuer read transport and protected mount durability

The dedicated origin issuer opts into at most two retries (three read attempts
total), with bounded 300/600ms backoff, for an independent canonical GET
transport failure or HTTP 5xx. Authentication/access and other 4xx, redirects,
malformed successful responses and every mutation remain single-shot. No
cached list or inferred proof replaces a failed exact GET. A failed scan
preserves the prior immutable open observation and does not issue a grant.

Under systemd `ProtectSystem=strict`, the public ledger and root-private
observation directory may be distinct bind mount IDs even if the device is
identical. Public signed records are staged inside the ledger's exact
root-owned mode0700 `.publish` directory and linked exclusively on that same
mount; observations are staged inside their own target parent. The controller
ignores only this validated private directory, not arbitrary entries or
incomplete records. Final files remain root-owned 0440 with one link; a crash
that leaves a temporary link holds the final record until a root operator
independently verifies no active issuer and reconciles that exact file. Never
overwrite or regenerate a prior queue identity.

## Stage 2E: audited successor only after canonical closure and physical release

An existing signed fresh-origin grant (initial new-origin seed or post-audit
record) may receive **exactly one next generation**, not a new identity for the
same generation. Enable the separate root-owned
`<gatePath>.origins/successor-policy.json` with
`{"schema":1,"gateSha256":"<original digest>","policySha256":"<SHA256 of JSON.stringify(parsed original policy)>","enabled":true}`.
This separate policy never changes a prior signed origin policy or record.
Do not delete it while successor history exists.

The same issuer timer then checks root-retained Stage2C retirement receipts,
the exact root enrollment, cached verified canonical closure and matching root
release permit, re-reads closure independently using the scope's authority
credential, and invokes Stage2C's root read-only released-reservation observer.
No successor grant is made for absent/ambiguous retirement, active processes,
unproved closure, previously used generation, or an arbitrary archived dev ID.
Only canonical `never-admitted` or `stopped` with an **unused** physical reservation released (null manager/PID and unused-revocation permit) are
eligible, bound to the exact preceding signed seed, claim and attempt 1.

The issuer must see the old generation in canonical `open` with no active
claim after retirement; then it must see the explicit new queued generation
exactly old+1, revision exactly previous observed revision+1, preserved project
and creation timestamp. For a never-admitted fence with task still queued,
withdraw it first; the issuer must see this open incarnation before requeue.
For a stopped return the canonical todo itself may supply the open proof.
If a user requeues too fast to observe open, it stays held. The issuer does
not mutate or requeue canonical tasks. Once a successor proof is independently
confirmed, issue and adoption are automatic within the approved project policy.

The signed successor record binds the prior seed digest, root retirement
receipt, fresh canonical authority receipt and fresh physical released
observation. It uses a different deterministic ledger filename and a new
queue UUID. The local queue preserves the previous terminal record, attempt
and marker, and adopts only if that exact old local cancellation matches the
root retired claim/scope. No old record can be revived when a later signed
generation exists. Unknown historical IDs and ambiguous old effects remain
held. This source is not live proof of a release, tracker requeue or execution.

## Stage 2F: append-only origin project policy epochs

This stage is independent of the initial pilot. Existing `policy.json` is epoch
0 and **must not be edited**. Existing fresh and successor records remain signed
against their original policy digest and public key. Do not create the new epoch
files until this newer reader/issuer and all required tools are installed.

The root-only `tools/queue-origin-policy.mjs` command implements a pointer as a
contiguous immutable activation-event chain, not an overwriteable configuration.
The latest event is the active issuance pointer. Each event binds the original
gate digest, its previous event digest, previous/current policy digest, revision,
operation and activation time. Its file is published exactly once; a gap or
mismatched hash fails closed. New policies are retained as
`policy-<sha256>.json` where SHA256 is over `JSON.stringify(parsedPolicy)`.
A root-private signer mapping is stored alongside observations; the private
key itself never enters the public ledger. The issuer and operator serialize
through the same root-private exclusive lock.

The original issuer spec remains unchanged. As root, with the **new** installed
source, run:

```sh
node /opt/opencode-worker/tools/queue-origin-policy.mjs status <root-private-issuer-spec>
node /opt/opencode-worker/tools/queue-origin-policy.mjs expand <spec> <root-private-new-policy.json> <root-private-ed25519-key.pem> <expected-pointer-revision> <expected-active-policy-sha256>
node /opt/opencode-worker/tools/queue-origin-policy.mjs rollback <spec> <previously-activated-policy-sha256> <expected-pointer-revision> <expected-active-policy-sha256>
node /opt/opencode-worker/tools/queue-origin-policy.mjs successors <spec> <expected-pointer-revision> <expected-active-policy-sha256>
```

Expansion requires the exact same gate/source and tracker page plus an explicit
registered-project superset of the currently active project list. A new signer
is allowed even if project coverage is unchanged. The new policy JSON uses the
same exact Stage2D schema; prepare it and its private signer under verified
root-only custody. Unactivated staged epochs are inert. The operator validates
the new signer against the public key, publishes the immutable epoch and private
mapping, rechecks previous pointer, then appends the single activation event.
Retry only with a fresh status (a crash before pointer publication can reuse
identical staged bytes). A crash-left empty `.policy-lock` is not auto-removed;
root must independently verify there is no live issuer/policy process before
removing that exact empty private lock directory.

Rollback is another durable event selecting a previously activated retained
epoch and its matching signer. It controls **issuance only**: past grants retain
their original per-card expiry and exact admission constraints. Do not delete
policies, public keys, events or grants. Retain old private signer keys securely
if rollback issuance is required. Existing grants are validated with their
original activated epoch and issuance time within that epoch's active interval,
never against the current pointer. New project observations must be after the
project's first approval. To stop already-issued grants, use the normal
independent controller/supervisor holds, not pointer rollback.

Successor opt-in is per epoch (epoch0 uses `successor-policy.json`; newer epochs
use `successor-policy-<policy-sha256>.json`). It is not inherited automatically.
A successor may link to an earlier epoch's verified retained seed only through
the same independently verified closure/physical release and new canonical
generation proof. Unknown historical IDs remain held.

**Independent execution policy:** expanding origin policy does not authorize
a candidate, gateway, model, route, repository path or side effect. Stage2B/C
root project policy and gateway registry must independently add the new project,
exact source ref, allowed write paths, checks, current gateway registry digest,
verified network/model capabilities and finite free/budget policy. Their own
versioned release/rollback and membership validation are required. Until those
are approved, a newly signed origin may appear pending but no lane can run it.
Origin epoch rollout never modifies the gateway registry or bypasses its exact
candidate, physical reservation, canonical admission and execution guards.

### Registered-only predecessor: no fabricated native attempt

A server registration can exist before a native role layout, broker grant or
local attempt exists. A changed immutable control version or expired registration
cannot be reused merely because its canonical card is still queued. This narrow
case is distinct from a physically reserved/released attempt.

The root independent closure procedure must preserve the exact original
candidate and actual authenticated registration, canonical `never-admitted`
fence/authority receipt, signed no-effect evidence, exact signed registry release
request and actual registry release/readback. It writes one immutable root0400
pool-signed envelope at
`/var/lib/ocw-supervised/native-abort-receipts/<admission-id>.released.signed.json`.
No fake broker receipt, native scope, or local attempt is permitted. The nested
root-signed `never-native-enrolled` receipt establishes pending local task,
zero attempts, zero broker rows, absent native paths, and an inactive draft
unit removed to manager not-found/PID0. Alternate evidence versions remain
archived; only the exact named rich envelope is consumed.

The issuer verifies both root pool signatures and the separately signed
registration release request against independently protected actual public keys,
raw physical receipt digest, original candidate/registry identity, root native
plan scope/version/controller key, server profile pins, and protected canonical
closure/release files. It freshly reads the registry through the pinned
read endpoint and verifies current native paths, unit, durable broker ledger
and pool absence before and after that read. It does not expose private
native-plan credentials in the ledger. Only then may the original policy's
registered-only proof participate in Stage2E's same explicit open-old-gen
and queued-old+1 observation. The root issuer never withdraws/requeues the
tracker itself.

Controller adoption uses one SQLite transaction: the original exact signed
pending record must still have zero attempts and unchanged task digest; mark it
cancelled/held with a distinct `migrationRegistrationClosure` marker, then
insert the new signed generation with its distinct queue UUID. If insertion
fails, the original remains untouched. A restart validates the complete
predecessor/marker and successor history; no attempt is invented. The
provisioner stops counting only the exact released candidate once the validated
signed successor is present. It never deletes the protected historical
candidate journal or assumes that missing native files alone imply release.

Enable successor processing through the active epoch's root opt-in, observe
the explicit open predecessor before requeueing, then let the issuer and
controller adopt independently. Restore a compatible source release on
rollback; older readers cannot understand the new evidence and must hold
rather than remove ledger records or replay the historical generation.
