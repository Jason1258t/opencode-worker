"""Private mTLS startup and local registration drill. No provider traffic."""
import argparse
import json
import os
from pathlib import Path
import runpy
import shutil
import socket
import subprocess as sp
import sys
import tempfile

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


def exercise(root, setup, nats, slot, pin, verify=g["verify_linux"], mirror=None):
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
    stub.write_text("offline")
    stub.chmod(0o600)
    panel, grpc, events = free_ports()
    args = setup["parser"]().parse_args([str(root), "--source", pin["source"], "--manifest-sha256",
            pin["manifest"], "--worker", "build", "--opencode", "/usr/bin/true", "--nats", str(nats),
            "--provider", "FS_DUMMY", "https://example.invalid/v1", str(stub),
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
                        "-url", "https://example.invalid/v1", "-key-ref", "env:FS_DUMMY", "-enabled", "-key", "c", "save")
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
            check(request()["items"] == [saved] and group.runtime.status()["paused"], "registration changed")
            print("PASS private panel, mTLS, empty registry, local project, office and paused restart")
        finally:
            group.stop()
    return args, request, saved


def main(after=None, description=__doc__):
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--pin", required=True)
    parser.add_argument("--nats", type=Path, required=True)
    args = parser.parse_args()
    check(os.geteuid() != 0 and args.bundle.is_absolute() and args.nats.is_absolute(),
          "use an unprivileged user and absolute paths")
    verify = g["verify_linux"]
    if sys.platform == "darwin":
        verify = runpy.run_path(str(Path(__file__).with_name("run.py")))["local_verify"]
    setup = runpy.run_path(str(ROOT / "deploy/linux/bootstrap.py"))
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="f13-") as temp:
        root = Path(temp).resolve() / "instance"
        root.mkdir()
        source = dict(line.split("=", 1) for line in (args.bundle / "BUILD").read_text().splitlines())["source"]
        receipt = dict(source=source, manifest=args.pin)
        slot = g["release"](root, receipt)
        shutil.copytree(args.bundle, slot, symlinks=True)
        inputs, request, saved = exercise(root, setup, args.nats, slot, receipt, verify, root.parent / "mirror")
        if after:
            after(root, g, verify, setup, inputs, request, saved)


if __name__ == "__main__":
    main()
