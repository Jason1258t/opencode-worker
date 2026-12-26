"""Lose each private registry service while paused work is pending and verify restart."""
from pathlib import Path
import runpy
import signal

registry = runpy.run_path(str(Path(__file__).with_name("registry.py")))
check = registry["check"]


def drill(root, g, verify, setup, args, request, saved, target=None):
    epochs = set()
    queued = None
    for lost in ("panel", "broker", "worker", None):
        with g["lock"](root / "group.lock") as fd:
            group = g["Group"](root, fd, verify)
            killed = False
            try:
                group.recover()
                runtime = group.runtime
                status = runtime.status()
                check(status["paused"] and status["workerId"] == "build" and status["controlOnline"]
                      and status["eventsOnline"] and status["active"] == status["reserved"] == 0,
                      "controls, identity or pause changed")
                check(status["epoch"] and status["epoch"] not in epochs, "old Worker epoch")
                epochs.add(status["epoch"])
                check(request()["items"] == [saved], "project changed")
                if queued is None:
                    draft = runtime.cli("task", "create", "example", "--title", "offline only", "--key", "draft")
                    enqueue = ("task", "queue", "example", draft["taskId"], "--revision", "1", "--key", "hold")
                    queued = runtime.cli(*enqueue)
                    check(queued["status"] == "queued", "expected queued task")
                key = ("example", queued["taskId"])
                check(runtime.cli("task", "show", *key) == queued and runtime.cli(*enqueue) == queued,
                      "queue replay changed task or generation")
                check(runtime.cli("attempt", "list", *key) == [], "unexpected attempt")
                group.offices(live=True)
                if lost is None:
                    continue
                # Only a child created by this invocation, in its temporary profile.
                child = runtime.processes[lost]
                child.kill()
                check(child.wait(timeout=10) == -signal.SIGKILL, "child did not receive SIGKILL")
                try:
                    group.poll()
                except RuntimeError as err:
                    check("exited" in str(err), "unrelated group error")
                    killed = True
                else:
                    raise RuntimeError("group missed process loss")
            finally:
                try:
                    group.stop()
                except RuntimeError as err:
                    if not killed or str(err) != "unclean group stop":
                        raise
                    check(not runtime.processes, "surviving process after shutdown")
    print("PASS Backend, broker and Worker losses, four epochs, same paused queue and no attempts")


if __name__ == "__main__":
    registry["main"](after=drill, description=__doc__)
