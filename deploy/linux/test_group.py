import os
from pathlib import Path
import runpy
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
