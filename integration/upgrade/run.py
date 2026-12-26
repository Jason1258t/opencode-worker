"""Private group update drill using two real builds. No network except loopback."""
import argparse
from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import platform
import runpy
import secrets
import shutil
import signal
import sqlite3
from unittest.mock import patch
import tempfile

ROOT = Path(__file__).resolve().parents[2]
g = runpy.run_path(str(ROOT / "deploy/linux/group.py"))
chain = runpy.run_path(str(ROOT / "integration/chain/run.py"))
check = g["require"]
write = g["write"]
read = g["read"]


def local_verify(path, receipt):
    # macOS development drill only. The Linux operator command cannot choose
    # another verifier or skip ELF checks.
    if platform.system() == "Linux":
        g["verify_linux"](path, receipt)
        return
    check((platform.system(), platform.machine()) == ("Darwin", "arm64"), "use macOS arm64 or Linux amd64")
    check(g["digest"](path / "SHA256SUMS") == receipt["manifest"], "wrong manifest")
    build = dict(x.split("=", 1) for x in (path / "BUILD").read_text().splitlines())
    check(build["source"] == receipt["source"] and build["target"] == "darwin-arm64", "wrong source")
    for line in (path / "SHA256SUMS").read_text().splitlines():
        sha, name = line.split("  ./", 1)
        check(g["digest"](path / name) == sha, "invalid build")


def fixture(root, old, nats, inspector):
    cfg = root / "config"
    cfg.mkdir()
    target = root / "state"
    # Create real Git history and owner files before using this private fixture.
    (root / "forge-spirits").symlink_to(g["release"](root, old) / "bin/forge-spirits")
    staging = root / "staging"
    staging.mkdir()
    with ExitStack() as stack:
        stand = chain["Stand"](staging, stack)
        stand.setup(False)
        stand.cli("stop")
        check(stand.services[0][1].wait(timeout=12) == 0, "initialization failed")
        stand.services.clear()
    stand.worker = [root / "current/bin/forge-spirits", "--config", cfg / "worker.yaml", "--json"]
    (staging / "delivery.json").rename(cfg / "delivery.json")
    (staging / "dispatch.json").rename(cfg / "dispatch.json")
    text = (staging / "contractor.yaml").read_text().replace("repository: ./repo", "repository: ../staging/repo")
    (cfg / "contractor.yaml").write_text(text)
    shutil.copy(ROOT / "worker/office/example.json", cfg / "roster.json")
    write(cfg / "group.json", {"panelPort": 19090, "projects": False})
    write(cfg / "worker.yaml", dict(apiVersion="forge.spirits/v1",
          worker=dict(id="home", dataDir="../state/data", maxContractors=1),
          tasks=dict(driver="sqlite", path="tasks.db"), history=dict(driver="sqlite", path="history.db"),
          artifacts=dict(driver="local", directory="artifacts"),
          modules=[dict(id="contractor", enabled=True, configFile="contractor.yaml"),
                   dict(id="delivery", enabled=True, configFile="delivery.json")]))
    g["initialize"](root, old, nats, inspector, local_verify)
    (staging / "data").rename(target / "data")
    stand.path = target
    return stand


def snapshot(stand):
    rows = []
    for task in stand.tasks:
        a, = stand.attempts(task)
        report = stand.cli("report", "show", a["reportId"])
        for blob in report["artifacts"]:
            out = stand.path.parent / ("readback-" + secrets.token_hex(8))
            stand.cli("artifact", "get", blob["artifactId"], "--output", str(out))
            check(sha256(out.read_bytes()).hexdigest() == blob["sha256"], "changed artifact")
        rows.append((stand.cli("task", "show", "site", task), a, report))
    return rows, sorted(stand.orders(), key=lambda o: o["id"]), stand.head()


def drill(root, old, new, nats, inspector, paused):
    stand = fixture(root, old, nats, inspector)
    with g["lock"](root / "group.lock") as fd:
        group = g["Group"](root, fd, local_verify)
        try:
            group.recover()
            for task in stand.enqueue(False, True):
                stand.wait("delivery", lambda: stand.finished(task, "done"))
            stand.wait("four orders", lambda: sum(o["state"] == "approved" for o in stand.orders()) == 4)
            if paused:
                stand.cli("pause")
            proof = snapshot(stand)
            state = group.runtime.status()
            check(state["paused"] is paused and proof[-1] != stand.initial, "initial state")
            op = dict(id=secrets.token_hex(12), after=new, **{"from": old["source"]})

            # A subprocess dies immediately after the selector switch. Inherit
            # no service handles across fork. The owner must use only the disk journal.
            def crash():
                check(g["selected"](root) == g["release"](root, new), "missed switch")
                os.kill(os.getpid(), signal.SIGKILL)
            group.trial = crash
            # Delegate only the switching step after the last child exited.
            switch = group.snapshot
            def fork_switch():
                switch()
                pid = os.fork()
                if pid == 0:
                    return
                _, status = os.waitpid(pid, 0)
                check(os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL, "expected SIGKILL")
                raise InterruptedError("lost switch reply")
            group.snapshot = fork_switch
            write(group.request, op)
            try:
                group.poll()
            except InterruptedError:
                pass
            else:
                raise RuntimeError("fault not exercised")
            group = g["Group"](root, fd, local_verify)
            check(group.j["phase"] == "testing" and g["selected"](root) == g["release"](root, new), "unsafe switch")
            barrier = root / "github-issuance/issuance-1-2.pending"
            barrier.write_text("test-only")
            try:
                group.recover()
            except RuntimeError as err:
                check("issuance" in str(err) and barrier.read_text() == "test-only", "lost GitHub barrier")
            else:
                raise RuntimeError("unknown issuance bypassed")
            barrier.rename(root / "test-reconciled")
            group.recover()
            group.poll()
            state2 = group.runtime.status()
            check(group.j["phase"] == "rolled-back" and group.j["current"] == old and
                  state2["paused"] is paused and state2["epoch"] != state["epoch"] and
                  proof == snapshot(stand), "incorrect restore")
            # A candidate can answer status and still leave a schema the old
            # binary cannot read. Damage only its private disposable DB.
            stop = g["Runtime"].stop
            def migrate(r):
                stop(r)
                if r.work != root:
                    db = sqlite3.connect(r.state / "data/history.db")
                    try:
                        db.execute("ALTER TABLE reports RENAME TO incompatible_reports")
                        db.execute("PRAGMA user_version=9")
                        db.commit()
                    finally:
                        db.close()
            op["id"] = secrets.token_hex(12)
            write(group.request, op)
            with patch.object(g["Runtime"], "stop", migrate):
                group.poll()
            check(group.j["phase"] == "rolled-back" and group.j["current"] == old and
                  group.runtime.status()["paused"] is paused and proof == snapshot(stand),
                  "rollback after migration")
            check(g["schema"](group.point / "test/state/data/history.db")[0] == 9,
                  "migration fault not exercised")
            op["id"] = secrets.token_hex(12)
            write(group.request, op)
            group.poll()
            state3 = group.runtime.status()
            check(group.j["phase"] == "updated" and group.j["current"] == new and
                  state3["paused"] is paused and state3["epoch"] != state2["epoch"] and
                  proof == snapshot(stand), "incorrect update")
            print(f"PASS group switch paused={paused}, SIGKILL recovery, incompatible schema, issuance barrier, two deliveries and four orders")
        finally:
            group.stop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("old", "new"):
        parser.add_argument("--" + name, type=Path, required=True)
        parser.add_argument("--" + name + "-pin", required=True)
    parser.add_argument("--nats", type=Path, required=True)
    parser.add_argument("--inspector", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    for paused in (True, False):
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="f13-") as temp:
            root = Path(temp).resolve()
            (root / "releases").mkdir()
            versions = []
            for bundle, pin in ((args.old, args.old_pin), (args.new, args.new_pin)):
                build = dict(x.split("=", 1) for x in (bundle / "BUILD").read_text().splitlines())
                receipt = dict(source=build["source"], manifest=pin)
                slot = g["release"](root, receipt)
                shutil.copytree(bundle, slot, symlinks=True)
                local_verify(slot, receipt)
                versions.append(receipt)
            print("Testing", versions[0]["source"], "->", versions[1]["source"])
            drill(root, *versions, args.nats, args.inspector, paused)


if __name__ == "__main__":
    main()
