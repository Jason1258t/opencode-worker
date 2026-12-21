# Synthetic controller canary: no activation path

The actual `Worker.tick` accepts this isolated instance only through explicit
constructor injection. Production `serve.mjs`, configuration, enqueue,
installer, credentials and legacy Executor remain unchanged. The experimental
instance is tracker-free and its queue must remain empty. With the injected
instance present, the ordinary tick path is not a fallback.

One fixed Linux fixture admission is read from the root-owned operator inbox
and independently checked by the fixed runner. The controller durably
publishes it only once through the #58 lifecycle; the #59 trusted witness
checks exact supervisor invocation and verified effect. A tiny separate
receiver under the witness account reads that protected evidence. A success
needs matching root projection and separate receiver receipt, not a Success
message by the runner. The mailbox only permits the witness identity to replace the socket. No redirect, credentials, proxy, arbitrary URL path,
command or model/API traffic exists in this fixture.

The native canary exercises the actual controller tick, actual isolated runner,
independent witness and disposable SQLite HTTP receiver over an ownership-checked Unix socket. It loses the
first reply after SQLite commit, then restarts both controller and receiver.
The next tick reads the same receipt without another start or commit, and
never falls back to the regular Executor. Duration and HTTP body caps apply.
Unknown/mismatched evidence holds, never converts into work success or a
repeat at another target. The test scripts use fake input, no prod host.

Before any host operation under #1046: review link between real trusted task
selection and narrow immutable supervision, prove cancellation/reaping and
independent effects for the real cohort, then approve exact host accounts and
root-owned units during a drained cutover. No shared-UID backfill. The
publisher still needs separate ingress/header review, scoped credential and
first fully trusted civil day before live receipts. Rollback closes new
admission, drains or exact-stops, preserves witness/outbox state and reverts
legacy routing for nonisolated tasks; stop/revoke publisher before rollback of
its receiver if it has been activated.

## Local rehearsal and future operational receipt

The reproducible rehearsal is the `controller-canary` job in the hosted Linux
matrix. It must not be run on a developer Mac or on a live controller. It
creates disposable accounts and temporary runtime units only after verifying
it is on GitHub-hosted Linux with systemd. The accepted test receipt has
`actualWorkerTick=true`, `independentWitness=true`, `stableReceipt=true`,
`launches=1`, `effects=1`, and `legacyFallback=false`. The two witness jobs
must also show the success/failure distinction and held active/restarted
invocation. A branch or a green zero-effect smoke alone is not acceptance.

For a later **separately approved** no-credential operator canary:

| Stage            | Required evidence before moving on                                                                                                                                                                                                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review candidate | Exact source revision, root-owned reviewed unit/mailbox manifest, pins for one synthetic task, one boot/invocation/cgroup, named accounts and exact owner/group/mode of each filespace. Reject generic service control and arbitrary commands.                                                                                    |
| Drain            | No ordinary attempts or updates in flight, snapshot previous release/queue/configuration, separate isolated mailbox/state. Do not start a second ordinary controller or publish reports.                                                                                                                                          |
| Preflight        | The allowlisted controller can submit only the approved task; the job UID cannot read supervisor state or write trusted effects; only the receiver identity can install its socket. Invalid and unrecognized enrollment remain held.                                                                                              |
| Run one          | After real fixed runner start, witness a populated group with exact boot and invocation; verify independent synthetic effect and definitive empty/reaped group. Simulate lost reply after commit, restart just the isolated controller/receiver, and read the identical receipt; precisely one service invocation and one effect. |
| Negative probe   | Expired/mismatched/repeated enrollment cannot launch another attempt; unknown or changed invocation and uncertain cancellation remain held without status write or fallback. A forced stop is a separate operator action only with exact invocation and cgroup proof.                                                             |
| End or rollback  | Stop new isolated admission, keep independent receipts, and drain or stop the exact bound instance. Verify the isolated cgroup is gone, restore prior routing for unrelated work, and confirm ordinary health before unpausing. Do not delete the ledger or reset claims for a rerun.                                             |

No unit manifest for the production host, access request, password, publisher
credential, or trusted epoch is created by this source-only stage.
