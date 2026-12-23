# Gateway registry V1 (#1184, first source increment)

The gateway registry represents **configuration only** and is not an admission,
catalog validation result, or evidence of quota. The current bounded launch
protocol and protected model relay remain unchanged. The registry is not read by
production dispatch in this increment.

The intended root-authored file is `/etc/ocw/gateway-registry.json` (root-owned,
single-link regular file, mode 0444, root-owned non-writable parent directories).
The reader returns both validated inventory and the SHA-256 of exact file bytes.
The registry may contain opaque secret references but never API keys. For example:

```json
{
  "schema": 1,
  "revision": 1,
  "gateways": [
    {
      "id": "router-a",
      "label": "Personal router",
      "protocol": "openai-chat-v1",
      "baseURL": "https://example.invalid/v1",
      "secretRef": "router-a-key",
      "networkProfile": "provider-tunnel"
    }
  ],
  "providers": [
    {
      "id": "upstream-a",
      "label": "Upstream A",
      "gatewayId": "router-a",
      "parentProviderId": null
    }
  ],
  "models": [
    {
      "id": "model-a",
      "label": "Model A",
      "providerId": "upstream-a",
      "upstreamModel": "organization/model",
      "tier": "A",
      "freeUntil": 1798720000000,
      "taskTokenLimit": 15000
    }
  ],
  "executors": [
    {
      "id": "executor-a",
      "label": "Executor A",
      "enabled": true,
      "modelIds": ["model-a"]
    }
  ]
}
```

All IDs are stable and independent from display labels. Provider parent links
may nest within one gateway. Distinct providers can publish the same upstream
model identifier. Executors can share providers/models without sharing an
executor identity. A disabled executor or expired configured free window is
not resolved. An explicit expiry in this file is merely a policy ceiling; it
does not establish that the account is free or available.

`openAICompatibleEndpoints` produces exact Chat Completions and model catalog
URLs from the configured API prefix. HTTPS is required in registry data. The
existing FreeLLMAPI loopback compatibility lane uses an explicit isolated
exception only at its old call site. NVIDIA/Sybil legacy exact endpoint routes
now share this factory and still run through the existing protected
`createQuotaRelay` (stream/usage/error telemetry, tools, auth, raw request
constraints, budget journal; no redirect following). No existing admission,
secret source, model allowlist, expiry or quota behavior has been changed.

Remaining before general ordinary-task activation:

1. Verify model catalog/generation/tools and free-account evidence through the
   authorized network profile; the root policy must bind the credential, endpoint,
   provider path and verified model/account limits to the registry revision/hash.
2. Generalize protected scope generation and admission transactionally; existing
   per-attempt fences and unknown-effect holds remain authoritative. Do not let a
   user-editable queue or this registry create its own dispatch permit.
3. Extend the protected relay and model environment from legacy slots to those
   verified routes. Same-tier fallback requires a fresh approved free route and
   reservation, never an implicit paid route.
4. Generalize pool/control/projections on worker, independent server and site;
   preserve old snapshots as a read-only compatibility contract. Neither this
   registry nor a displayed third executor constitutes successful dispatch.

## Stage 2A: protected candidate materializer

Instead of manually constructing a project configuration and v1 request for
each task, the source now contains a root project policy reader/materializer.
The policy file is `/etc/ocw/engineering-project-policy.json`, with the same
mode/ownership rules as the gateway registry. Its exact registry byte digest,
project, canonical repository/main ref, allowed public source paths, known
semantic checks, approved executor/model/network routes, and bounded lease
duration are pinned. The root-only composition entry point
`prepareProtectedEngineeringCandidate` requires independent verified readers
for fresh canonical queue data and source, model/tools and free-only evidence,
plus the existing archival migration gate. None of those inputs can be
supplied by the runner. V1 continues to use the exact legacy executor identifiers
because the protected server/start and engineering descriptors currently reject
other IDs.

The materializer emits the existing v1 `ordinaryEngineering` profile, wire
request and descriptor digest, and a fresh random admission/claim/invocation
identity. It persists one write-once candidate in a separately installed
root-owned `/var/lib/ocw-supervised/candidates` directory. The key is the
canonical queue UUID, dev ID, generation and attempt. The same still-valid
candidate is replayed rather than minting again; changed, expired or unknown
incarnations hold until canonical reconciliation. No historical task or
reservation is altered. This is a staging operation, not a launch permit.

### Next operational work (required, not implemented)

- Implement the independent reader inside a single root-managed provisioner.
  Fetch canonical TaskService row and queue, verify project/source ref and
  public file eligibility from the canonical checkout, validate registry
  catalog and route evidence; do not read model-provided commands. The
  provisioner calls the candidate materializer for eligible tasks, then creates
  the existing protected unit/credential/role/enrollment manifests using
  fixed root-installed templates, independently verifies native readiness,
  and records exact candidate digest and provisioning state. Resume interrupted
  provisioning only with proof of no side effects; never recycle IDs.
- The independent TaskService backend needs a scoped registration endpoint
  authenticating a dedicated provisioner principal, checking the canonical row
  revision/generation and signed scope, and atomically reserving the
  queue/attempt/executor unique binding. The registered lease expires without
  implying no start; release only on authoritative never-admitted/durable
  no-effect or independently confirmed terminal receipt. Existing manual
  enrollment is compatibility only.
- Introduce a versioned pool membership record which can add or retire cohorts
  while retaining active/recovering lanes and forbids shared runner identity,
  concurrent canonical claims, changed active descriptors or unproven release.
  Root provisioning must not blindly overwrite the immutable old pool marker.
- Add a new audited post-migration queue policy, retaining prior held task IDs
  and generation evidence while validating fresh canonical queue incarnations
  and routing continuously. Do not weaken the existing exact archival gate.
  The materializer deliberately depends on it until the successor is accepted.
- First live acceptance should use **two** ordinary tasks on different verified
  free routes chosen from the ordinary queue, without manual per-task root
  intervention, then submit and complete another queued task after a slot
  releases. Test an unknown start, restart, duplicate request and expiry as
  negative cases, not by repeating costly inference.

## Stage 2B: native provisioner and server CAS composition

The opt-in, root-only `engineering-provisioner.mjs` now performs candidate
selection and native preparation, not merely registry parsing. The service and
timer in `deploy/engineering-provisioner/` are separate installation artifacts;
they are not enabled by updating Worker source. It uses a dedicated read-only
TaskService token, root registration signing key/token and mandatory approved
Git transport credential. A fixed `setpriv` child drops to the existing
controller UID/GID with supplementary groups cleared before opening the local
SQLite queue read-only. The canonical queue and exact audited migration gate
remain authoritative. The project main ref is independently resolved at the
canonical public GitHub URL over the approved proxy, and the isolated root-owned
mirror advances only by a normal non-forced fetch. Only checked ordinary blobs
and root-approved files are read. The queue is rechecked after preparation.

Root configuration `/etc/ocw/engineering-provisioner.json` pins the existing
source/queue state directory, controller UID/GID, protected migration manifest
and mandatory proxy. Root-owned 0444 `native.json` under
`/etc/ocw/provisioner/native/<executor>/<project>/` contains the already
provisioned role IDs/groups/port/public keys, primary GIDs, checked Git access,
exact existing route policy, installed Worker revision/adapter digest and
canonical acceptance criterion. Secret template files in that same private
directory are root 0400 and never included in the server body. Required
root-owned directories are `candidates`, `native-plans` (0700),
`native-staging`, `server-profiles`, `mirrors` and `route-evidence` beneath
`/var/lib/ocw-supervised`. Root route evidence must already prove the exact free
account/model/tools and network profile; the provisioner itself does not spend
quota on probes.

Native preparation renders the existing exact units/descriptor/budget and
loads only the inactive fixed runner unit to obtain its real manager fingerprint
before sealing. The dedicated signed `/task-provisioner/v1/stage` and `/pins`
contract derives the server-side profile from pinned server authority policy;
only the candidate and public native scope binding cross HTTPS. A lost
registration reply is resolved by reading the same admission ID and exact
receipt, never by creating a second candidate. The root-only role staging
transaction verifies role private/public key pins, TLS certificate/CA, dedicated
token format, Git deploy key fingerprint, known-hosts and existing Sybil
account inode/identity. It stages private credentials, native role directories,
fresh independent bare mirrors and immutable `candidate.json`,
`ordinaryEngineering.json` and `provisioner-registration.json`.

Promotion preserves the staged state inode (including the budget ledger),
journals intent before moving into the fresh canonical admission directory,
copies protected credentials with exact byte digests, and installs only
matching fixed units. Unknown partial promotion remains held. Infrastructure
unit activation excludes the runner, enrolls the model gate only once, starts
only the broker/observer/witness/pair/admission/semantic/attestation/gate units,
and verifies real signed route readiness and model socket before signed server
CAS activation. Only then is root 0444 `provisioner-ready.json` recorded.
Expired, ambiguous or incomplete candidate effects never authorize a new
candidate for the same incarnation.

**Release boundary:** this source increment does not change the existing
controller pool, grant a runner start, retire old scopes, or approve any new
role/credential templates. The separately coordinated Stage 2C signed pool
membership transition and Stage 2D post-migration queue admission ledger must
be installed and independently tested before enabling this service. In
particular, its conservative outstanding-slot view currently retains all
staged candidates until the Stage 2C/2D release receipt reader is integrated.
Actual Linux root layout, D-Bus service and paired TLS handshake exercise is
still mandatory; the tests here cover the code contracts and staged import
composition, not a live deployment.
