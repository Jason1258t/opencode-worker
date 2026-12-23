# Scoped engineering effect delivery (source component)

This component is not an enrollment or a launch switch. It requires the existing
root-controlled supervised v3 admission/consumption and stopped-process
observation for a single task. The canonical repository route, exact signed
scope, operator/authority/controller key pins, and actual semantic acceptance
checker must be configured outside runner data. A generic model-produced test
claim or syntax-only check is not sufficient. No legacy fixture ticket is
accepted.

- Configure a private trusted Git object database and scratch directory per
  repository. The trusted app supplies the fixed Git executable argv adapter
  (no shell, sanitized environment and Git config, bounded time/output, no
  runner access). Canonical repository ID and exact effective fetch/push origin
  must be loaded from the approved registry, not inferred from task text. A
  separate authority process has its own private Git object database and an
  independently authenticated **read-only** remote credential; it receives no
  controller key or writer adapter. The UID/credential setup is an installation
  requirement, not established by these modules.
- `createTrustedEngineeringGit` provides the narrow writer or read-only
  adapter. It checks the configured origin, reads exact remote refs, stages
  blobs with an isolated temporary Git index and a single-parent commit, checks
  the exact blob digests, and only allows creating the scoped destination with
  an absent-ref lease and positive new-branch porcelain acknowledgement.
  No checkout of runner output, generic Git shell, merge or main update occurs.
- `prepareTrustedEngineering` checks the root-pinned context and fresh
  exclusive observation (`current` is a trusted existing admission/release
  adapter), verifies exact parent/file deltas, and obtains a sealed semantic
  receipt for the exact artifact and commit. Required check IDs come from the
  configured profile, not the runner. The trusted semantic verifier must
  verify the sealed receipt, including actual check execution and results.
- Obtain the real operator signature for the produced
  `ordinary-engineering-check-v1` scope (including report/receipt and exact
  effect), using the existing v3 counter-signature protocol.
  `executeTrustedEngineering` independently validates that approval, all
  pins, current observation, semantic receipt and staged commit. It writes and
  fsyncs a signed create intent with an exclusive file creation in a private
  owned directory, then fsyncs that directory, before allowing exactly one CAS
  push. A prior intent, stale approval, unknown result, failed readback or
  timeout is a HOLD, never a new push. Preserve intent for reconciliation.
- `attestTrustedEngineeringEffect` verifies the signed intent and actual
  operator approval, then reads the ref before and after independently fetching
  and verifying the exact branch commit. It signs the bound receipt and the
  existing supervised check ticket with the effect-authority role key.
  `verifyTrustedEngineeringReceipt` validates both signatures, signed intent,
  exact scope, effect and artifact. This authorizes historical evidence only.
  The existing supervised acceptance/terminal protocol must consume these
  signatures at the actual tracker route. A future terminal witness must
  include the exact accepted check and effect; no fixture signature or
  no-effect fallback is valid for this profile.

The local-bare-repository tests are execution tests of the production-format
component, not evidence of installed production keys/roles, network route,
actual project-specific semantic checks, or successful tracker completion.
