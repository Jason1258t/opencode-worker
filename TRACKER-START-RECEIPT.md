# Read-after-timeout: exact worker start

The existing Pack start transaction moves the card to doing and records a note. Its queueClaim
snapshot check applies only while queued; the transaction does not store a runner attempt identity
or an idempotency receipt. The separate claimId belongs to the lease workflow, not worker start.
A current queued card or lack of a lease cannot determine whether a timed-out POST committed;
a doing card, matching author or note is also not a receipt.

Minimal compatible server contract (paired Pack source draft #7, not deployed):

- Accept a durable, opaque client claim identity plus attempt number, alongside task/project,
  resolved worker principal, queue UUID and generation. Persist it in the same transaction as
  the doing state, owner, branch and resulting task revision. First install leaves old clients
  unmodified and uses keyed protected authentication.
- Expose authenticated GET returning exact receipt and state together from one consistent read.
  The server must attest current only for unchanged exact owner, project, generation, revision
  and active start identity. Manual changes, replacement, cancellation or release supersede it.
  Public/site reads must not expose other workers' receipts.
- A runner may continue its still-active attempt after one bounded GET and exact positive
  evidence. No POST replay, new session, adoption of another process or bare status inference.
  Missing receipt or any uncertainty remains held for explicit reconciliation.

The normal NVIDIA runner offers this only with protected `trackerStartReceiptsEnabled: true`
(default false), exact queue generation and one controller-generated attempt identity. Restricted
pilot/ordinary-Free paths are unchanged. This must remain disabled until the actual authenticated
Pack route (including any compatibility proxy) is verified; an absent or mismatched receipt is
always a hold. Existing historical ambiguous attempts have no receipt and are not recovered by this
change.
