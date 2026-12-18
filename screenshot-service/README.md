# Protected screenshot service (#971)

A root-owned unit retains the proven Chromium sandbox, network namespace (loopback only),
no host devices, no worker mounts or credentials, 1 GiB memory, 256 threads and 90 seconds.
No API server is exposed on TCP. A single Unix socket accepts one connection at a time.
Group checks are not authorization: the broker checks kernel peer credentials and peer
PID fd against the sole direct member of the exact ocw.service cgroup. The normal
model runner uses a sibling cgroup, even when it shares the user. If the controller
temporarily has multiple processes in its group, requests fail closed.

The only accepted POST is /v1/capture, fixed version/request UUID/fixture ID/manifest SHA.
The broker reserves each UUID for an hour before launch and rejects replay. No user-supplied
hosts, commands, paths, environment or credentials are accepted. The fixed renderer returns
a PNG only after pixel checks and Chromium's internal PID namespaces + Seccomp proof.
All fixture files are verified against the pinned reviewed manifest, served from memory
only over loopback, and never written in the task workspace. Receipt includes the bounded PNG
with dimensions and digest for trusted controller delivery to its existing artifact store.

Install from a root-owned extraction only after verifying the exact package SHA256.
The idempotent installer refuses collisions and version drift rather than overwriting unknown
operator state. It records the existing, exact worker daemon cgroup as the sole allowed
peer, installs immutable root-owned sources and only enables ocw-screenshot.socket.
It does not adjust settings, restart the worker, add a credential, touch the queue or
install a browser. Chrome 159.0.8154.112-1 must already be present. Rollback disables
only the socket after any in-flight shot completes and retains the immutable package for audit.
The controller silently skips capture if its independent endpoint is unavailable.
