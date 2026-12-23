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
