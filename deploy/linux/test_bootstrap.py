import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest

setup = runpy.run_path(str(Path(__file__).with_name("bootstrap.py")))


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.key = self.root / "provider"
        self.key.write_text("test-only-value")
        self.key.chmod(0o400)
        self.tool = self.root / "tool"
        self.tool.touch(mode=0o700)

    def inputs(self, *extra):
        args = setup["parser"]().parse_args([str(self.root), "--nats", str(self.tool), "--opencode", str(self.tool),
            "--worker", "build", "--source", "1"*40, "--manifest-sha256", "2"*64, "--route", "coding", *extra])
        return setup["parameters"](args)

    def test_project_profile(self):
        cfg = self.inputs("--paused", "--provider", "FS_WRITER", "https://example.org/v1", str(self.key))
        self.assertNotIn("test-only-value", repr(cfg))
        self.assertEqual(cfg["worker.yaml"]["modules"], [])
        self.assertTrue(cfg["worker.yaml"]["worker"]["initiallyPaused"])
        self.assertEqual(cfg["providers.json"]["FS_WRITER_FILE"], str(self.key))
        self.assertEqual(cfg["repositories.json"]["environments"][0]["envAllow"],
                         ["FS_WRITER_BASE_URL", "FS_WRITER_FILE"])
        self.assertEqual(self.inputs()["providers.json"], {})

    def test_independent_suites(self):
        opts = ["--suite", "schedule", "tests/test_slots.py"]
        repos = self.inputs(*opts, "--suite", "schedule", "test_clock.py")["repositories.json"]
        env = repos["environments"][0]
        self.assertEqual(env["suites"], {"schedule": ["tests/test_slots.py", "test_clock.py"]})
        self.assertEqual(env["checks"].count("schedule"), 1)
        for extra in (opts, ["--suite", "python-unittest", "test_first.py"],
                      ["--suite", "ok", "../test_escape.py"], ["--suite", "ok", "impl.py"],
                      ["--suite", "ok", ".git/test_bad.py"], ["--suite", "ok", "/test_root.py"]):
            with self.assertRaises(ValueError):
                self.inputs(*opts, *extra)

    def test_reject_ambiguous_endpoint_or_secret(self):
        for args in (["--events", "19101"], ["--route", "coding"], ["--slots", "0"],
                     ["--provider", "FS_KEY", "https://user@example.com", str(self.key)],
                     ["--provider", "FS_KEY", "http://example.org", str(self.key)]):
            with self.assertRaises(ValueError):
                self.inputs(*args)
        os.link(self.key, self.root / "another")
        with self.assertRaises(ValueError):
            self.inputs("--provider", "FS_KEY", "https://example.org", str(self.key))

    def test_distinct_loopback_certificates(self):
        setup["certificates"](self.root)
        self.assertFalse((self.root / "ca.key").exists())
        self.assertNotEqual((self.root / "server.key").read_bytes(), (self.root / "worker.key").read_bytes())
        for role, expected in (("server", 0), ("worker", 1)):
            self.assertEqual((self.root / (role + ".key")).stat().st_mode & 0o777, 0o600)
            result = subprocess.run(["openssl", "verify", "-purpose", "sslserver", "-CAfile", "ca.pem",
                                     role + ".pem"], cwd=self.root, capture_output=True)
            self.assertEqual(result.returncode == 0, expected == 0)
