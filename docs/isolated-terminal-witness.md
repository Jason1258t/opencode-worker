# Independent terminal witness: synthetic scope only

This source-only stage follows worker #58. The existing worker/controller do
not import it. Both publishing (#1046) and controller-only reconciliation
(#1048) need trustworthy evidence; neither may treat a runner-owned result as
an authority boundary. The reliability epic #1012 does not need another
implementation branch merely to name the same cross-layer gap.

The native test provisions the root-owned, fixed local service from the
existing disposable CI template. A third nonlogin identity can read only
typed admission and systemd's fixed unit state, not control units or write the
runner's files. The runner cannot write witness or operator state. The witness
takes a stable launch snapshot while the kernel cgroup reports populated and
persists exact enrollment, boot, invocation, cgroup and PID. After a definitive
systemd exit it checks that the same cgroup is empty or that the exact formerly
observed path is gone under its known cgroup-v2 parent. It then verifies the
systemd snapshot again, plus cancellation state. Unknown, changed, running
or inactive/restarted invocations cannot produce a new terminal record.

Linux process exit, domain effect, and artifact delivery remain separate. The
success fixture independently verifies fixed expected Markdown bytes with an
operator-scoped reader (not runner stdout or runner result) before writing
one root-owned effect verdict bound to admission and invocation. The failure
fixture requests an explicit nonzero wrapper exit after exercising both
actual runner cases; failing process status cannot become a successful
effect. No root content is exposed to the job and no secret is involved.
Readback is the immutably persisted historical witness, not confirmation of
an unobserved subsequent execution.

Not production-authorized. A real plan still needs a scoped verifier for
each accepted effect (tracker, repository, artifact receiver), machine-safe
storage/dispatch, cgroup cancellation and owner-approved controlled cutover;
a process-exit record does not attest that an arbitrary change is correct.
The synthetic witness keeps storage private, no one receives generic
systemd modification rights, and no new service, key or route is installed
on an actual host.
