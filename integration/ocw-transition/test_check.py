"""Synthetic OCW snapshot. No dependency on an installed OCW or Forge Spirits."""
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

CHECK = Path(__file__).resolve().with_name("check.py")
FIRST = "00000000-0000-4000-8000-000000000001"
SECOND = "00000000-0000-4000-8000-000000000002"
SECRET = "private-fixture"
INTENT = '{"commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Comparison(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root / "isolated"
        self.folder.mkdir(mode=0o700)
        self.snapshot = self.folder / "queue.snapshot"
        self.mapping = self.folder / "mapping.json"
        db = self.db = sqlite3.connect(self.root / "fixture.db")
        self.addCleanup(db.close)
        db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE tasks(id TEXT PRIMARY KEY, project TEXT, dev_id INTEGER, status TEXT, data TEXT);
            CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE attempt_results(task_id TEXT, number INTEGER, outcome TEXT, result TEXT);
            CREATE TABLE attempt_release_intent(task_id TEXT, number INTEGER, intent TEXT);
            CREATE TABLE attempt_release(task_id TEXT, number INTEGER, receipt TEXT);
            CREATE TABLE outbox(status TEXT);
            INSERT INTO settings VALUES ('paused','true'), ('executor-paused:a','false');
            INSERT INTO outbox VALUES ('pending'), ('sent'), ('dead_letter');
        """)
        db.execute("INSERT INTO attempt_results VALUES (?,1,'completed',?)",
                   (FIRST, json.dumps(dict(sessionId=SECRET))))
        db.execute("INSERT INTO attempt_release_intent VALUES (?,1,?)", (FIRST, INTENT))
        self.plan = dict(version=1, authorityId="authority", pauses={"paused": True, "executor-paused:a": False},
                         queues={})
        for q, status, gen in [(FIRST, "completed", 2), (SECOND, "running", 3)]:
            data = dict(id=q, project="demo", devId=1, queueGeneration=gen, text=SECRET,
                        status=status, attempts=[dict(number=1, worktree=SECRET)])
            db.execute("INSERT INTO tasks VALUES (?, 'demo', 1, ?, ?)", (q, status, json.dumps(data)))
            attempt = dict(number=1, worktree=SECRET, outcome=None, sessionId=None, intent=None, receipt=None)
            if q == FIRST:
                attempt.update(outcome="completed", sessionId=SECRET, intent=sha(INTENT.encode()))
            source = dict(project="demo", devId=1, queueGeneration=gen, status=status, attempts=[attempt])
            self.plan["queues"][q] = dict(source=source, projectId="p", taskId="t")
        self.copy()

    def copy(self):
        self.db.commit()
        self.snapshot.unlink(missing_ok=True)
        self.db.execute("VACUUM INTO ?", (str(self.snapshot),))
        self.snapshot.chmod(0o400)
        self.plan["snapshotSha256"] = sha(self.snapshot.read_bytes())
        self.pin()

    def pin(self):
        self.mapping.unlink(missing_ok=True)
        self.mapping.write_text(json.dumps(self.plan), encoding="utf-8")
        self.mapping.chmod(0o400)
        self.digest = sha(self.mapping.read_bytes())

    def check(self, stage=None):
        run = subprocess.run([sys.executable, "-IB", CHECK, self.digest], cwd=self.folder,
                             capture_output=True, text=True, timeout=10)
        self.assertEqual(run.stderr, "")
        self.assertNotIn(SECRET, run.stdout)
        self.assertEqual(run.returncode, 2 if stage else 0, run.stdout)
        result = json.loads(run.stdout)
        for key in ["startAllowed", "claimAllowed", "cutoverAllowed"]:
            self.assertIs(result[key], False)
        if stage:
            self.assertEqual(result["stage"], stage)
        else:
            self.assertEqual(result["comparison"], "matched")
        return result

    def test_matched_copy_remains_inert(self):
        before = {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.folder.iterdir()}
        report = self.check()
        self.assertEqual(report, self.check())
        self.assertEqual(before, {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.folder.iterdir()})
        self.assertTrue(report["paused"])
        for name, count in dict(cards=1, queues=2, attempts=2, active=1, withoutResult=1,
                                releaseIntentsWithoutReceipt=1, releaseReceipts=0, unsentEvents=2).items():
            self.assertEqual(report[name], count)

    def test_default_pause_and_uncertain_receipt(self):
        self.db.execute("DELETE FROM settings WHERE key='paused'")
        del self.plan["pauses"]["paused"]
        receipt = '{"ready":false,"delivery":"unknown"}'
        self.db.execute("INSERT INTO attempt_release VALUES (?,1,?)", (FIRST, receipt))
        self.plan["queues"][FIRST]["source"]["attempts"][0]["receipt"] = sha(receipt.encode())
        self.copy()
        result = self.check()
        self.assertFalse(result["paused"])
        self.assertEqual(result["releaseReceipts"], 1)

    def test_legacy_zero_is_unknown_and_distinct_from_null(self):
        self.db.execute("UPDATE tasks SET data=json_set(data,'$.queueGeneration',0) WHERE id=?", (SECOND,))
        source = self.plan["queues"][SECOND]["source"]
        source["queueGeneration"] = 0
        self.copy()
        self.assertEqual(self.check()["unknownGeneration"], 1)
        source["queueGeneration"] = None
        self.pin()
        self.check("identity")
        for invalid in ("false", "-1", "0.0"):
            self.db.execute("UPDATE tasks SET data=json_set(data,'$.queueGeneration',json(?)) WHERE id=?",
                            (invalid, SECOND))
            self.copy()
            self.check("inventory")

    def test_unknown_generation_preserved_without_start_or_io(self):
        self.db.execute("UPDATE tasks SET data=json_remove(data,'$.queueGeneration') WHERE id=?", (SECOND,))
        self.plan["queues"][SECOND]["source"]["queueGeneration"] = None
        self.copy()
        # Guard the real CLI entrypoint against unintended startup, writes or networking.
        guard = """
import os, runpy, sys
def audit(event, args):
    if event.startswith(("socket.", "subprocess.", "os.exec", "os.spawn", "os.posix_spawn", "os.system")):
        raise AssertionError(event)
    if event == "sqlite3.connect" and args != (":memory:",):
        raise AssertionError(event)
    if event == "open" and args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC):
        raise AssertionError(event)
sys.addaudithook(audit)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""
        run = subprocess.run([sys.executable, "-ISB", "-c", guard, CHECK, self.digest], cwd=self.folder,
                             capture_output=True, text=True, timeout=10, check=True)
        self.assertEqual(json.loads(run.stdout)["unknownGeneration"], 1)

    def test_wal_header_with_matching_digest(self):
        data = bytearray(self.snapshot.read_bytes())
        data[18:20] = bytes([2, 2])
        self.snapshot.unlink()
        self.snapshot.write_bytes(data)
        self.snapshot.chmod(0o400)
        self.plan["snapshotSha256"] = sha(data)
        self.pin()
        self.check("inventory")

    def test_wrong_pins_and_substitution(self):
        self.digest = "0" * 64
        self.check("mapping")
        self.pin()
        self.snapshot.chmod(0o600)
        self.snapshot.write_bytes(self.snapshot.read_bytes() + b"x")
        self.snapshot.chmod(0o400)
        self.check("snapshot")

    def test_sidecar_and_links(self):
        sidecar = self.folder / "queue.snapshot-wal"
        sidecar.touch()
        self.check("inputs")
        sidecar.unlink()
        moved = self.snapshot.rename(self.root / "other")
        self.snapshot.symlink_to(moved)
        self.check("snapshot")
        self.snapshot.unlink()
        self.snapshot.hardlink_to(moved)
        self.check("snapshot")

    def test_duplicate_keys(self):
        self.mapping.unlink()
        self.mapping.write_text('{"version":1,' + json.dumps(self.plan)[1:], encoding="utf-8")
        self.mapping.chmod(0o400)
        self.digest = sha(self.mapping.read_bytes())
        self.check("mapping")

    def test_wrong_or_incomplete_inventory(self):
        original = json.dumps(self.plan)
        for key, value in (("devId", True), ("queueGeneration", 9), ("attempts", []), ("status", "pending")):
            self.plan = json.loads(original)
            self.plan["queues"][FIRST]["source"][key] = value
            self.pin()
            self.check("identity")
        self.plan = json.loads(original)
        self.plan["pauses"]["paused"] = False
        self.pin()
        self.check("identity")
        self.plan = json.loads(original)
        del self.plan["queues"][FIRST]
        self.pin()
        self.check("identity")

    def test_split_card_and_claim_injection(self):
        self.plan["queues"][FIRST]["taskId"] = "other"
        self.pin()
        self.check("identity")
        self.plan["queues"][FIRST].update(taskId="t", claimAllowed=True)
        self.pin()
        self.check("identity")

    def test_target_collision(self):
        self.db.execute("UPDATE tasks SET dev_id=2, data=json_set(data,'$.devId',2) WHERE id=?", (SECOND,))
        self.plan["queues"][SECOND]["source"]["devId"] = 2
        self.copy()
        self.check("identity")
        self.plan["queues"][SECOND]["taskId"] = "other"
        self.pin()
        self.assertEqual(self.check()["cards"], 2)

    def test_read_only_inventory_keeps_unmapped_results_visible(self):
        self.db.execute("INSERT INTO attempt_results VALUES (?,2,'failed','{}')", (FIRST,))
        self.copy()
        self.assertEqual(self.check("inventory")["unmappedResults"], 1)
        self.mapping.unlink()
        for pin, code in ((self.plan["snapshotSha256"], 0), ("0"*64, 2)):
            run = subprocess.run([sys.executable, "-ISB", CHECK, "--inventory", pin], cwd=self.folder,
                                 capture_output=True, text=True, timeout=10)
            self.assertEqual(run.returncode, code)
            self.assertNotIn(SECRET, run.stdout + run.stderr)
            report = json.loads(run.stdout)
            self.assertFalse(any(report[key] for key in ("startAllowed", "claimAllowed", "cutoverAllowed")))
            if not code:
                self.assertEqual(report["comparison"], "not_performed")
                self.assertEqual(report["unmappedResults"], 1)
                self.assertEqual(report["unmappedReleaseEvidence"], 0)
                self.assertEqual(report["unsentEvents"], 2)

    def test_mismatched_row_or_orphan_result(self):
        self.db.execute("UPDATE tasks SET dev_id=9")
        self.copy()
        self.check("inventory")
        self.db.execute("UPDATE tasks SET dev_id=1")
        self.db.execute("INSERT INTO attempt_results VALUES (?,2,'failed','{}')", (FIRST,))
        self.copy()
        self.check("inventory")


if __name__ == "__main__":
    unittest.main()
