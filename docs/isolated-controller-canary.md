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
