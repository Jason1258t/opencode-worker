"""Private child processes for group.py. Own the broker, never join an external one."""
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess as sp
import sys
import time


def require(value, message):
    if not value:
        raise RuntimeError(message)


def read(path):
    return json.loads(path.read_bytes())


def command(argv, env):
    r = sp.run(argv, env=env, stdin=sp.DEVNULL, capture_output=True, timeout=30)
    require(not r.returncode, "control or preflight failed: " + Path(argv[0]).name)
    reply = json.loads(r.stdout)
    require(reply["version"] == 1 and reply["ok"] is True, "control rejected")
    return reply["data"]


# Pass a private Unix listener using the panel's existing systemd protocol.
# No shell, TCP panel, inherited user environment or additional socket.
ACTIVATE = """
import os, sys
fd = int(sys.argv[1])
os.dup2(fd, 3, inheritable=True)
os.set_inheritable(3, True)
if fd != 3:
    os.close(fd)
os.environ.update(LISTEN_PID=str(os.getpid()), LISTEN_FDS='1')
os.execv(sys.argv[2], sys.argv[2:])
"""


class Runtime:
    def __init__(self, root, release, nats, lock_fd, *, trial=None):
        self.root = root
        self.work = trial or root
        self.bin = release / "bin"
        self.nats = nats
        self.lock_fd = lock_fd
        self.config = root / "config"
        self.state = self.work / "state"
        self.profile = self.config / "worker.yaml"
        self.office_profile = self.profile
        self.settings = read(self.config / "group.json")
        self.registry = self.settings["projects"]
        self.worker = read(self.profile)
        self.processes = {}
        self.socket = self.work / (".panel-" + secrets.token_hex(4))
        self.base = dict(HOME=str(self.work), PATH="/usr/bin:/bin", LC_ALL="C",
                         GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1",
                         GIT_TERMINAL_PROMPT="0")
        self.providers = {}
        self.access = {}
        providers = self.config / "providers.json"
        if providers.exists():
            for k, v in read(providers).items():
                require(isinstance(v, str) and (
                    re.fullmatch("FS_[A-Z0-9_]+_FILE", k) and Path(v).is_absolute()
                    or re.fullmatch("FS_[A-Z0-9_]+_BASE_URL", k) and v.startswith(("https://", "http://127.0.0.1:"))
                ), "provider must reference a local file or a base URL")
                self.providers[k] = v
        if self.registry:
            self.base["FS_PROJECTS_DIR"] = str(self.state / "projects")
            policy = self.config / "github.json"
            if policy.exists() and not trial:
                self.access = dict(FS_GITHUB_POLICY=str(policy), FS_GITHUB_STATE=str(root / "github-issuance"))
        self.panel_providers = self.providers
        if trial:
            # The candidate cannot see old broker traffic or any actual project
            # through its watcher. Never reissue a token to test an upgrade.
            self.profile = trial / "worker.yaml"
            self.worker["worker"]["dataDir"] = str(self.state / "data")
            for m in self.worker.get("modules", []):
                m["configFile"] = str(self.config / m["configFile"])
            if "backend" in self.worker:
                for key in ("caFile", "certFile"):
                    self.worker["backend"][key] = str(self.config / self.worker["backend"][key])
            self.office_profile = trial / "dispatch-worker.yaml"
            self.office_profile.write_text(json.dumps(self.worker))
            self.worker["modules"] = []
            self.profile.write_text(json.dumps(self.worker))
            # The panel checks the presence of every environment name in
            # the registry policy. Give it no usable URL, key or egress file.
            self.panel_providers = {k: "disabled" for k in self.providers}
            self.providers = {}

    def worker_env(self):
        # The stopped inspector validates the same project profiles as the
        # Worker CLI. Never inherit the operator's environment or App access.
        return {**self.base, **self.providers}

    def cli(self, *args):
        return command([self.bin / "forge-spirits", "--config", self.profile, "--json", *args],
                       self.worker_env())

    def status(self):
        state = self.cli("status")
        require(state["workerId"] == self.worker["worker"]["id"] and state["epoch"] and
                type(state["paused"]) is bool and state.get("reason") != "task service unavailable",
                "invalid Worker status")
        return state

    def change(self, action, key, epoch):
        def confirm():
            r = self.cli("command", "show", key)
            require(r["phase"] == "applied" and r["intent"]["commandId"] == key and
                    r["intent"]["action"] == action and r["intent"]["expectedEpoch"] == epoch,
                    "unconfirmed maintenance command")
        try:
            self.cli(action, "--key", key)
        except (RuntimeError, sp.TimeoutExpired, OSError, ValueError):
            confirm()
            return
        confirm()

    def spawn(self, name, args, extra=None, listener=None):
        log = self.work / (name + ".log")
        fds = (self.lock_fd,)
        if listener is not None:
            fd = listener.fileno()
            fds += (fd,)
            args = [sys.executable, "-IB", "-c", ACTIVATE, str(fd), *args]
        with log.open("wb") as stream:
            self.processes[name] = sp.Popen(args, cwd=self.work, pass_fds=fds,
                stdin=sp.DEVNULL, stdout=stream, stderr=sp.STDOUT, env={**self.base, **(extra or {})})
        return self.processes[name]

    def alive(self):
        for name, child in self.processes.items():
            require(child.poll() is None, name + " exited")

    def wait(self, name, readback):
        until = time.monotonic() + 25
        while time.monotonic() < until:
            self.alive()
            try:
                result = readback()
                if result:
                    return result
            except (OSError, ValueError, RuntimeError):
                pass
            time.sleep(.15)
        raise RuntimeError(name + " not ready")

    def start_panel(self):
        port = self.settings["panelPort"]
        addr = f"127.0.0.1:{port}"
        args = [self.bin / "forge-backend-shared", "-local-user", "-panel-systemd",
                "-listen", addr, "-static-dir", self.bin.parent / "ui", "-data-dir", self.state / "data",
                "-connections", self.state / "profiles.db", "-analytics", self.state / "analytics.json"]
        if not self.registry:
            args += ["-office-dir", self.state / "office", "-office-project",
                     read(self.config / "dispatch.json")["project"], "-office-roster",
                     self.config / "roster.json", "-worker-profile", self.profile]
        env = {**self.panel_providers, **self.access}
        if self.registry:
            env["FS_REPOSITORY_POLICY"] = str(self.config / "repositories.json")
        if "backend" in self.worker:
            b = self.worker["backend"]
            args += ["-worker", self.worker["worker"]["id"], "-grpc", b["grpc"],
                     "-events", b["events"].split("/")[2], "-ca", self.config / "ca.pem",
                     "-cert", self.config / "server.pem", "-key", self.config / "server.key",
                     "-client-cert", self.config / "worker.pem"]
        with socket.socket(socket.AF_UNIX) as sock:
            sock.bind(str(self.socket))
            self.socket.chmod(0o600)
            sock.listen(64)
            self.spawn("panel", args, env, sock)

        def healthy():
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(2)
                client.connect(str(self.socket))
                client.sendall(f"GET /api/v1/workers HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n".encode())
                return client.recv(128).startswith(b"HTTP/1.1 200 ")
        self.wait("panel API", healthy)

    def start_office(self):
        token = secrets.token_hex(32)
        conf = self.work / "nats.conf"
        conf.write_text('authorization { token: "' + token + '" }\n')
        proc = self.spawn("broker", [self.nats, "-a", "127.0.0.1", "-p", "-1", "-js",
            "-c", conf, "-sd", self.state / "streams", "-ports_file_dir", self.work])
        ports = self.work / f"{self.nats.name}_{proc.pid}.ports"
        url = self.wait("private broker", lambda: read(ports)["nats"][0])
        require(re.fullmatch(r"nats://127\.0\.0\.1:[0-9]+", url), "broker is not local")
        args = [self.bin / "forge-dispatch", "-worker", self.office_profile]
        if self.registry:
            args.append("-projects-only")
        else:
            args += ["-policy", self.config / "dispatch.json", "-roster", self.config / "roster.json",
                     "-dir", self.state / "office"]
        self.spawn("office", args, dict(self.access, FS_NATS_URL=url, FS_NATS_TOKEN=token))
        marker = "registry ready" if self.registry else "connected"
        self.wait("office", lambda: "forge-dispatch: " + marker in (self.work / "office.log").read_text())
        if self.registry:
            for path in (self.state / "projects").iterdir():
                if path.is_dir() and (path / "READY").is_file():
                    receipt = "forge-dispatch: connected " + path.name
                    self.wait("project office", lambda: receipt in (self.work / "office.log").read_text().splitlines())

    def start(self, maintenance=False):
        self.cli("config", "doctor")
        self.start_panel()
        self.spawn("worker", [self.bin / "forge-spirits", "--config", self.profile, "serve"], self.providers)

        def ready():
            s = self.status()
            return s if "backend" not in self.worker or s["controlOnline"] and s["eventsOnline"] else None
        state = self.wait("Worker", ready)
        if maintenance:
            require(state["paused"] and state["active"] == state["reserved"] == 0, "maintenance pause lost")
        self.start_office()
        self.alive()
        return state

    def expose(self):
        os.replace(self.socket, self.root / "panel.sock")

    def stop(self):
        # Wait for owners to close their own files. If one fails, recovery
        # must re-check the closed state before any further phase transition.
        clean = True
        for name in ("panel", "office", "worker", "broker"):
            proc = self.processes.get(name)
            if proc is not None:
                if proc.poll() is None:
                    proc.terminate()
                try:
                    clean &= proc.wait(timeout=45) == 0
                except sp.TimeoutExpired:
                    clean = False
                if proc.poll() is not None:
                    self.processes.pop(name)
        require(clean, "unclean group stop")
        self.socket.unlink(missing_ok=True)
        if self.work == self.root:
            (self.root / "panel.sock").unlink(missing_ok=True)
        (self.work / "nats.conf").unlink(missing_ok=True)
