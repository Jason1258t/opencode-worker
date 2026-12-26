"""Remove and restore a disposable, offline registry profile at its original path."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import runpy
import shutil
import stat
import subprocess as sp
import sys

registry = runpy.run_path(str(Path(__file__).with_name("registry.py")))
check = registry["check"]


@contextmanager
def refused(reason):
    try:
        yield
    except (OSError, RuntimeError, ValueError) as error:
        check(reason in str(error), f"unexpected refusal: {error}")
    else:
        raise RuntimeError("expected refusal: " + reason)


def drill(root, g, verify, setup, args, request, saved, expected):
    project = root / "state/projects/example"
    mirror = root.parent / "mirror"
    note = project / "repo/local-only.txt"
    tool = registry["ROOT"] / "deploy/linux/group.py"
    env = dict(HOME=str(root.parent), PATH="/usr/bin:/bin", GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1")

    def git(path, ref):
        return sp.check_output(["/usr/bin/git", "-C", path, "rev-parse", ref], env=env, timeout=10).decode().strip()

    def stopped():
        for name in ("panel.sock", "state/data/control.sock"):
            check(not os.path.lexists(root / name), "unexpected running profile")

    @contextmanager
    def owner(path=root):
        with g["lock"](path / "group.lock") as fd:
            group = g["Group"](path, fd, verify)
            try:
                yield group
            finally:
                group.stop()

    def maintain(action, proof=None):
        # Linux goes through the real operator command. Only macOS uses the
        # integration harness's alternate verifier for native test executables.
        if sys.platform == "linux":
            cmd = [sys.executable, "-IB", tool, root, action]
            if proof:
                cmd += ["--proof", proof]
            result = sp.run(cmd, capture_output=True, timeout=150, env=env)
            if result.returncode:
                raise RuntimeError(result.stderr.decode())
            return json.loads(result.stdout)["proof"]
        with owner() as group:
            if action == "retire":
                return group.retire()
            group.restore(proof)
            return proof

    stopped()
    if sys.platform == "linux":
        with refused("expected new private root"):
            setup["initialize"](args)
    with owner() as group:
        group.recover()
        runtime = group.runtime
        epoch, baseline = registry["ready"](root, group, request, saved)
        check(group.j["current"] == expected and runtime.bin.parent == g["release"](root, expected),
              "wrong bundle before retirement")
        other = sp.run([sys.executable, "-IB", tool, root, "serve"], timeout=10, capture_output=True, env=env)
        check(other.returncode == 1 and b"BlockingIOError" in other.stderr, "second group owner")
        check(runtime.status()["epoch"] == epoch, "original owner changed")
        draft = runtime.cli("task", "create", "example", "--title", "offline draft", "--key", "draft")
        runtime.change("resume", "test-resume", epoch)
        group.stop()
        with refused("pause"):
            group.retire()
        group.recover()
        runtime = group.runtime
        status = runtime.status()
        check(not status["paused"] and status["epoch"] != epoch, "unrequested pause")
        runtime.change("pause", "archive-pause", status["epoch"])
        receipt = runtime.cli("command", "show", "archive-pause")
        group.stop()
        initial = group.inspect()
        check(initial["paused"] and initial["workerId"] == "build", "lost owner pause")
    stopped()
    offline = root.parent / "missing"
    project.rename(offline)
    with owner() as group, refused("registered project files missing"):
        group.recover()
    stopped()
    check(not project.exists(), "missing project recreated at startup")
    offline.rename(project)
    with note.open("x") as out:
        out.write("unique untracked bytes")
    check(git(project / "repo", "HEAD") == git(project / "work.git", "refs/heads/work")
          == git(mirror, "HEAD") == saved["commit"], "source changed")
    for folder in (root, root / "config", root / "state", project):
        g["private"](folder)
    for name in ("server.key", "worker.key"):
        key = root / "config" / name
        check(key.stat().st_uid == os.geteuid() and stat.S_IMODE(key.stat().st_mode) == 0o600, "private key mode")
    check(not (root / "config/ca.key").exists(), "unexpected CA key")
    cold = {name: g["inventory"](root / name) for name in ("config", "state")}
    proof = maintain("retire")
    journal = g["read"](root / "group.json")
    check(journal["phase"] == "retired" and journal["retirement"]["proof"] == proof, "retirement not saved")
    archive = root.rename(root.parent / "offline")
    check(not root.exists() and git(mirror, "HEAD") == saved["commit"], "original path or mirror changed")
    with refused("private loopback mTLS"), owner(archive):
        raise AssertionError("foreign root accepted")
    shutil.copytree(archive, root, symlinks=True)
    with owner() as group, refused("retired"):
        group.recover()
    with refused("proof"):
        maintain("restore", "0" * 64)
    project.rename(offline)
    with refused("registered project files missing"):
        maintain("restore", proof)
    check(not project.exists(), "missing project recreated")
    offline.rename(project)
    note.rename(offline)
    with refused("proof"):
        maintain("restore", proof)
    offline.rename(note)
    note.chmod(0o644)
    with refused("proof"):
        maintain("restore", proof)
    note.chmod(0o600)
    stopped()
    check(g["read"](root / "group.json") == journal, "failed restore rewrote journal")
    check(maintain("restore", proof) == proof, "restore receipt")
    stopped()
    for name, evidence in cold.items():
        check(g["inventory"](root / name) == evidence == g["inventory"](archive / name), "cold bytes changed")
    with owner() as group:
        check(group.j["phase"] == "restored" and group.inspect() == initial, "cold inspection mismatch")
        group.recover()
        runtime = group.runtime
        now = runtime.status()
        check(group.j["lastRestore"] == proof and now["workerId"] == initial["workerId"]
              and now["epoch"] not in (epoch, status["epoch"]) and now["paused"] and now["controlOnline"]
              and now["eventsOnline"] and now["reserved"] == now["active"] == 0, "restored worker state")
        check(runtime.cli("command", "show", "archive-pause") == receipt, "pause receipt changed")
        check(runtime.cli("task", "show", "example", draft["taskId"]) == draft, "draft changed")
        check(request()["items"] == [saved] and note.read_text() == "unique untracked bytes"
              and git(project / "work.git", "refs/heads/work") == saved["commit"], "registered project changed")
        final_epoch, current = registry["ready"](root, group, request, saved)
        check(final_epoch == now["epoch"] and current == baseline and group.j["current"] == expected
              and runtime.bin.parent == g["release"](root, expected), "wrong restored registry or bundle")
    stopped()
    check(g["read"](archive / "group.json") == journal, "archived owner changed")
    print("PASS retired and restored one paused registry, private mTLS, original task and Git, missing project and concurrent owner refused")


if __name__ == "__main__":
    registry["main"](after=drill, description=__doc__)
