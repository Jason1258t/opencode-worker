"""Private mTLS startup and local registration drill. No provider traffic."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import re
import runpy
import select
import shutil
import socket
import sqlite3
import subprocess as sp
import sys
import tempfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
g = runpy.run_path(str(ROOT / "deploy/linux/group.py"))
check = g["require"]


def free_ports():
    sockets = [socket.socket() for _ in range(3)]
    try:
        for sock in sockets:
            sock.bind(("127.0.0.1", 0))
        return [str(sock.getsockname()[1]) for sock in sockets]
    finally:
        for sock in sockets:
            sock.close()


def ready(root, group, request, saved):
    runtime = group.runtime
    state = runtime.status()
    check(state["controlOnline"] and state["eventsOnline"] and state["paused"]
          and state["active"] == state["reserved"] == state["queued"] == 0, "registered group not idle")
    check(saved["state"] == "ready" and request()["items"] == [saved], "registration changed")
    project = root / "state/projects/example"
    marker = (project / "READY").read_text()
    check(re.fullmatch(r"v2 [a-f0-9]{64}\n", marker), "missing profile selector")
    profile = project / (".profile-" + marker[3:].strip())
    allow = g["read"](profile / "contractor.json")["envAllow"]
    check(sorted(allow) == sorted(runtime.providers) == ["FS_DUMMY_BASE_URL", "FS_DUMMY_FILE"],
          "provider not bound to contractor")
    connection, = request("/api/v1/connections")["items"]
    route, = request("/api/v1/routes")["items"]
    check(connection["id"] == "fixture" and connection["keyRef"] == "env:FS_DUMMY"
          and connection["baseUrl"] == runtime.providers["FS_DUMMY_BASE_URL"]
          and route["id"] == "coding" and route["connections"] == ["fixture"], "route not restored")
    check("forge-dispatch: connected example" in (root / "office.log").read_text().splitlines(), "office not ready")
    group.offices(live=True)
    return state["epoch"], (marker, connection, route)


def transition(root, group, request, saved, target, verify):
    previous = group.j["current"]
    epoch, baseline = ready(root, group, request, saved)
    providers = dict(group.runtime.providers)
    runtime = g["Runtime"]
    start, stop = runtime.start, runtime.stop
    trials = []

    def observe(r, maintenance=False):
        result = start(r, maintenance)
        if r.work != root:
            check(maintenance and result["paused"] and result["controlOnline"] and result["eventsOnline"]
                  and result["active"] == result["reserved"] == result["queued"] == 0, "candidate not ready")
            check(r.bin.parent == g["release"](root, target) and not any((r.state / "projects").iterdir())
                  and not r.access and not r.providers and r.panel_providers == {k: "disabled" for k in providers},
                  "trial acquired project or provider access")
            trials.append(result["epoch"])
        return result

    def incompatible(r):
        stop(r)
        if r.work != root:
            # Inject a schema mismatch only after a healthy candidate has
            # closed its private history. Never modify production/cold bytes.
            trial = root / (".trial-" + group.j["id"][:8]) / "state"
            check(r.state.resolve(strict=True) == trial, "unexpected candidate directory")
            path = trial / "data/history.db"
            with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)) as db:
                db.execute("PRAGMA user_version=91234")

    for fault in (True, False):
        # The group lock remains held by the real supervisor. Only the macOS
        # test adapter substitutes package verification when submitting.
        with patch.dict(g["submit"].__globals__, verify_linux=verify):
            g["submit"](root, target, previous["source"])
        op = g["read"](group.request)
        check(op["after"] == target and op["from"] == previous["source"], "incorrect update request")
        with patch.object(runtime, "start", observe), patch.object(runtime, "stop", incompatible if fault else stop):
            group.poll()
        expected = "rolled-back" if fault else "updated"
        chosen = previous if fault else target
        journal = g["read"](root / "group.json")
        check(not group.request.exists() and journal["id"] == op["id"] and journal["phase"] == expected
              and journal["current"] == chosen and journal["paused"] and journal["epoch"] == epoch
              and g["selected"](root) == group.runtime.bin.parent == g["release"](root, chosen),
              "unexpected group decision: " + journal["phase"])
        point = group.point
        trial = point / "test/state"
        check(len(trials) == (1 if fault else 2) and trials[-1] != epoch, "candidate trial was skipped")
        cold = g["inventory"](point / "cold")
        check(cold == g["read"](point / "proof.json")["data"], "cold copy changed")
        history = "data/history.db"
        check(cold["schemas"][history][0] != 91234 and (g["schema"](trial / history)[0] == 91234) == fault,
              "fault not isolated")
        new_epoch, actual = ready(root, group, request, saved)
        check(new_epoch == journal["finalEpoch"] and new_epoch != epoch and new_epoch not in trials
              and actual == baseline and group.runtime.providers == providers, "registry recovery mismatch")
        epoch = new_epoch
        print("PASS registry", expected, "after healthy mTLS trial, isolated provider, unchanged READY and route")


def exercise(root, setup, nats, slot, pin, verify=g["verify_linux"], mirror=None,
             provider_url="https://example.invalid/v1", target=None):
    if mirror is None:
        mirror = root.parent / "mirror" if verify is g["verify_linux"] else root / "mirror"
    mirror.mkdir()
    env = {"HOME": str(root), "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "PATH": "/usr/bin:/bin"}
    def git(*args):
        return sp.check_output(["/usr/bin/git", "-C", mirror, *args], env=env, timeout=10).decode().strip()
    git("init", "-q", "--template=", "-b", "source")
    (mirror / "a.json").write_text("{}")
    git("add", "a.json")
    git("-c", "user.name=operator", "-c", "user.email=local@invalid", "commit", "-m", "fixture")
    head = git("rev-parse", "HEAD")
    # Exercise allowlisted provider references in the stopped inspector.
    # No provider is contacted while this registry is paused.
    stub = root.parent / "offline-provider"
    with stub.open("x") as out:
        out.write("offline")
    stub.chmod(0o600)
    panel, grpc, events = free_ports()
    args = setup["parser"]().parse_args([str(root), "--source", pin["source"], "--manifest-sha256",
            pin["manifest"], "--worker", "build", "--opencode", "/usr/bin/true", "--nats", str(nats),
            "--provider", "FS_DUMMY", provider_url, str(stub),
            "--route", "coding", "--mirror", "fixture", str(mirror), "--paused", "--panel", panel,
            "--grpc", grpc, "--events", events])
    if verify is g["verify_linux"]:
        setup["initialize"](args)
    else:
        config = root / "config"
        config.mkdir()
        for name, value in setup["parameters"](args).items():
            g["write"](config / name, value)
        setup["certificates"](config)
        g["initialize"](root, pin, nats, None, verify)
    check((root / "state/data").is_dir() and not list((root / "state/projects").iterdir()), "unexpected initial data")
    url = "http://127.0.0.1:" + panel
    def request(path="/api/v1/repository-profiles", body=None):
        command = ["/usr/bin/curl", "-q", "--noproxy", "*", "--max-time", "8", "-fsS",
                   "--unix-socket", root / "panel.sock", url + path]
        if body:
            command += ["-H", "Origin: " + url, "-H", "Idempotency-Key: registry-test",
                        "-H", "Content-Type: application/json", "--data", json.dumps(body)]
        raw = sp.check_output(command, env=env, timeout=10)
        return raw if path == "/" else json.loads(raw)
    def connections(*args):
        sp.run([slot / "bin/forge-connections", "-db", root / "state/profiles.db", *args],
               env=env, timeout=15, check=True, stdout=sp.DEVNULL)
    with g["lock"](root / "group.lock") as fd:
        group = g["Group"](root, fd, verify)
        try:
            group.recover()
            state = group.runtime.status()
            check(state["controlOnline"] and state["eventsOnline"] and state["paused"], "mTLS or pause")
            check(b"<html" in request("/") and request()["items"] == [], "first panel")
            connections("-id", "fixture", "-name", "Fixture", "-model", "unused", "-format", "openai-chat",
                        "-url", provider_url, "-key-ref", "env:FS_DUMMY", "-enabled", "-key", "c", "save")
            connections("-id", "coding", "-connections", "fixture", "-harness", "opencode", "-key", "r", "route-save")
            body = dict(projectId="example", repository="local:fixture", branch="source", environment="linux",
                        check="json", paths=["a.json"], route="coding", timeoutSeconds=120)
            saved = request(body=body)
            check(saved["commit"] == head and request()["items"] == [saved], "registration readback")
            group.runtime.wait("project office", lambda: "forge-dispatch: connected example" in (root / "office.log").read_text())
            group.offices(live=True)
            group.stop()
            group.inspect()
            group.offices(live=False)
            g["inventory"](root / "state")
            group.recover()
            ready(root, group, request, saved)
            print("PASS private panel, mTLS, empty registry, local project, office and paused restart")
            if target:
                transition(root, group, request, saved, target, verify)
        finally:
            group.stop()
    return args, request, saved


def main(after=None, description=__doc__):
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--pin", required=True)
    parser.add_argument("--nats", type=Path, required=True)
    parser.add_argument("--upgrade-to", nargs=2, metavar=("BUNDLE", "PIN"),
                        help="also exercise rollback and update to a distinct verified build")
    args = parser.parse_args()
    check(os.geteuid() != 0 and args.bundle.is_absolute() and args.nats.is_absolute(),
          "use an unprivileged user and absolute paths")
    verify = g["verify_linux"]
    if sys.platform == "darwin":
        verify = runpy.run_path(str(Path(__file__).with_name("run.py")))["local_verify"]
    setup = runpy.run_path(str(ROOT / "deploy/linux/bootstrap.py"))
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="f13-") as temp, socket.socket() as trap:
        trap.bind(("127.0.0.1", 0))
        trap.listen()
        provider_url = f"http://127.0.0.1:{trap.getsockname()[1]}/v1"
        root = Path(temp).resolve() / "instance"
        root.mkdir()

        def stage(bundle, pin):
            check(bundle.is_absolute(), "expected absolute bundle path")
            source = dict(line.split("=", 1) for line in (bundle / "BUILD").read_text().splitlines())["source"]
            receipt = dict(source=source, manifest=pin)
            slot = g["release"](root, receipt)
            check(not slot.exists(), "upgrade requires two distinct source commits")
            shutil.copytree(bundle, slot, symlinks=True)
            verify(slot, receipt)
            return receipt

        receipt = stage(args.bundle, args.pin)
        target = stage(Path(args.upgrade_to[0]), args.upgrade_to[1]) if args.upgrade_to else None
        slot = g["release"](root, receipt)
        inputs, request, saved = exercise(root, setup, args.nats, slot, receipt, verify,
                                          root.parent / "mirror", provider_url, target)
        if after:
            after(root, g, verify, setup, inputs, request, saved, target or receipt)
        check(not select.select([trap], [], [], 0)[0], "unexpected connection to offline provider")
        print("PASS no provider connections")


if __name__ == "__main__":
    main()
