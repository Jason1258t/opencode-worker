"""Private subprocess of TestRecoveryChain. Never pass an existing installation."""
from contextlib import ExitStack
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import sys

spec = spec_from_file_location("chain", Path(__file__).resolve().parents[1] / "chain/run.py")
chain = module_from_spec(spec)
spec.loader.exec_module(chain)


def receipts(stand, tasks):
    rows = []
    for task in tasks:
        attempt, = stand.attempts(task)
        report = stand.cli("report", "show", attempt["reportId"])
        rows.append([stand.cli("task", "show", "site", task), attempt, report])
    return dict(rows=rows, orders=sorted(stand.orders(), key=lambda o: o["id"]), ref=stand.head())


def frozen(path):
    # These stores have independent owners. Never replace them with a stale copy.
    files = {}
    for tree in ["data/artifacts", "data/delivery", "office", "js"]:
        names = [entry for entry in (path / tree).rglob("*") if entry.is_file()]
        chain.check(names, "missing " + tree)
        for entry in names:
            files[str(entry.relative_to(path))] = chain.digest(entry.read_bytes())
    return files


def main():
    os.umask(0o077)
    phase, arg, initial = sys.argv[1:]
    root = Path(arg).resolve()
    chain.check(root.parent == Path("/tmp").resolve() and root.name.startswith("fs-recovery-"),
                "expected disposable fixture")
    path = root / "site"
    expected = root / "expected.json"
    server = Path(os.environ["FS_TEST_NATS_SERVER"]).resolve(strict=True)
    with ExitStack() as stack:
        stand = chain.Stand(path, stack)
        if phase == "prepare":
            path.mkdir()
            chain.build(root, "dispatch", "forge-dispatch")
            stand.setup(False)
            stand.positive(server, False)
            if initial == "true":
                stand.cli("pause")
            proof = receipts(stand, stand.tasks)
            stand.cli("stop")
            chain.check(stand.services[0][1].wait(timeout=12) == 0, "worker shutdown failed")
            for name, proc in reversed(stand.services):
                chain.stop(proc)
                chain.check(proc.returncode == 0, "unclean stop " + name)
            expected.write_text(json.dumps(dict(tasks=stand.tasks, proof=proof, frozen=frozen(path))))
            return

        before = json.loads(expected.read_text())
        chain.check(before["frozen"] == frozen(path) and before["proof"]["ref"] == stand.head(),
                    "independent state changed")
        if phase == "offline":
            return
        chain.check(phase == "verify", "unknown phase")
        stand.dispatch(server)
        status = stand.cli("status")
        chain.check(status["paused"] == (initial == "true") and status["reserved"] == 0, status)
        chain.check(not stand.cli("delivery", "pending", "site"), "new pending delivery")
        chain.check(receipts(stand, before["tasks"]) == before["proof"], "changed receipts or history")
        for i, (_, _, report) in enumerate(before["proof"]["rows"]):
            patch, = report["artifacts"]
            out = path / ("restored-" + str(i))
            stand.cli("artifact", "get", patch["artifactId"], "--output", str(out))
            chain.check(chain.digest(out.read_bytes()) == patch["sha256"], "patch mismatch")
        print("PASS restored both deliveries, orders, reports, patches and Git, paused=" + initial)


if __name__ == "__main__":
    main()
