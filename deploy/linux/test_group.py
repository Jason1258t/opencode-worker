from contextlib import contextmanager, redirect_stdout, redirect_stderr
import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
import runpy
import shutil
import sqlite3
import tempfile
import unittest
from unittest.mock import patch


g = runpy.run_path(str(Path(__file__).with_name("group.py")))
Group, write = g["Group"], g["write"]


class GroupTests(unittest.TestCase):
    def setUp(self):
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = self.root = Path(temp.name).resolve()
        root.chmod(0o700)
        self.before = dict(source="1" * 40, manifest="2" * 64)
        self.after = dict(source="3" * 40, manifest="4" * 64)
        for receipt in (self.before, self.after):
            g["release"](root, receipt).mkdir(parents=True)
        self.tool = root / "tool"
        self.tool.touch(mode=0o700)
        (root / "config").mkdir()
        write(root / "config/group.json", dict(projects=True, panelPort=19090))
        self.config = dict(worker=dict(id="local", dataDir="../state/data"),
                           tasks=dict(driver="sqlite", path="tasks.db"),
                           history=dict(driver="sqlite", path="history.db"),
                           artifacts=dict(driver="local", directory="artifacts"), modules=[],
                           backend=dict(caFile="ca.pem", certFile="worker.pem",
                                        keyRef="file:" + str(root / "config/worker.key"),
                                        grpc="127.0.0.1:8133", events="wss://127.0.0.1:8134/internal/worker/v1/events"))
        write(root / "config/worker.yaml", self.config)
        self.verify = lambda path, pin: None
        g["initialize"](root, self.before, self.tool, self.tool, self.verify)
        self.group = Group(root, 10, self.verify)

    def test_external_service_and_incomplete_initialization(self):
        self.assertTrue((self.root / "state/data").is_dir())
        for field in ("tasks", "history", "artifacts"):
            write(self.root / "config/worker.yaml", {**self.config, field: dict(driver="postgres")})
            with self.assertRaises(RuntimeError):
                g["validate"](self.root)
        write(self.root / "config/worker.yaml", self.config)
        self.group.save("ready", initialized=True)
        with self.assertRaises(FileNotFoundError):
            self.group.recover()
        self.assertIsNone(self.group.runtime)

    def test_concurrent_manager_changed_pin_and_maintenance_guard(self):
        with g["lock"](self.root / "group.lock"):
            with self.assertRaises(BlockingIOError):
                with g["lock"](self.root / "group.lock"):
                    self.fail("overlapping ownership")
        with self.assertRaisesRegex(RuntimeError, "not running"):
            g["submit"](self.root, self.after, self.before["source"])
        self.tool.write_text("changed")
        with self.assertRaisesRegex(RuntimeError, "changed maintenance tool"):
            Group(self.root, 10, self.verify)

    def test_issuance_barrier(self):
        folder = self.root / "github-issuance"
        entry = folder / "issuance-1-2.pending"
        with patch.dict(Group.inspect.__globals__, command=lambda *a: dict(stopped=True, workerId="local")):
            entry.write_text("unknown")
            with self.assertRaisesRegex(RuntimeError, "issuance"):
                self.group.inspect()
            self.assertEqual(entry.read_text(), "unknown")
            archive = entry.rename(folder / (entry.name + ".revoked-123"))
            self.group.inspect()
            archive.chmod(0o644)
            with self.assertRaisesRegex(RuntimeError, "issuance"):
                self.group.inspect()
            archive.unlink()
            entry.symlink_to(self.tool)
            with self.assertRaisesRegex(RuntimeError, "issuance"):
                self.group.inspect()

    def test_cold_invariants(self):
        root = self.root / "state"
        db = root / "profiles.db"
        con = sqlite3.connect(db)
        con.execute("create table fixture(id integer)")
        con.close()
        expected = g["inventory"](root)
        for suffix in ("-wal", "-journal", "-shm"):
            path = root / ("profiles.db" + suffix)
            path.touch()
            with self.assertRaises(RuntimeError):
                g["inventory"](root)
            path.unlink()
        (root / "foreign").symlink_to(db)
        with self.assertRaises(RuntimeError):
            g["inventory"](root)
        (root / "foreign").unlink()
        con = sqlite3.connect(db)
        con.execute("pragma user_version=9")
        con.close()
        self.assertNotEqual(g["inventory"](root)["schemas"], expected["schemas"])
        db.write_bytes(b"corrupt")
        with self.assertRaises(sqlite3.DatabaseError):
            g["inventory"](root)

    def test_do_not_rewind_after_decision(self):
        group = self.group
        group.save("committing", before=self.before, after=self.after, current=self.after)
        with patch.object(group, "finish", side_effect=RuntimeError("readback")):
            with self.assertRaisesRegex(RuntimeError, "readback"):
                group.recover()
        self.assertEqual(g["read"](group.journal)["current"], self.after)

    def test_changed_evidence_prevents_revert(self):
        group = self.group
        group.save("testing", before=self.before, after=self.after, id="a"*24, proof="b"*64)
        group.point.mkdir()
        write(group.point / "proof.json", {})
        g["select"](self.root, self.after)
        with patch.object(group, "cold"):
            with self.assertRaisesRegex(RuntimeError, "changed snapshot evidence"):
                group.recover()
        self.assertEqual(g["selected"](self.root), g["release"](self.root, self.after))
        self.assertIsNone(group.runtime)

    def installed(self):
        for name in ("data/state.db", "data/tasks.db", "data/history.db", "data/backend.db", "profiles.db"):
            db = sqlite3.connect(self.root / "state" / name)
            db.execute("create table fixture(id integer)")
            db.close()
        for name in ("ca.pem", "worker.pem", "worker.key", "server.pem", "server.key", "repositories.json", "providers.json"):
            (self.root / "config" / name).write_text("{}")
        self.group.save("ready", initialized=True, knownProjects=[])

    def test_retirement_requires_private_idle_owner_and_disconnected_app(self):
        self.installed()
        group = self.group
        with patch.object(group, "inspect", return_value={"paused": False}):
            with self.assertRaisesRegex(RuntimeError, "pause"):
                group.retire()
        for name in ("config/github.json", "github-issuance/issuance-1-2.pending",
                     "github-issuance/issuance-1-2.pending.revoked-123",
                     "state/projects/site/.profile-local/github.json"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("test-only")
            with self.assertRaisesRegex(RuntimeError, "GitHub"):
                group.retire()
            self.assertEqual(path.read_text(), "test-only")
            path.unlink()
        self.assertEqual(group.j["phase"], "ready")
        key = self.root / "config/worker.key"
        key.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, "private"):
            group.retire()
        key.chmod(0o600)
        write(group.request, {})
        with self.assertRaisesRegex(RuntimeError, "pending"):
            group.retire()
        self.assertEqual(group.j["phase"], "ready")

    def test_incomplete_retired_copy_never_starts(self):
        self.installed()
        group = self.group
        work = self.root / "state/projects/example/repo/draft"
        work.parent.mkdir(parents=True)
        (work.parent.parent / "work.git").mkdir()
        group.save("ready", knownProjects=["example"])
        work.write_text("unique local data")
        with patch.object(Group, "inspect", return_value={"paused": True}), patch.object(Group, "offices"):
            proof = group.retire()
            group = Group(self.root, 10, self.verify)
            with self.assertRaisesRegex(RuntimeError, "retired"):
                group.recover()
            with self.assertRaisesRegex(RuntimeError, "proof"):
                group.restore("0"*64)
            for path in (work, self.root / "state/data/tasks.db", self.root / "config/server.key"):
                hold = path.rename(self.root / "missing")
                with self.assertRaises((FileNotFoundError, RuntimeError)):
                    group.restore(proof)
                hold.rename(path)
                self.assertEqual(g["read"](group.journal)["phase"], "retired")
                self.assertIsNone(group.runtime)
            group.restore(proof)
            group = Group(self.root, 10, self.verify)
            work.write_text("different")
            with self.assertRaisesRegex(RuntimeError, "proof"):
                group.recover()
            self.assertIsNone(group.runtime)
            work.write_text("unique local data")
            with patch.object(g["Runtime"], "start"), patch.object(g["Runtime"], "expose"):
                group.recover()
            self.assertEqual(group.j["phase"], "ready")
            self.assertEqual(group.j["lastRestore"], proof)

    def test_group_rejects_exposed_database(self):
        self.installed()
        (self.root / "state/data/tasks.db").chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, "private"):
            self.group.recover()
        self.assertIsNone(self.group.runtime)

    def test_missing_registered_project_rejected_before_start(self):
        self.installed()
        self.group.save("ready", knownProjects=["example"])
        with self.assertRaisesRegex(RuntimeError, "registered project files missing"):
            self.group.recover()
        self.assertIsNone(self.group.runtime)
        self.assertFalse((self.root / "state/projects/example").exists())

    def test_retire_requires_closed_catalog_evidence(self):
        self.installed()
        # A previous group.py did not persist its catalog on shutdown.
        del self.group.j["knownProjects"]
        write(self.group.journal, self.group.j)
        with self.assertRaisesRegex(RuntimeError, "clean registry stop"):
            self.group.retire()
        self.assertEqual(self.group.j["phase"], "ready")

    def test_retirement_rejects_another_uid_and_linked_data(self):
        self.installed()
        with patch.object(os, "geteuid", return_value=os.geteuid()+1):
            with self.assertRaisesRegex(RuntimeError, "private"):
                self.group.retire()
        os.link(self.root / "state/data/history.db", self.root / "alias")
        with self.assertRaisesRegex(RuntimeError, "private"):
            self.group.retire()
        self.assertEqual(self.group.j["phase"], "ready")

    @contextmanager
    def mounted_policy(self, path, *, readonly=True, uid=0):
        # No privileged operations. Model only Linux mount metadata. Real
        # fixture bytes are read through a descriptor with O_NOFOLLOW.
        lstat, fstat = Path.lstat, os.fstat
        identity = path.lstat()

        def info(st):
            if (st.st_dev, st.st_ino) != (identity.st_dev, identity.st_ino):
                return st
            return SimpleNamespace(**{key: uid if key == "st_uid" else getattr(st, key)
                                      for key in dir(st) if key.startswith("st_")})
        with patch.object(Path, "lstat", lambda p: info(lstat(p))), \
             patch.object(os, "fstat", lambda fd: info(fstat(fd))), \
             patch.object(os, "fstatvfs", return_value=SimpleNamespace(f_flag=os.ST_RDONLY if readonly else 0)):
            yield

    def test_external_policy_is_measured_but_not_copied(self):
        if not os.geteuid():
            self.skipTest("non-root operator required")
        self.installed()
        cfg = self.root / "config"
        policy = cfg / "github.json"
        policy.write_text("external-test-only-value")
        policy.chmod(0o640)
        self.group.save("stopping", id="a"*24)
        with self.mounted_policy(policy), patch.object(self.group, "cold"):
            with self.assertRaisesRegex(RuntimeError, "foreign"):
                g["inventory"](cfg)
            info = g["config_inventory"](cfg)["externalGithub"]
            self.group.save("stopping", externalGithub=info)
            self.group.snapshot()
            evidence = g["read"](self.group.point / "proof.json")
            self.assertNotIn("external-test-only-value", str(evidence))
            self.assertNotIn("github.json", evidence["config"]["files"])
            self.assertEqual(evidence["config"]["externalGithub"]["sha256"], g["digest"](policy))
            self.assertFalse(any(self.group.point.rglob("github.json")))
            self.group.check_point()
            policy.write_text("revoked")
            with self.assertRaisesRegex(RuntimeError, "reconciliation"):
                self.group.check_point()

    def test_external_policy_does_not_exempt_other_files_or_writable_mounts(self):
        if not os.geteuid():
            self.skipTest("non-root operator required")
        cfg = self.root / "config"
        policy = cfg / "github.json"
        policy.write_text("{}")
        for mode, uid, readonly in ((0o640, 0, False), (0o644, 0, True), (0o640, 42, True)):
            policy.chmod(mode)
            with self.mounted_policy(policy, uid=uid, readonly=readonly), self.assertRaises(RuntimeError):
                g["config_inventory"](cfg)
        other = cfg / "worker.yaml"
        with self.mounted_policy(other), self.assertRaisesRegex(RuntimeError, "foreign"):
            g["config_inventory"](cfg)
        os.link(policy, self.root / "second")
        with self.mounted_policy(policy), self.assertRaises(RuntimeError):
            g["config_inventory"](cfg)

    def test_lost_issuance_mount_blocks_restart_before_services(self):
        self.installed()
        write(self.root / "config/github.json", {})
        folder = self.root / "github-issuance"
        with patch.object(g["Runtime"], "start"), patch.object(g["Runtime"], "expose"):
            self.group.recover()
            folder.rename(self.root / "persistent")
            folder.mkdir()
            with self.assertRaisesRegex(RuntimeError, "issuance directory changed"):
                Group(self.root, 10, self.verify).recover()

    def test_two_project_update_keeps_limits_and_one_issuer(self):
        if not os.geteuid():
            self.skipTest("non-root operator required")
        self.installed()
        policy = self.root / "config/github.json"
        write(policy, {"accesses": []})
        policy.chmod(0o640)
        bindings = {"FS_EXAMPLE_FILE": "/private/model", "FS_EXAMPLE_BASE_URL": "https://example.invalid",
                    "FS_EGRESS_FILE": "/private/network"}
        write(self.root / "config/providers.json", bindings)
        limits = dict(cpuPercent=50, memoryMiB=512, tasks=64, fileMiB=16, workspaceMiB=256)
        self.config["worker"]["attemptLimits"] = limits
        write(self.root / "config/worker.yaml", self.config)
        projects = ["alpha", "beta"]
        for name in projects:
            folder = self.root / "state/projects" / name
            folder.mkdir()
            for item in ("repo", "work.git", "office"):
                (folder / item).mkdir()
            (folder / "READY").write_text("fixture")
            db = sqlite3.connect(folder / "office/office.db")
            db.execute("CREATE TABLE fixture(id INTEGER)")
            db.close()
        self.group.save("ready", knownProjects=projects)
        issuance = self.root / "github-issuance"
        marker = issuance / "issuance-1-2.pending.revoked-1"
        marker.write_text("test-only")
        starts = []

        def start(runtime, maintenance=False):
            self.assertEqual(g["read"](runtime.profile)["worker"]["attemptLimits"], limits)
            if runtime.root == runtime.work:
                self.assertEqual(runtime.access, dict(FS_GITHUB_POLICY=str(policy), FS_GITHUB_STATE=str(issuance)))
                self.assertEqual(sorted(p.name for p in (runtime.state / "projects").iterdir()), projects)
                starts.append("active")
            else:
                self.assertTrue(maintenance)
                self.assertEqual(runtime.access, {})
                self.assertEqual(runtime.providers, {})
                self.assertEqual(runtime.panel_providers, dict.fromkeys(bindings, "disabled"))
                self.assertTrue(set(bindings).isdisjoint(runtime.worker_env()))
                self.assertFalse(list((runtime.state / "projects").iterdir()))
                self.assertFalse((runtime.work / "github-issuance").exists())
                db = sqlite3.connect(runtime.state / "profiles.db")
                db.executescript(REASON)
                db.close()
                starts.append("trial")
            return status()

        def status():
            return dict(epoch=str(len(starts)), paused=True, reserved=0, active=0, queued=0)

        def inspect(argv, env):
            self.assertEqual(env["FS_PROJECTS_DIR"], str(self.root / "state/projects"))
            self.assertNotIn("FS_GITHUB_POLICY", env)
            self.assertNotIn("FS_GITHUB_STATE", env)
            if "--observe" not in argv:
                self.assertEqual({k: env.get(k) for k in bindings}, bindings)
            return dict(stopped="--observe" not in argv, paused=True, pauses=1, workerId="local")

        runtime = g["Runtime"]
        with self.mounted_policy(policy), patch.dict(Group.inspect.__globals__, command=inspect), \
             patch.object(runtime, "start", start), patch.object(runtime, "status", side_effect=status), \
             patch.object(runtime, "stop"), patch.object(runtime, "expose"), patch.object(runtime, "cli"), \
             patch.object(g["sp"], "run", return_value=SimpleNamespace(returncode=0, stdout=b'{"pending":[]}')) as office:
            self.group.recover()
            op = {"from": self.before["source"], "after": self.after, "id": "b" * 24}
            self.group.update(op)
            self.assertEqual(office.call_count, 4)
            self.assertEqual(self.group.j["phase"], "updated")
            self.assertEqual(self.group.j["finalEpoch"], "3")
            self.assertTrue(self.group.j["paused"])
            self.assertEqual(self.group.j["current"], self.after)
            self.assertEqual(marker.read_text(), "test-only")
            self.assertFalse(any(self.group.point.rglob(marker.name)))
            Group(self.root, 10, self.verify).recover()
            self.assertEqual(starts, ["active", "trial", "active", "active"])

    def test_submit_has_only_one_json_receipt(self):
        out, err = io.StringIO(), io.StringIO()
        with g["lock"](self.root / "group.lock"), redirect_stdout(out), redirect_stderr(err), \
             patch.dict(g["submit"].__globals__, verify_linux=lambda *a: print("checked package")):
            g["submit"](self.root, self.after, self.before["source"])
        self.assertEqual(json.loads(out.getvalue()), g["read"](self.group.request))
        self.assertIn("checked package", err.getvalue())

    def test_writable_external_policy_is_rejected_before_pause(self):
        if not os.geteuid():
            self.skipTest("non-root operator required")
        self.installed()
        policy = self.root / "config/github.json"
        write(policy, {"accesses": []})
        policy.chmod(0o640)
        op = {"from": self.before["source"], "after": self.after, "id": "c" * 24}
        with self.mounted_policy(policy, readonly=False):
            with self.assertRaisesRegex(RuntimeError, "read-only mount"):
                self.group.update(op)
            with self.assertRaisesRegex(RuntimeError, "read-only mount"):
                self.group.recover()
        self.assertEqual(g["read"](self.group.journal)["phase"], "ready")
        self.assertIsNone(self.group.runtime)


# This is the DDL issued by gateway.Open, before SQLite normalizes the prefix.
REASON = """create table if not exists fs_inference_reason (
   id text not null, harness text not null, observed integer not null, reason text not null, primary key(id,harness));"""


class TrialSchemaTests(unittest.TestCase):
    def setUp(self):
        old = os.umask(0o077)
        self.addCleanup(os.umask, old)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.before = self.root / "cold"
        self.before.mkdir()
        for name in ("profiles.db", "data/history.db"):
            path = self.before / name
            path.parent.mkdir(exist_ok=True)
            self.sql(path, "create table fs_inference(id text primary key); insert into fs_inference values ('saved');")
        self.proof = g["inventory"](self.before)

    def sql(self, path, text):
        db = sqlite3.connect(path)
        try:
            db.executescript(text)
        finally:
            db.close()

    def compare(self, name, change):
        target = self.root / "trial"
        shutil.copytree(self.before, target)
        self.sql(target / name, change)
        schemas = g["inventory"](target)["schemas"]
        result = g["trial_compatible"](self.before, target, self.proof["schemas"], schemas)
        self.assertEqual(self.proof, g["inventory"](self.before))
        return result

    def test_only_empty_reason_table_in_profiles(self):
        self.assertTrue(self.compare("profiles.db", REASON))

    def test_wrong_database(self):
        self.assertFalse(self.compare("data/history.db", REASON))

    def test_changed_version(self):
        self.assertFalse(self.compare("profiles.db", REASON + "pragma user_version=1;"))

    def test_changed_schema(self):
        self.assertFalse(self.compare("profiles.db", REASON.replace("reason text", "reason blob")))

    def test_changed_primary_key(self):
        self.assertFalse(self.compare("profiles.db", REASON.replace("id,harness", "harness,id")))

    def test_nonempty_table(self):
        self.assertFalse(self.compare("profiles.db", REASON + "insert into fs_inference_reason values ('id','cli',1,'x');"))

    def test_additional_index(self):
        self.assertFalse(self.compare("profiles.db", REASON + "create index extra on fs_inference_reason(reason);"))

    def test_modified_existing_layout(self):
        self.assertFalse(self.compare("profiles.db", REASON + "alter table fs_inference add column label text;"))

    def test_simultaneous_change_in_other_database(self):
        target = self.root / "trial"
        shutil.copytree(self.before, target)
        self.sql(target / "profiles.db", REASON)
        self.sql(target / "data/history.db", "pragma user_version=1;")
        self.assertFalse(g["trial_compatible"](self.before, target, self.proof["schemas"],
                                                g["inventory"](target)["schemas"]))

    def test_prior_reason_table_keeps_existing_records(self):
        self.sql(self.before / "profiles.db", REASON + "insert into fs_inference_reason values ('id','cli',1,'x');")
        self.proof = g["inventory"](self.before)
        self.assertTrue(self.compare("profiles.db", REASON))
