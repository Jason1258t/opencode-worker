# Direct engineering lane — protected source rollout, not automatic enrollment

This version adds a narrow `bounded-engineering-v1` route for an expressly approved `.mjs` edit with dependency-free, exact named Node tests. It does not grant arbitrary code execution, main/release/deploy, generic Git shell, or blanket approval over the 19 projects. Ordinary bounded document routes retain their original contract. The two executor labels `main` and `freellmapi` can both use direct NVIDIA; the label is not a provider fallback.

## Release/bootstrap

`install.sh`, `update.sh`, and `updater-install.sh` now copy the runtime `src/{common,delivery,app}/*.mjs` using `copy-runtime-domains.sh`; the distribution checker requires these imports. The old installed updater cannot copy the new nested modules. Before installing this release, use the authorized owner/root maintenance path to **stage the new updater bootstrap** from the exact reviewed source revision and check the staged worker/updater imported modules. Do not select the new route in a partially installed flat tree. Preserve the prior release and state. The updated updater can still stage an old ancestor with no runtime src files. No running work is migrated automatically.

## Configuration and enrollment

Worker `ordinaryTaskService` accepts exactly `{engineering:true,projects:[...exactRegistry],refPrefix:"tfc:pack/pack:",url:"https://..."}` with `strictDirectPanel:true`, `nvidiaUnlimitedAdmission:{model:"nvidia/<exact>",transport:"opencode"}`, and no Pack credentials. Use a new owner-only stateDir, initially paused. The queue is read globally and sorted by canonical queuedAt/numeric devId. Existing single-project and observer markers cannot be reused. Each authorized project's `ordinaryEngineering` object has **exact keys** `{profile:"bounded-engineering-v1",dataPolicy:"public-source-and-card",devId,generation,expectedRev,sourceCommit,repository,files,requiredTools:["read","edit"],route:null}`. Other registry projects have no engineering profile until approved. `files` are sorted unique regular public `.mjs` paths, maximum six. Every scope is task/generation/revision specific; new generations need new grants, never replay historical local attempts. The source `ordinaryScopeDigest` includes repo/task/gen/rev in addition to the file/model scope, distinct from canonical engineeringScope SHA.

Create independent root enrollments for two different tasks/projects through the existing supervised authority protocol. `request.engineeringScope` exact descriptor digest uses `engineeringDescriptor`/`canonicalEngineeringJson` in `src/common/engineering-scope.mjs`; branch is `ocw/<project>/<devId>-<generation>-<attempt>-<invocation.slice(0,12)>` including the UUID hyphen. `documents.json` preserves the old shape, except `expectedFile:null`, actual public `.mjs` bytes and exact SHA per file, direct NVIDIA descriptor. Root validates all bytes against independently fetched source before readiness. `execution-pins.json` pair scope extends at index18, and protocols includes `engineeringEffect:'git-branch-created-v1'`. Server requires separate project-pinned role/admission/read-authority files for both lanes. Existing WSS CAS, supervisor, process witness, budget and consumed/terminal receipt checks remain in force.

For each root enrollment `/var/lib/ocw-supervised/<id32>/`, create root-owned mode0444 `engineering-route.json` with exact keys:

```json
{
  "schema": 1,
  "scopeHash": "<root scope sha256>",
  "engineeringScope": {
    "sourceCommit": "<sha40>",
    "repository": "<owner/repo>",
    "destinationRef": "refs/heads/ocw/...",
    "scopeSha256": "<sha64>"
  },
  "requiredChecks": ["unit-tests"],
  "adapterSha256": "<sha256 installed src/app/engineering-delivery.mjs>",
  "workerRevision": "<installed REVISION sha40>",
  "semanticUid": 1201,
  "semanticGid": 1202,
  "testGid": 1203,
  "semanticPublicKey": "<base64 Ed25519 SPKI>",
  "checks": [
    { "id": "unit-tests", "tests": ["test/example.test.mjs"], "minTests": 1, "expectedNames": ["exact objective test"] }
  ]
}
```

Tests are existing root-pinned source files, distinct from editable files, sorted and exact expected top-level TAP names/count; no external dependencies, nested tests, skips or synthetic syntax-only checks in this first profile. Choose only a project with an appropriate genuine test for the approved task; do not make a placebo test to start a lane. The test executor UID/GID must be distinct from all roles in both lanes and not a member of any protected/control group. `semanticGid` is the protected socket group, **not** the test executor group. Root semantic signing key is separate from all pair keys. The installed binary is checked against root-owned `/opt/opencode-worker/REVISION` and manifest SHA before admission and terminal signing. Do not refresh a manifest for an already active different revision.

Prepare these paths with root-reviewed custody, no symlinks:

- `engineering-writer/{objects.git,scratch,intents}` controllerUid 0700, private bare clone origin exact `https://github.com/<owner/repo>.git`; project-scoped writer credential only in controller engineering service. No generic Git token in runner.
- `engineering-reader/{objects.git,scratch}` effectUid 0700, separately provisioned read-only canonical GitHub credential; no writer or controller private key in effect process.
- `engineering-semantic` root:semanticGid 0750 and `mirror.git` root0700 containing the exact audited canonical source; offline Git object reads only. `engineering-test-jobs` root0755. `engineering-attest` effectUid:semanticGid 0750. Do not grant the test UID socket access.

`supervised-units.mjs` accepts each lane input with `engineeringManifest` matching the root route and emits the separate six `ocw-engineering-<action>-<id>.service` files. Their static argv is `/usr/bin/node /opt/opencode-worker/src/app/engineering-delivery.mjs <action> <id>`. Controller actions are `ready-writer`, `prepare`, `execute` (writer token and role15 pair key, controller TaskService token only for prepare/execute). Effect actions are `ready`, `serve-attest` (read-only Git token and role16 key). Root `serve-semantic` has only separate semantic signing key; `LoadCredential` paths are explicitly generated as `/etc/ocw-supervised/<id>/engineering-<action>/<name>`. Tests themselves get **no credentials**, isolated unprivileged transient units, private network, and a read-only input/whole project mount during code execution. A first non-executing materialize unit has writable work; both units must be independently drained, no other test UID actor. Root persists exactly one semantic intent and compact signed readback; unknown does not allocate/retry. Verified job bytes are removed after cgroup drain.

## Invocation / authority flow

1. Start `ocw-engineering-semantic-<id>.service` (root socket). Run `ocw-engineering-ready-writer-<id>.service`; root reviews and installs its signed stdout `/run/ocw-supervised/<id>/engineering-ready-writer.json` as root0444 `<root>/engineering-writer-ready.json`. Run `ocw-engineering-ready-<id>.service`: independent role16 verifies writer signature, separate canonical read clone/source and semantic mirror/tests readiness. Install output as root0444 `<root>/engineering-ready.json`. This receipt is short lived and scope-bound; it does not claim write permission or delivery. Start `ocw-engineering-attest-<id>.service` and existing admission/gate/observer/pair services. Verify proper native UID/cgroup/socket custody before unpausing.
2. Existing supervisor issues exact start/reservation, persist receipt before consume, publish active direct NVIDIA WSS snapshot, root dispatch permit, physically register model runner. The model sees only the approved source copies and read/edit tools. `ordinary-review.json` is candidate-only, bounded JSON; no agent shell/Git/token.
3. After independently observed completed and drained process, root `node supervised-review.mjs collect <id>` reconstructs actual code changes and artifact hash, writes root `operator/artifact.json`. Operator posts exact tracker report `ordinary-review.json sha256 <digest>` and saves root `operator/decision.json` with `reportId,scopeHash,approvedDigest`. Root candidate/decision must be same task and exact scope. Run controller `ocw-engineering-prepare-<id>.service`; fresh broker cgroup and canonical TaskService start inspection must match. It stages a single-parent commit in private Git plumbing, semantic-service executes actual pinned tests, returns `{effect,checkScope,semanticReceipt}`. Root installs output as `operator/engineering-prepared.json` root0444. No branch push yet.
4. Existing operator `review-approve` signs exact `ordinary-engineering-check-v1` ticket (full effect/commit/hash). Root installs `operator/approval.json`. Within the bounded 10s approval window, start `ocw-engineering-execute-<id>.service`: exact current claim + staged commit + semantic proof + operator signature, fsynced durable controller intent, one create-only destination CAS push. Independent read-only `serve-attest` fetches exact new ref, verifies source single parent, mode, delta and hashes, signs role16 receipt and ticket. `execute` output `{state:"verified",receipt}` must be copied as `operator/engineering-receipt.json` root0444. Unknown push/readback => hold and inspect exact existing intent; **never retry**. Production latency for existing 10s ticket still needs proof; no silent expansion of server TTL. A stale/unknown intent is not a no-effect proof.
5. Existing effect role `review-check` returns exact independently signed ticket (not a fresh arbitrary signature). Existing server paired `/reconciliation-check` must accept it, deferred checklist only. Root stores `operator/check.json`; read exact fence/report, store `operator/fence.json`. `node supervised-review.mjs effect <id>` verifies stopped process, actual candidate, original operator approval, independent signed Git effect and semantic receipt. Existing `review-witness` signs exact effect+artifact with `noIrreversibleEffect:false`; controller terminal pair remains signed and server checks historical acceptance. Verify canonical task `review` and exact external branch result; do not mark done/deployed. Release root lane only through existing proof. Physical cancellation/revocation remains supported; engineering terminal stop/no-effect release is deliberately held pending an independent no-effect recovery contract (server forbids stopped engineering success).

Native deployment and acceptance still require owner authorization, concrete root custody and real credentials + checker policy, one actual model invocation and real canonical delivery per selected project. Source-only fixtures do not prove these. Do not replay old queue, alter production to fabricate acceptance, expose real credentials or claim all 19 automatically deliverable.

### Optional existing scoped SSH deploy keys for the first two public projects

For the owner-confirmed existing GitHub deploy keys on `Jason1258t/tfc-scripts` (ID 173084881, Ed25519 SHA256:oKIl+FypBDxFsO/xJWZ8gVw6J97Ls5CXSeswqdqxetw) and `Jason1258t/tfc-server` (ID 173084875, Ed25519 SHA256:o94VICt1qnWXtrRX6CSNL91e/pBH5ZNZiUOXXPB26SU), the root engineering manifest may additionally carry:

```json
{
  "gitAccess": {
    "mode": "ssh-deploy-public-read-v1",
    "repository": "Jason1258t/tfc-scripts",
    "deployKeyId": 173084881,
    "keyFingerprint": "oKIl+FypBDxFsO/xJWZ8gVw6J97Ls5CXSeswqdqxetw",
    "knownHostsSha256": "<sha256 exact LF-terminated public host line>"
  }
}
```

The exact root-pinned host line is `github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl` with one LF. This is GitHub's published Ed25519 host key, not accepted from keyscan. Root independently compares existing local private key's public-only derived fingerprint with GitHub deploy key metadata and verifies repository is public; no raw key leaves the server. For each controller action the native LoadCredential paths are `engineering-git-deploy-key` and `engineering-git-known-hosts`, and the writer bare clone's exact origin must be `ssh://git@github.com/<owner>/<repo>.git`. Fingerprint mismatch, host line mismatch, wrong route, or unrecognized key ID hold. Only those two explicitly authorized repository/key pairs are accepted; rotation needs owner-reviewed source and new manifest. No arbitrary SSH config, agent, jump host, proxy or trust-on-first-use. Reader bare clone uses exact canonical HTTPS without authentication; it receives no writer credential and exposes no push adapter. If public read fails, hold, not fallback to broad credentials. Remaining pairing/effect/readiness guarantees stay unchanged. Omitting gitAccess preserves existing protected HTTPS token routes.

### Explicit temporary Sybil second executor

Only the two fixed identifiers `sybil/deepseek-ai/DeepSeek-V4.1-Flash-1214` (initial selection) and `sybil/deepseek-ai/DeepSeek-V4.1-Flash-1017` can be authorized. They are **not** a fallback chain: a different model requires a fresh exact task enrollment. Use `sybilFreeAdmission:{model,transport:"opencode",freeUntil:<Unix ms>}` and the selected project's `ordinaryEngineering.providerRoute:{provider:"sybil",model,transport:"opencode",freeUntil}`. The same exact providerRoute is appended to the canonical engineering descriptor and signed `request.engineeringScope`. It applies only to executorId `freellmapi` (historical second executor label; actual provider is Sybil). Main stays NVIDIA, with original scope/digest unchanged. `freeUntil` cannot exceed 2026-12-31T10:00:00Z (use Date.parse of the exact string). The grant/admission expires no later, no renewal or fallback is automatic. This is the owner-approved temporary free window, not a provider quota discovery claim.

The root gate endpoint is exactly `https://api.hub.sybil.com/v1/chat/completions`, and the only upstream credential is the existing protected gate `upstream` LoadCredential. The fixed runner gets just the synthetic local model.sock key under SYBIL_API_KEY; it never receives upstream Sybil credentials, external network, or generic provider configuration. No account credential should be active anywhere else while the supervised trial runs.

Owner provisions one shared persistent database, not one per task: `/var/lib/ocw-supervised/sybil-account` dedicated Sybil gate UID/GID0700, `account.db` same UID/GID0600, regular single-link file. Reserve this same gate UID/database for any later Sybil scope; do not replace, delete or truncate it. Root-owned scope file `/var/lib/ocw-supervised/<scope>/sybil-account.json` mode0444 binds exact protected values: `{scopeHash,accountIdentity,directory:[dev,ino],file:[dev,ino],initialize:boolean}`. Derive accountIdentity SHA256 from the exact upstream credential in root custody (do not print the credential); inode/dev from lstat. initialize true only for the first owner-provisioned empty database, false on subsequent enrollments. No database recreation on serve or automatic recovery. The gate enroll path initializes the DB and begins a conservative 60-second quiet period; wait for this before gate serve/ready (per-task gate deadline still applies). Alternatively owner separately initializes the pristine account DB through the same source validator in dedicated gate custody before enrolling the task. Root must preserve the identity across restarts, scope changes and 1017 re-enrollment; a new account/credential is not automatic.

Every physical dispatch reserves a durable SQLite row before the HTTPS call, at most eight calls in a rolling minute shared across scopes; unknown failed calls retain their reserve. Existing separate per-task call/bytes/output/time budget also remains. Any actual upstream 429 permanently holds that attempt's scope and records an account hold through Retry-After (minimum 60 seconds); the same scope cannot keep calling after that interval. Later exact scope must wait out account hold; no infinite retries. The gate reports real Sybil provider/model/transport to the direct Worker telemetry and admission projections. These source-level constraints do not establish native installation, current provider billing eligibility or live task success.
