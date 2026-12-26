import hashlib
import io
import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch


class CheckChainTest(unittest.TestCase):
    def check_project(self, worker, *options):
        script = str(Path(__file__).with_name("check-chain.py"))
        base, tip = "a" * 40, "b" * 40
        argv = [script, "work.git", base, "task", "--project", "receipts", *options]
        data = b"fixture patch"
        digest = hashlib.sha256(data).hexdigest()
        replies = [
            {"items": [{"projectId": "receipts", "deliveryBranch": "work", "commit": base,
                        "paths": ["receipts.py"]}]},
            {"status": "done", "fields": {"dependsOn": []}},
            {"items": [{"projectId": "receipts", "taskId": "task", "status": "completed",
                        "attemptId": "attempt", "reportId": "report", "workerId": worker}]},
            {"attemptId": "attempt", "verification": "passed", "summary": base, "packageId": digest,
             "receipts": [{"kind": "merge", "status": "confirmed", "evidence": tip}],
             "artifacts": [{"artifactId": "patch", "sha256": digest}]},
        ]
        payloads = [json.dumps(item).encode() for item in replies] + [data]
        self.paths = []
        git = [tip.encode(), tip.encode(), base.encode(), b"receipts.py\0", tip.encode()]
        with patch("sys.argv", argv), patch("sys.stdout", io.StringIO()), patch("sys.stderr", io.StringIO()), \
                patch("subprocess.check_output", side_effect=git), \
                patch("http.client.HTTPConnection.request", side_effect=self.request), \
                patch("http.client.HTTPConnection.getresponse") as response:
            response.return_value.status = 200
            response.return_value.read.side_effect = payloads
            runpy.run_path(script, run_name="__main__")

    def request(self, method, path):
        self.assertEqual(method, "GET")
        self.paths.append(path)

    def test_worker_scopes_report_and_artifact(self):
        for worker, options in (("home", ()), ("build", ("--worker", "build"))):
            with self.subTest(worker=worker):
                with self.assertRaises(SystemExit) as result:
                    self.check_project(worker, *options)
                self.assertEqual(result.exception.code, 0)
                self.assertEqual(self.paths[-2:], [f"/api/v1/workers/{worker}/reports/report",
                                                   f"/api/v1/workers/{worker}/artifacts/patch/content"])

    def test_port_matches_the_panel_origin(self):
        for port, options in ((19090, ()), (29660, ("--panel-port", "29660"))):
            with patch("http.client.HTTPConnection.__init__", return_value=None) as init, patch("http.client.HTTPConnection.close"):
                with self.assertRaises(SystemExit) as result:
                    self.check_project("home", *options)
                self.assertEqual(result.exception.code, 0)
                self.assertEqual(init.call_count, 5)
                for call in init.call_args_list:
                    self.assertEqual(call.args, ("127.0.0.1", port))

    def test_invalid_port_stops_before_traffic(self):
        for value in ("0", "65536", "127.0.0.1"):
            with self.assertRaises(SystemExit) as result:
                self.check_project("home", "--panel-port", value)
            self.assertEqual(result.exception.code, 2)
            self.assertEqual(self.paths, [])

    def test_wrong_worker_stops_before_report(self):
        for worker, options in (("build", ()), ("home", ("--worker", "build")), (None, ())):
            with self.subTest(worker=worker):
                with self.assertRaisesRegex(SystemExit, "workerId mismatch"):
                    self.check_project(worker, *options)
                self.assertEqual(self.paths[-1], "/api/v1/projects/receipts/tasks/task/attempts")

    def test_invalid_expected_worker_rejected_before_panel(self):
        with self.assertRaises(SystemExit) as result:
            self.check_project("build", "--worker", "../build")
        self.assertEqual(result.exception.code, 2)
        self.assertEqual(self.paths, [])
