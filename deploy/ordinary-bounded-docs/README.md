# Disposable fixed bounded-docs proof (not installed)

This source and its Linux workflow exercise one fixed ordinary documentation
candidate on a separate system UID. Neither the worker nor its installer
configures or enables it. A disposable root-controlled runtime staged for this unit must include the root modules and the exact `src` domain modules using `bash copy-runtime-domains.sh <reviewed-source> <disposable-prefix>` (normally `/opt/ocw-bounded-docs`). Do not reuse a writable checkout or the flat top-level-only layout. There is no operation to claim a card, change a
tracker status, accept/publish an artifact, grant permissions or send a report.

- A separate owner prepares exactly one root-owned enrollment under
  `/var/lib/ocw-ordinary-ci-enrollment/<16 lowercase hex>/operator`. It includes a
  public brief, reviewed Markdown bytes/digests, canonical source commit and
  exact scope (queue identity, project, card, generation, attempt, tracker rev).
  A separate root-owned current-boot marker is mandatory; the fixture setup
  creates it only on a disposable Linux CI VM.
  The only controller action shown by the fixture is publishing
  `request/submit.json` atomically into its one fixed request directory;
  scope and SHA-256 must match the root-owned enrollment. None of the frame
  fields select executable, CLI options, systemd instance, network endpoint,
  credentials, local checkout, output path or service to modify.
- The fixed systemd service fences launch in an exclusive root-owned file
  before starting the runner. The same enrollment cannot be reused after a
  stop, crash, incomplete claim or service restart. Exit 0 is **candidate
  generation only**. The receipt is bound to the manager-issued invocation
  ID and boot ID, not to an ID from the runner.
- Only a dedicated non-login OS UID, unique to this enrollment, executes OpenCode. It reads reviewed
  source in a single working directory (no repository/Git access), its one
  allocated model credential, and one operator-owned Unix model socket. The unique UID and group cannot access siblings’ working and operator directories. A
  private network namespace gives it only loopback; the code bridges its
  internal loopback port to that fixed socket. Private networking does not
  remove access to pathname Unix sockets permitted by host file permissions;
  do not install the unit on production hosts without an independent mount
  and capability review that denies all unrelated authority. It does not import the tracker
  module or read the worker environment. The Unix server has to be a vetted
  inference-only broker; this component does not implement a production
  model/provider broker. Production custody additionally requires host
  policy review: no runner group access to unrelated sockets or services.
- The Linux job provisions these paths/accounts only in a disposable VM,
  exercises a root-owned Unix broker with dummy model credentials and a
  pinned real OpenCode binary, and separately reads systemd state and output.
  It can demonstrate isolated candidate generation and replay fencing,
  **never** terminal effect, full queue routing or daily publisher acceptance.

Before considering normal worker activation: use a narrowly scoped controller
and a durable tracker intent/receipt with exact claim and revocation ordering.
Do not start this unit on ambiguous admission. The controller must not
interpret stale, missing or runner-written output as completion. An
independent operator-controlled verifier must bind the unit/boot/invocation
to verified cgroup drain, then validate the exact protected artifact and
acknowledged effect separately. Stop/reassign is not confirmed until the
independent stop witness and Pack revocation/readback are both proven. Do not
fallback to a shared-UID runner after an isolated submission. Neither this unit
nor a single isolated lane with a still-active shared-UID cohort makes the
all-worker daily report source trustworthy.
