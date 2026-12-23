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
