#!/usr/bin/env python3
"""Exercise Worker -> Office -> JetStream -> local Git with no model or manual approvals."""
import argparse
from contextlib import ExitStack, closing
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import sqlite3
import subprocess as sp
import sys
import tempfile
import time


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
REF = "refs/heads/work"


def check(ok, detail):
    if not ok:
        raise RuntimeError(detail)


def digest(data):
    return sha256(data).hexdigest()


def build(out, module, name):
    sp.run(["go", "build", "-p", "1", "-ldflags=-s -w", "-o", out / name, "./cmd/" + name],
           cwd=ROOT / module, check=True, timeout=180,
           env=dict(os.environ, GOMAXPROCS="2", GOTOOLCHAIN="local", GOPROXY="off"))


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=8)
        except sp.TimeoutExpired:
            process.kill()
            process.wait()


class Stand:
    def __init__(self, path, stack):
        self.path = path
        self.stack = stack
        self.services = []
        self.tasks = []
        self.env = dict(PATH="/usr/bin:/bin", HOME=str(path), TMPDIR=str(path), LC_ALL="C",
                        GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1",
                        GIT_ALLOW_PROTOCOL="file", GIT_TERMINAL_PROMPT="0")
        self.repo = path / "repo"
        self.bare = path / "remote.git"
        self.config = path / "worker.yaml"
        self.worker = [path.parent / "forge-spirits", "--config", self.config, "--json"]

    def start(self, name, args, **extra):
        log = self.path / (name + ".log")
        with log.open("wb") as stream:
            proc = sp.Popen(args, cwd=self.path, env=dict(self.env, **extra),
                            stdin=sp.DEVNULL, stdout=stream, stderr=sp.STDOUT)
        self.stack.callback(stop, proc)
        self.services.append((name, proc))
        return proc

    def wait(self, label, observe, timeout=45):
        until = time.monotonic() + timeout
        while True:
            for name, proc in self.services:
                check(proc.poll() is None, f"{name} exited during {label}")
            result = observe()
            if result:
                return result
            check(time.monotonic() < until, f"timeout during {label}")
            time.sleep(0.2)

    def cli(self, *args):
        reply = sp.run([*self.worker, *args], cwd=self.path, env=self.env,
                       capture_output=True, timeout=12)
        check(reply.returncode == 0, f"{args}: {reply.stdout.decode()} {reply.stderr.decode()}")
        msg = json.loads(reply.stdout)
        check(msg["version"] == 1 and msg["ok"], msg)
        return msg["data"]

    def git(self, repo, *args):
        return sp.check_output(["/usr/bin/git", "-C", repo, "-c", "core.hooksPath=/dev/null", *args],
                               env=self.env, timeout=10)

    def setup(self, smoke):
        self.repo.mkdir()
        self.git(self.repo, "init", "-q", "--template=", "-b", "work")
        seed = f"seed={secrets.token_hex(8)}\n".encode()
        first = f"first={digest(seed)}\n".encode()
        second = first + f"second={digest(first)}\n".encode()
        self.answers = [first, second]
        (self.repo / "answer.txt").write_bytes(seed)
        self.git(self.repo, "add", "answer.txt")
        self.git(self.repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid",
                 "commit", "-qm", "seed")
        self.initial = self.git(self.repo, "rev-parse", "HEAD").decode().strip()
        self.git(self.path, "clone", "-q", "--bare", "--no-hardlinks", "--template=", self.repo, self.bare)
        check(self.head() == self.initial, "initial Git bases differ")
        self.config.write_text("""apiVersion: forge.spirits/v1
worker: {id: home, dataDir: ./data, maxContractors: 1}
tasks: {driver: sqlite, path: tasks.db}
history: {driver: sqlite, path: history.db}
artifacts: {driver: local, directory: artifacts}
modules:
  - {id: contractor, enabled: true, configFile: contractor.yaml}
  - {id: delivery, enabled: true, configFile: delivery.json}
""")
        fixture = [sys.executable, "-I", "-B", str(HERE / "fixture.py")]
        (self.path / "contractor.yaml").write_text(f"""version: 1
projectId: site
repository: ./repo
commit: "{self.initial}"
isolation: trusted
timeoutMs: 90000
paths: [answer.txt]
argv: {json.dumps(fixture + ["edit"])}
verifyArgv: {json.dumps(fixture + ["verify", first.decode(), second.decode()])}
""")
        policy = dict(project="site", contractor="coder", destination="staging")
        delivery = dict(version=1, projectId="site", reviewer="qa", publisher="release",
                        steps=[dict(kind="merge", target=str(self.bare), ref="work")])
        if smoke:
            delivery["patch"] = dict(baseCommit=self.initial, files={"answer.txt": digest(first)})
        else:
            delivery["chain"] = dict(baseCommit=self.initial)
        (self.path / "dispatch.json").write_text(json.dumps(policy))
        (self.path / "delivery.json").write_text(json.dumps(delivery))
        self.cli("config", "doctor")
        self.start("worker", [*self.worker, "serve"])
        self.wait("Worker socket", (self.path / "data/control.sock").is_socket, 15)
        self.cli("project", "init", "site", "--root", str(self.repo))

    def head(self):
        return self.git(self.bare, "rev-parse", REF).decode().strip()

    def dispatch(self, server):
        token = secrets.token_hex(32)
        conf = self.path / "nats.conf"
        conf.write_text('authorization { token: "' + token + '" }\n')
        proc = self.start("broker", [server, "-a", "127.0.0.1", "-p", "-1", "-js",
                                    "-c", conf, "-sd", self.path / "js", "-ports_file_dir", self.path])
        ports = self.path / f"{server.name}_{proc.pid}.ports"

        def address():
            try:
                return json.loads(ports.read_text())["nats"][0]
            except (FileNotFoundError, json.JSONDecodeError):
                return None

        url = self.wait("NATS startup", address, 12)
        check(re.fullmatch(r"nats://127\.0\.0\.1:[0-9]+", url), "unexpected broker endpoint")
        self.start("dispatch", [self.path.parent / "forge-dispatch", "-worker", self.config,
                                "-roster", ROOT / "worker/office/example.json", "-dir", self.path / "office",
                                "-policy", self.path / "dispatch.json"], FS_NATS_URL=url, FS_NATS_TOKEN=token)
        self.wait("JetStream connection", lambda: "forge-dispatch: connected" in
                  (self.path / "dispatch.log").read_text(), 15)

    def enqueue(self, reject, pair):
        first = self.cli("task", "create", "site", "--title", "reject" if reject else "first")
        ids = [first["taskId"]]
        if pair:
            second = self.cli("task", "create", "site", "--title", "second", "--depends-on", ids[0])
            ids.append(second["taskId"])
            queued = self.cli("task", "queue", "site", ids[1], "--revision", second["revision"])
            check(queued["status"] == "blocked" and queued["fields"]["dependsOn"] == ids[:1], queued)
        self.tasks = ids
        self.cli("task", "queue", "site", ids[0], "--revision", first["revision"])
        return ids

    def attempts(self, task):
        return self.cli("attempt", "list", "site", task)

    def status(self, task):
        return self.cli("task", "show", "site", task)["status"]

    def blocked(self, child):
        check(self.status(child) == "blocked" and not self.attempts(child), "child escaped dependency")

    def finished(self, task, expected):
        status = self.status(task)
        if status in ("done", "cancelled", "failed", "review"):
            check(status == expected, (task, status, self.attempts(task)))
            return True
        return False

    def orders(self):
        db = self.path / "office/office.db"
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=3)) as conn:
            return [json.loads(row[0]) for row in conn.execute("select body from orders where project='site'")]

    def negative(self, server):
        self.dispatch(server)
        first, child = self.enqueue(True, True)
        self.wait("failed verification", lambda: self.finished(first, "failed"))
        attempt, = self.attempts(first)
        report = self.cli("report", "show", attempt["reportId"])
        check(attempt["contractorResult"] == "verification_failed" and report["verification"] == "failed", report)
        self.wait("blocked queue", lambda: self.cli("status")["blocked"] == 1)
        self.blocked(child)
        check(not self.cli("delivery", "pending", "site") and not self.orders() and
              self.head() == self.initial, "failed verification triggered delivery")
        print("PASS verification_failed -> failed, child blocked without an attempt, no delivery")

    def positive(self, server, smoke):
        tasks = self.enqueue(False, not smoke)
        # Delay only the dispatcher startup, never acknowledge a delivery ourselves.
        pending, = self.wait("first delivery", lambda: self.cli("delivery", "pending", "site"))
        check(pending["taskId"] == tasks[0] and pending["baseCommit"] == self.initial and
              self.status(tasks[0]) == "running" and self.head() == self.initial, pending)
        if not smoke:
            self.blocked(tasks[1])
        self.dispatch(server)
        for task in tasks:
            self.wait(f"done for {task}", lambda: self.finished(task, "done"))
        self.wait("Office receipts", lambda: sum(o["state"] == "approved" for o in self.orders()) == 2*len(tasks))
        orders = self.orders()
        check(len(orders) == 2*len(tasks), "duplicate office orders")
        history = self.git(self.bare, "rev-list", "--reverse", "--parents",
                           self.initial + ".." + REF).decode().splitlines()
        check(len(history) == len(tasks), history)
        parent = self.initial
        for index, task in enumerate(tasks):
            commit, base = history[index].split()
            attempt, = self.attempts(task)
            check(self.status(task) == "done" and attempt["taskId"] == task and
                  base == parent == attempt["baseCommit"] and attempt["status"] == "completed", attempt)
            report = self.cli("report", "show", attempt["reportId"])
            patch, = report["artifacts"]
            data = self.git(self.bare, "diff", "--no-renames", "--no-textconv", "--no-ext-diff",
                            "--full-index", base, commit, "--")
            downloaded = self.path / f"result-{index}.patch"
            self.cli("artifact", "get", patch["artifactId"], "--output", str(downloaded))
            check(downloaded.read_bytes() == data, f"patch differs from delivered Git diff for {task}")
            sha = digest(data)
            check(report["verification"] == "passed" and report["attemptId"] == attempt["attemptId"]
                  and sha == report["packageId"] == patch["sha256"] and patch["available"], report)
            if index == 0:
                check(pending["attemptId"] == attempt["attemptId"] and pending["sha256"] == sha, pending)
            check(self.git(self.bare, "show", commit + ":answer.txt") == self.answers[index], commit)
            receipt, = [r for r in report["receipts"] if r["kind"] == "merge"]
            check(receipt["status"] == "confirmed" and commit in receipt["evidence"], receipt)
            pair = {o["kind"]: o for o in orders if o["task"] == task and
                    o["attempt"] == attempt["attemptId"] and o["subject"] == sha and o["state"] == "approved"}
            check(pair["acceptance"]["verdict"] == "pass" and
                  pair["delivery"]["parent"] == pair["acceptance"]["id"], pair)
            print(f"PASS {task} done attempt={attempt['attemptId']} base={base} merge={commit} patch={sha}")
            parent = commit
        check(self.head() == parent and not self.cli("delivery", "pending", "site"), "outstanding delivery")

    def restore(self, server, pause):
        # Never use this as a live backup command. This fixture owns the whole
        # directory, its local destination, all processes and its private broker.
        if pause:
            self.cli("pause")
        state = self.cli("status")
        check(state["paused"] is pause and state["reserved"] == 0, "busy before backup")

        def snapshot():
            rows = []
            for task in self.tasks:
                card = self.cli("task", "show", "site", task)
                attempts = self.attempts(task)
                reports = [self.cli("report", "show", a["reportId"]) for a in attempts]
                rows.append((card, attempts, reports))
            return rows, sorted(self.orders(), key=lambda o: o["id"]), self.head()

        before = snapshot()
        self.cli("stop")
        check(self.services[0][1].wait(timeout=12) == 0, "worker shutdown failed")
        for _, proc in reversed(self.services):
            stop(proc)
            check(proc.returncode == 0, "unclean service stop")
        self.services.clear()
        source = self.path
        backup = source.with_name(source.name + "-backup")
        # No credentials or runtime endpoints in the offline copy. Dispatch
        # creates a fresh loopback token and port, reusing the JetStream data.
        def omit(directory, names):
            if Path(directory) != source:
                return []
            return [n for n in names if n == "nats.conf" or n.endswith((".ports", ".log"))]

        shutil.copytree(source, backup, symlinks=True, ignore=omit)
        source.rename(source.with_name(source.name + "-offline"))
        shutil.copytree(backup, source, symlinks=True)
        self.start("worker", [*self.worker, "serve"])
        self.wait("restored Worker", (source / "data/control.sock").is_socket, 15)
        self.dispatch(server)
        restored = self.cli("status")
        check(restored["epoch"] != state["epoch"] and restored["paused"] is pause and
              restored["reserved"] == 0, "bad restored Worker state")
        check(snapshot() == before and not self.cli("delivery", "pending", "site"),
              "restored attempts, orders, reports or branch changed")
        for _, _, reports in before[0]:
            for report in reports:
                for artifact in report["artifacts"]:
                    out = source / ("readback-" + secrets.token_hex(8))
                    self.cli("artifact", "get", artifact["artifactId"], "--output", str(out))
                    check(digest(out.read_bytes()) == artifact["sha256"], "restored patch mismatch")
        print(f"PASS cold restore paused={pause}, attempts, reports, patches, orders and Git")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restore", action="store_true", help="restore stopped local services after each case")
    parser.add_argument("--smoke", action="store_true", help="test infrastructure with one pinned patch only")
    parser.add_argument("--bin-dir", type=Path, help="directory with trusted, prebuilt forge-spirits and forge-dispatch")
    args = parser.parse_args()
    binary = os.getenv("FS_TEST_NATS_SERVER") or shutil.which("nats-server")
    check(binary and os.access(binary, os.X_OK), "set FS_TEST_NATS_SERVER to the nats-server binary")
    server = Path(binary).resolve()
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    with tempfile.TemporaryDirectory(prefix="fs-chain-", dir="/tmp") as tmp:
        root = Path(tmp).resolve()
        for module, name in (("worker", "forge-spirits"), ("dispatch", "forge-dispatch")):
            if args.bin_dir is None:
                build(root, module, name)
            else:
                binary = (args.bin_dir / name).resolve(strict=True)
                check(binary.is_file() and os.access(binary, os.X_OK), f"executable required: {name}")
                (root / name).symlink_to(binary)
        for case in ("positive", "negative"):
            path = root / case
            path.mkdir()
            with ExitStack() as stack:
                stand = Stand(path, stack)
                try:
                    stand.setup(args.smoke)
                    if case == "positive":
                        stand.positive(server, args.smoke)
                    else:
                        stand.negative(server)
                    if args.restore:
                        stand.restore(server, pause=case == "positive")
                except Exception:
                    for task in stand.tasks:
                        try:
                            print(task, stand.status(task), stand.attempts(task), file=sys.stderr)
                        except (RuntimeError, sp.SubprocessError):
                            break
                    for name, _ in stand.services:
                        if name != "broker":
                            print((path / (name + ".log")).read_text()[-1200:], file=sys.stderr)
                    raise
    print("PASS infrastructure smoke only" if args.smoke else "PASS two dependent deliveries")


if __name__ == "__main__":
    main()
