import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("check_remote", Path(__file__).with_name("check-remote.py"))
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


class DestinationTest(unittest.TestCase):
    def setUp(self):
        self.repo = "demo/fixture"
        self.initial, self.parent = "a" * 40, "b" * 40
        self.github = {
            "pulls/12": {
                "state": "open",
                "head": {"ref": "forge/test", "repo": {"full_name": self.repo}, "sha": self.parent},
                "base": {"ref": "main", "repo": {"full_name": self.repo}, "sha": self.initial},
            },
            "git/ref/heads/forge/test": {"object": {"sha": self.parent}},
            "git/ref/heads/main": {"object": {"sha": self.initial}},
        }

    def check(self):
        with patch.object(remote, "github", side_effect=self.github.__getitem__):
            remote.check_destination(self.repo, "main", self.initial, "forge/test", self.parent, "12")

    def test_base_matches_pr_and_live_ref(self):
        self.check()
        self.github["git/ref/heads/main"]["object"]["sha"] = "c" * 40
        with self.assertRaisesRegex(SystemExit, "base changed"):
            self.check()

    def test_pr_base_must_match_pinned_commit(self):
        base = self.github["pulls/12"]["base"]
        base["sha"] = "c" * 40
        with self.assertRaisesRegex(SystemExit, "PR changed"):
            self.check()
        del base["sha"]
        with self.assertRaisesRegex(SystemExit, "PR changed"):
            self.check()
