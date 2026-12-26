#!/usr/bin/env python3
"""Operate one private Forge Spirits group. See group.md for the recovery boundary."""
import argparse
from contextlib import closing, contextmanager, redirect_stdout
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import shutil
import signal
import sqlite3
import stat
import subprocess as sp
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
runtime = runpy.run_path(str(HERE / "group_runtime.py"))
Runtime, read, require, command = (runtime[k] for k in ("Runtime", "read", "require", "command"))
TERMINAL = ("ready", "updated", "rolled-back", "rejected")
ERRORS = (OSError, sqlite3.Error, ValueError, RuntimeError, sp.SubprocessError, KeyError, TypeError)


def digest(path):
    with path.open("rb") as stream:
        h = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
        return h.hexdigest()


def sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(json.dumps(data, sort_keys=True).encode())
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)
    sync(path.parent)


@contextmanager
def lock(path):
    raw = os.open(path, os.O_NOFOLLOW | os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fd = fcntl.fcntl(raw, fcntl.F_DUPFD_CLOEXEC, 10)
    finally:
        os.close(raw)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield fd
    finally:
        os.close(fd)


def private(path):
    st = path.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and stat.S_IMODE(st.st_mode) == 0o700
            and path == path.resolve(strict=True), "expected owned private directory without symlinks")


def private_file(path):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and st.st_nlink == 1
            and not stat.S_IMODE(st.st_mode) & 0o077, "expected private file without links")
    return st


def validate(root):
    private(root)
    config = root / "config"
    private(config)
    settings = read(config / "group.json")
    require(type(settings["panelPort"]) is int and 0 < settings["panelPort"] <= 65535
            and type(settings["projects"]) is bool and settings.keys() == {"projects", "panelPort"},
            "invalid group configuration")
    cfg = read(config / "worker.yaml")
    require(cfg["worker"]["dataDir"] == "../state/data" and
            cfg["tasks"] == {"driver": "sqlite", "path": "tasks.db"} and
            cfg["history"] == {"driver": "sqlite", "path": "history.db"} and
            cfg["artifacts"] == {"driver": "local", "directory": "artifacts"}, "unsupported data owner")
    if settings["projects"]:
        require(not cfg.get("modules") and "backend" in cfg, "registry requires mTLS and no primary modules")
    else:
        require({m["id"]: m["configFile"] for m in cfg["modules"] if m["enabled"]} ==
                {"contractor": "contractor.yaml", "delivery": "delivery.json"} and len(cfg["modules"]) == 2,
                "expected one local project with delivery")
    if "backend" in cfg:
        b = cfg["backend"]
        require(b["caFile"] == "ca.pem" and b["certFile"] == "worker.pem" and
                b["keyRef"] == "file:" + str(config / "worker.key") and
                re.fullmatch(r"127\.0\.0\.1:[1-9][0-9]{0,4}", b["grpc"]) and
                re.fullmatch(r"wss://127\.0\.0\.1:[1-9][0-9]{0,4}/internal/worker/v1/events", b["events"]),
                "expected private loopback mTLS")


def schema(path):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True, timeout=5)) as db:
        require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "invalid closed database")
        layout = db.execute("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").fetchall()
        require(layout, "empty application database")
        return [db.execute("PRAGMA user_version").fetchone()[0], hashlib.sha256(repr(layout).encode()).hexdigest()]


def inventory(root, flush=False):
    """Cold bytes only. No walk through links, special files, mounts or SQLite sidecars."""
    return _inventory(root, flush, config=False)


def config_inventory(root):
    # Only the policy at this exact location may come from an external
    # read-only bind. No other cold tree gets this exception.
    return _inventory(root, False, config=True)


def external_policy(path, original):
    def identity(st):
        require(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and st.st_nlink == 1
                and stat.S_IMODE(st.st_mode) in (0o600, 0o640) and st.st_size > 0,
                "expected private root-owned GitHub policy")
        return dict(device=st.st_dev, inode=st.st_ino, uid=st.st_uid, gid=st.st_gid,
                    mode=stat.S_IMODE(st.st_mode), size=st.st_size, modified=st.st_mtime_ns)

    expected = identity(original)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        require(identity(os.fstat(fd)) == expected and os.fstatvfs(fd).f_flag & os.ST_RDONLY,
                "external GitHub policy requires a read-only mount")
        h = hashlib.sha256()
        for block in iter(lambda: os.read(fd, 65536), b""):
            h.update(block)
        require(identity(os.fstat(fd)) == expected == identity(path.lstat())
                and os.fstatvfs(fd).f_flag & os.ST_RDONLY, "GitHub policy changed during inspection")
        return dict(expected, sha256=h.hexdigest())
    finally:
        os.close(fd)


def _inventory(root, flush, *, config):
    files, schemas = {}, {}
    evidence = {"files": files, "schemas": schemas}
    dev = root.lstat().st_dev

    def visit(path):
        st = path.lstat()
        name = path.relative_to(root).as_posix()
        if config and name == "github.json" and st.st_uid != os.geteuid():
            evidence["externalGithub"] = external_policy(path, st)
            return
        require(st.st_dev == dev and st.st_uid == os.geteuid(), "foreign data owner or filesystem")
        if stat.S_ISDIR(st.st_mode):
            files[name] = [stat.S_IMODE(st.st_mode), "dir"]
            for item in path.iterdir():
                visit(item)
            if flush:
                sync(path)
            return
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, "unsupported data link or special file")
        require(not name.endswith((".db-wal", ".db-shm", ".db-journal")), "unclosed SQLite transaction")
        if name in ("data/state.db", "data/history.db", "data/tasks.db", "data/backend.db",
                    "office/office.db", "profiles.db", "stats.db") or name.endswith("/office/office.db"):
            schemas[name] = schema(path)
        files[name] = [stat.S_IMODE(st.st_mode), digest(path)]
        if flush:
            with path.open("rb") as f:
                os.fsync(f.fileno())
    visit(root)
    return evidence


def trial_compatible(cold, tested, expected, layouts):
    # Project offices are checked by their owner and never opened in a trial.
    original = {k: v for k, v in expected.items() if not k.startswith("projects/")}
    if layouts.keys() != original.keys():
        return False
    changed = {name for name in original if layouts[name] != original[name]}
    if not changed:
        return True
    if changed != {"profiles.db"} or layouts["profiles.db"][0] != original["profiles.db"][0]:
        return False

    # Only gateway.Open's additive reason table is compatible with the
    # previous preview. Match the precise sqlite_master text, index owner
    # and old layout without applying any DDL to either closed database.
    additions = [
        ("table", "fs_inference_reason", "fs_inference_reason",
         "CREATE TABLE fs_inference_reason (\n"
         "   id text not null, harness text not null, observed integer not null, "
         "reason text not null, primary key(id,harness))"),
        ("index", "sqlite_autoindex_fs_inference_reason_1", "fs_inference_reason", None),
    ]
    query = "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"

    def profiles(folder):
        uri = (folder / "profiles.db").as_uri() + "?mode=ro&immutable=1"
        return closing(sqlite3.connect(uri, uri=True, timeout=5))

    with profiles(cold) as old, profiles(tested) as new:
        before = old.execute(query).fetchall()
        allowed = sorted(before + additions, key=lambda row: row[:2])
        return (new.execute(query).fetchall() == allowed
                and new.execute("SELECT 1 FROM fs_inference_reason LIMIT 1").fetchone() is None)


def verify_linux(root, receipt):
    verifier = runpy.run_path(str(HERE / "verify-preview.py"))
    verifier["verify"](root, receipt["source"], receipt["manifest"])


def release(root, receipt):
    require(re.fullmatch("[0-9a-f]{40}", receipt["source"]) and
            re.fullmatch("[0-9a-f]{64}", receipt["manifest"]), "invalid package pin")
    return root / "releases" / ("forge-spirits-preview-" + receipt["source"] + "-linux-amd64")


def select(root, receipt):
    target = release(root, receipt)
    link = root / (".current-" + secrets.token_hex(8))
    link.symlink_to(target.relative_to(root))
    os.replace(link, root / "current")
    sync(root)


def selected(root):
    return root / os.readlink(root / "current")


def tool(path):
    require(path.is_absolute() and path.is_file() and os.access(path, os.X_OK), "expected executable tool")
    return {"path": str(path.resolve(strict=True)), "digest": digest(path)}


def initialize(root, pin, nats, inspector, verify=verify_linux):
    validate(root)
    with lock(root / "group.lock"):
        require(not os.path.lexists(root / "group.json") and not os.path.lexists(root / "current"),
                "profile already initialized")
        slot = release(root, pin)
        verify(slot, pin)
        info = dict(root=str(root), current=pin, phase="ready", nats=tool(nats),
                    inspector=tool(inspector or slot / "bin/forge-lifecycle"))
        for name in ("updates", "github-issuance", "state"):
            (root / name).mkdir(mode=0o700)
        (root / "state/data").mkdir(mode=0o700)
        if read(root / "config/group.json")["projects"]:
            (root / "state/projects").mkdir(mode=0o700)
        select(root, pin)
        write(root / "group.json", info)


class Group:
    def __init__(self, root, fd, verify=verify_linux):
        validate(root)
        self.root, self.fd, self.verify = root, fd, verify
        self.journal = root / "group.json"
        self.request = root / "request.json"
        self.j = read(self.journal)
        require(self.j["root"] == str(root), "foreign group journal")
        for key in ("nats", "inspector"):
            require(tool(Path(self.j[key]["path"])) == self.j[key], "changed maintenance tool")
        for name in ("state", "updates", "github-issuance"):
            private(root / name)
        self.nats = Path(self.j["nats"]["path"])
        self.runtime = None

    def save(self, phase, **values):
        # On an uncertain fsync or rename the caller must reload this file.
        record = dict(self.j, phase=phase, **values)
        write(self.journal, record)
        self.j = record

    def checked(self, pin):
        path = release(self.root, pin)
        self.verify(path, pin)
        return path

    def issuance_directory(self, *, attach=False):
        folder = self.root / "github-issuance"
        private(folder)
        info = folder.lstat()
        identity = dict(device=info.st_dev, inode=info.st_ino)
        if "issuanceDirectory" in self.j:
            require(self.j["issuanceDirectory"] == identity,
                    "GitHub issuance directory changed, restore the original mount")
        elif attach and os.path.lexists(self.root / "config/github.json"):
            # Pin before the first consumer starts. A missing bind must never
            # silently switch subsequent starts to the empty mount point.
            self.save(self.j["phase"], issuanceDirectory=identity)

    def run(self, pin, maintenance):
        slot = self.checked(pin)
        require(selected(self.root) == slot, "unexpected selected package")
        policy = self.root / "config/github.json"
        if os.path.lexists(policy):
            info = policy.lstat()
            if info.st_uid != os.geteuid():
                external_policy(policy, info)
        self.issuance_directory(attach=True)
        self.runtime = Runtime(self.root, slot, self.nats, self.fd)
        return self.runtime.start(maintenance)

    def stop(self):
        if self.runtime is not None:
            # Record the catalog through its owner, never by opening tasks.db
            # here. Only a normal, exposed registry can supply this observation.
            projects = None
            try:
                if (self.j["phase"] in TERMINAL and self.runtime.registry
                        and (self.root / "panel.sock").is_socket()):
                    projects = sorted(p["projectId"] for p in self.runtime.cli("project", "list"))
            finally:
                self.runtime.stop()
                self.runtime = None
            if projects is not None and projects != self.j.get("knownProjects"):
                require(set(self.j.get("knownProjects", [])) <= set(projects), "registered project disappeared")
                require(read(self.journal) == self.j, "reconcile changed journal before recording projects")
                self.save(self.j["phase"], knownProjects=projects)

    def inspect(self, live=False):
        self.issuance_directory()
        for path in (self.root / "github-issuance").iterdir():
            st = path.lstat()
            require(re.fullmatch(r"issuance-[1-9][0-9]*-[1-9][0-9]*\.pending\.revoked-[1-9][0-9]*", path.name)
                    and stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                    and stat.S_IMODE(st.st_mode) == 0o600 and st.st_nlink == 1, "reconcile GitHub issuance first")
        r = Runtime(self.root, selected(self.root), self.nats, self.fd)
        argv = [self.j["inspector"]["path"], "--config", r.profile, "inspect-idle"]
        state = command(argv + (["--observe"] if live else []), r.base if live else r.worker_env())
        require(state["stopped"] is (not live) and state["workerId"] == r.worker["worker"]["id"],
                "incomplete idle inspection")
        return state

    def offices(self, live):
        # A Worker can already be idle while Office still has to publish
        # its final receipt. Use the owner's uncapped backup contract.
        state = self.root / "state"
        locations = [state / "office"]
        if read(self.root / "config/group.json")["projects"]:
            locations = []
            for entry in (state / "projects").iterdir():
                if entry.is_dir():
                    private(entry)
                    require((entry / "READY").is_file(), "unfinished registration")
                    locations.append(entry / "office")
        tool = release(self.root, self.j["current"]) / "bin/forge-office-backup"
        for location in locations:
            private(location)
            with tempfile.TemporaryDirectory(dir=self.root / "updates") as tmp:
                folder = Path(tmp)
                if live:
                    args = [tool, "-from", location, "-to", folder / "copy", "backup"]
                else:
                    shutil.copyfile(location / "office.db", folder / "snapshot.sqlite")
                    args = [tool, "-from", folder, "verify"]
                reply = sp.run(args, stdin=sp.DEVNULL, capture_output=True, timeout=30, env={"PATH": "/usr/bin:/bin"})
                require(reply.returncode == 0 and json.loads(reply.stdout)["pending"] == [],
                        "unresolved office orders or invalid ledger")

    def cold(self):
        state = self.inspect()
        require(state["paused"] and state["pauses"] == self.j["pauses"], "maintenance pause changed")

    @property
    def point(self):
        require(re.fullmatch("[0-9a-f]{24}", self.j["id"]), "bad transaction identity")
        return self.root / "updates" / self.j["id"]

    def snapshot(self):
        self.cold()
        source = self.root / "state"
        config = config_inventory(self.root / "config")
        require(config.get("externalGithub") == self.j.get("externalGithub"),
                "external GitHub policy changed after preflight")
        proof = inventory(source)
        self.offices(live=False)
        require({"data/state.db", "data/history.db", "data/tasks.db", "data/backend.db", "profiles.db"}
                <= proof["schemas"].keys(), "missing required database")
        self.point.mkdir()
        sync(self.point.parent)
        backup = self.point / "cold"
        shutil.copytree(source, backup, symlinks=True)
        require(inventory(backup, flush=True) == proof, "cold copy changed")
        write(self.point / "proof.json", dict(id=self.j["id"], data=proof, config=config))
        self.save("testing", proof=digest(self.point / "proof.json"))

    def check_point(self):
        self.cold()
        path = self.point / "proof.json"
        require(digest(path) == self.j["proof"], "changed snapshot evidence")
        proof = read(path)
        require(proof["id"] == self.j["id"] and proof["config"] == config_inventory(self.root / "config")
                and proof["data"] == inventory(self.point / "cold") == inventory(self.root / "state"),
                "offline reconciliation required")
        return proof["data"]["schemas"]

    def trial(self):
        # No writes to the original dataset, no inherited workspaces, credentials
        # for issuing GitHub tokens, pending messages or registered destinations.
        expected = self.check_point()
        trial = self.root / (".trial-" + self.j["id"][:8])
        data = trial / "state"
        trial.mkdir()
        for name in ("data", "projects"):
            (data / name).mkdir(parents=True)
        for name in expected:
            if name.startswith("projects/"):
                continue
            (data / name).parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(self.point / "cold" / name, data / name)
        candidate = Runtime(self.root, self.checked(self.j["after"]), self.nats, self.fd, trial=trial)
        if candidate.registry:
            # Use the candidate's own profile reader before opening any real
            # consumer. A registry upgrade must also understand existing READYs.
            active = Runtime(self.root, candidate.bin.parent, self.nats, self.fd)
            state = command([candidate.bin / "forge-lifecycle", "--config", active.profile, "inspect-idle"],
                            active.worker_env())
            require(state["stopped"] and state["paused"] and state["pauses"] == self.j["pauses"],
                    "candidate rejected the closed registry")
        try:
            candidate.start(maintenance=True)
        finally:
            candidate.stop()
        layouts = inventory(data)["schemas"]
        trial.rename(self.point / "test")
        sync(self.point)
        sync(self.root)
        require(trial_compatible(self.point / "cold", self.point / "test/state", expected, layouts),
                "migration needs an explicit compatibility plan")

    def update(self, op):
        before, after = self.j["current"], op["after"]
        require(self.j["phase"] in TERMINAL and before["source"] == op["from"]
                and before["source"] != after["source"], "stale or duplicate update request")
        self.checked(before)
        self.checked(after)
        require(selected(self.root) == release(self.root, before), "stale selector")
        config = config_inventory(self.root / "config")
        r = self.runtime
        state = r.status()
        observed = self.inspect(live=True)
        self.offices(live=True)
        require(observed["paused"] is state["paused"] and state["reserved"] == state["active"] == 0,
                "Worker is busy")
        paused = state["paused"]
        self.save("pausing", id=op["id"], before=before, after=after, paused=paused,
                  externalGithub=config.get("externalGithub"), epoch=state["epoch"],
                  pauses=observed["pauses"] + int(not paused))
        if not paused:
            r.change("pause", self.j["id"] + "-pause", state["epoch"])
        now = r.status()
        require(now["paused"] and now["epoch"] == state["epoch"] and now["active"] == now["reserved"] == 0,
                "Worker did not drain")
        self.save("stopping")
        self.stop()
        self.snapshot()
        select(self.root, after)
        try:
            Runtime(self.root, self.checked(after), self.nats, self.fd).cli("config", "doctor")
            self.trial()
        except ERRORS:
            self.recover()
            return
        self.check_point()
        self.checked(after)
        # From here the real broker and dispatcher can write. Recovery may
        # complete this decision, never replace real state from a snapshot.
        self.save("committing", current=after)
        self.finish()

    def finish(self):
        chosen = self.j["current"]
        phase = self.j["phase"]
        require(phase in ("committing", "reverting", "resuming"), "invalid restart phase")
        if phase != "resuming":
            self.cold()
        now = self.run(chosen, maintenance=phase != "resuming")
        r = self.runtime
        require(now["epoch"] != self.j["epoch"], "stale Worker generation")
        if not self.j["paused"]:
            paused = self.inspect(live=True) if now["paused"] else None
            if paused:
                require(paused["pauses"] == self.j["pauses"], "additional operator pause")
            own = self.j["id"] + "-pause"
            result = r.cli("command", "show", own)
            require(result["phase"] == "applied" and result["intent"]["commandId"] == own and
                    result["intent"]["action"] == "pause" and result["intent"]["expectedEpoch"] == self.j["epoch"],
                    "technical pause not owned by update")
            key = self.j["id"] + "-resume"
            if phase == "resuming":
                prior = r.cli("command", "show", key)
                require(prior["phase"] == "applied" and prior["intent"]["commandId"] == key and
                        prior["intent"]["action"] == "resume" and
                        prior["intent"]["expectedEpoch"] == self.j["resumeEpoch"], "reconcile resume first")
            else:
                self.save("resuming", resumeEpoch=now["epoch"])
                r.change("resume", key, now["epoch"])
        final = r.status()
        require(final["paused"] is self.j["paused"] and final["epoch"] == now["epoch"],
                "unexpected final pause or generation")
        outcome = "updated" if chosen == self.j["after"] else "rolled-back"
        self.save(outcome, finalEpoch=final["epoch"])
        r.expose()

    def installed_data(self):
        state = self.root / "state"
        private(state / "data")
        if read(self.root / "config/group.json")["projects"]:
            private(state / "projects")
            for project in self.j.get("knownProjects", []):
                require(re.fullmatch(r"[a-z][a-z0-9_-]{0,40}", project), "invalid known project")
                folder = state / "projects" / project
                # A recorded TaskService registration can still be waiting
                # for READY. Allow the registrar to reconcile that operation.
                for path in (folder, folder / "repo", folder / "work.git"):
                    try:
                        private(path)
                    except FileNotFoundError as e:
                        raise RuntimeError("registered project files missing") from e
        for name in ("data/state.db", "data/tasks.db", "data/history.db", "data/backend.db", "profiles.db"):
            require(private_file(state / name).st_size > 0, "missing or invalid initialized dataset")

    def retirement_digest(self, retirement):
        # The issuer's journal must never be copied into an independent owner.
        # This flow deliberately supports only registry profiles without App use.
        require(self.j.get("initialized") is True and read(self.root / "config/group.json")["projects"],
                "expected initialized registry")
        require(not os.path.lexists(self.request), "pending group update")
        require("issuanceDirectory" not in self.j and not os.path.lexists(self.root / "config/github.json")
                and not any((self.root / "github-issuance").iterdir()),
                "disconnect GitHub App first and preserve its original issuance journal")
        self.installed_data()
        private_file(self.journal)
        for name in ("group.json", "worker.yaml", "ca.pem", "worker.pem", "worker.key",
                     "server.pem", "server.key", "repositories.json", "providers.json"):
            private_file(self.root / "config" / name)
        selected_path = os.readlink(self.root / "current")
        require(selected_path == str(release(self.root, self.j["current"]).relative_to(self.root)),
                "unexpected selected package")
        # Include the complete cold project tree (also untracked files), all
        # retained releases and update evidence. Never follow a backup link.
        trees = {name: inventory(self.root / name)
                 for name in ("config", "state", "updates", "releases", "github-issuance")}
        require(not any(re.fullmatch(r"projects/[^/]+/(?:[.]profile-[^/]+/)?github[.]json", name)
                        for name in trees["state"]["files"]), "profile still has GitHub project bindings")
        projects = sorted(p.name for p in (self.root / "state/projects").iterdir() if p.is_dir())
        require(projects == self.j.get("knownProjects"), "clean registry stop required before retirement")
        journal = dict(self.j, phase="retired", retirement=retirement)
        proof = dict(version=1, uid=os.geteuid(), journal=journal, selected=selected_path, trees=trees)
        return hashlib.sha256(json.dumps(proof, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

    def check_retirement(self, retirement, expected=None):
        actual = self.retirement_digest(retirement)
        require(expected is None or actual == expected, "retirement proof mismatch")
        # Do not execute anything in a restored copy before matching the
        # operator's independent digest. Recheck after the offline inspections.
        self.checked(self.j["current"])
        require(self.inspect()["paused"], "pause Worker before retirement")
        self.offices(live=False)
        require(self.retirement_digest(retirement) == actual, "closed profile changed during inspection")
        return actual

    def retire(self):
        require(self.j["phase"] in TERMINAL, "group not ready for retirement")
        retirement = dict(id=secrets.token_hex(12), previous=self.j["phase"])
        proof = self.check_retirement(retirement)
        self.save("retired", retirement=dict(retirement, proof=proof))
        return proof

    def restore(self, proof):
        require(self.j["phase"] == "retired", "expected retired group")
        self.verify_restore(proof)
        self.save("restored")

    def verify_restore(self, proof):
        record = dict(self.j["retirement"])
        expected = record.pop("proof")
        require(record["previous"] in TERMINAL and re.fullmatch("[0-9a-f]{64}", proof)
                and expected == proof, "wrong retirement proof")
        self.check_retirement(record, proof)

    def recover(self):
        phase = self.j["phase"]
        require(phase != "retired", "retired group requires restore with the saved proof")
        if phase == "restored":
            proof = self.j["retirement"]["proof"]
            self.verify_restore(proof)
            phase = self.j["retirement"]["previous"]
            self.save(phase, retirement=None, lastRestore=proof)
        if phase in TERMINAL:
            if self.j.get("initialized"):
                self.installed_data()
            self.run(self.j["current"], False)
            if not self.j.get("initialized"):
                self.save(phase, initialized=True)
            self.runtime.expose()
            return
        if phase in ("pausing", "stopping", "testing"):
            before = self.j["before"]
            self.checked(before)
            if phase == "testing":
                require(selected(self.root) in [release(self.root, s) for s in (before, self.j["after"])],
                        "foreign selector")
                self.check_point()
                select(self.root, before)
            else:
                require(selected(self.root) == release(self.root, before), "foreign selector")
                state = self.inspect()
                if phase == "pausing" and not self.j["paused"] and not state["paused"]:
                    require(state["pauses"] + 1 == self.j["pauses"], "pause changed")
                    self.save("rolled-back")
                    self.recover()
                    return
            self.cold()
            self.save("reverting", current=before)
        self.finish()

    def poll(self):
        self.runtime.alive()
        if not self.request.exists():
            return
        op = read(self.request)
        if self.j.get("id") != op["id"]:
            try:
                self.update(op)
            except ERRORS:
                current = read(self.journal)
                if current["phase"] not in TERMINAL or current.get("id") == op["id"]:
                    raise
                self.save("rejected", id=op["id"])
                print("update rejected during preflight", file=sys.stderr, flush=True)
        self.request.unlink()
        sync(self.root)


def submit(root, pin, source):
    with lock(root / "request.lock"):
        journal = read(root / "group.json")
        try:
            with lock(root / "group.lock"):
                raise RuntimeError("group supervisor is not running")
        except BlockingIOError:
            pass
        require(not os.path.lexists(root / "request.json") and journal["phase"] in TERMINAL
                and journal["current"]["source"] == source and pin["source"] != source, "busy or stale selector")
        with redirect_stdout(sys.stderr):
            verify_linux(release(root, pin), pin)
        op = {"id": secrets.token_hex(12), "after": pin, "from": source}
        write(root / "request.json", op)
        print(json.dumps(op))


def serve(root):
    stopped = False

    def stop(*_):
        nonlocal stopped
        stopped = True
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    with lock(root / "group.lock") as fd:
        group = Group(root, fd)
        try:
            group.recover()
            while not stopped:
                group.poll()
                time.sleep(.25)
        finally:
            group.stop()


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    actions = parser.add_subparsers(dest="action", required=True)
    init = actions.add_parser("init")
    init.add_argument("--nats", required=True, type=Path)
    init.add_argument("--inspector", type=Path)
    update = actions.add_parser("update")
    update.add_argument("--from-source", required=True)
    for cmd in (init, update):
        cmd.add_argument("--source", required=True)
        cmd.add_argument("--manifest-sha256", required=True)
    actions.add_parser("retire")
    actions.add_parser("restore").add_argument("--proof", required=True)
    actions.add_parser("status")
    actions.add_parser("serve")
    args = parser.parse_args()
    root = args.root
    try:
        private(root)
        require(os.geteuid() != 0, "use a dedicated unprivileged user")
        if args.action == "status":
            print(json.dumps({"journal": read(root / "group.json"), "selected": str(selected(root)),
                              "request": read(root / "request.json") if (root / "request.json").exists() else None}))
        elif args.action in ("retire", "restore"):
            private_file(root / "group.lock")
            # submit() also uses this order. A held group lock alone could
            # otherwise make a stopped installation look like a live owner.
            with lock(root / "request.lock"), lock(root / "group.lock") as fd, redirect_stdout(sys.stderr):
                group = Group(root, fd)
                if args.action == "retire":
                    proof = group.retire()
                else:
                    proof = args.proof
                    group.restore(proof)
            print(json.dumps(dict(phase=group.j["phase"], proof=proof)))
        elif args.action == "serve":
            serve(root)
        else:
            pin = dict(source=args.source, manifest=args.manifest_sha256)
            if args.action == "init":
                initialize(root, pin, args.nats, args.inspector)
            else:
                submit(root, pin, args.from_source)
    except ERRORS as error:
        parser.exit(1, f"group operation stopped ({type(error).__name__}): "
                    + (str(error) if isinstance(error, RuntimeError) else "check profile and journal") + "\n")


if __name__ == "__main__":
    main()
