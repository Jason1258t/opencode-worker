"""Offline advisory gate tests. No npm, Go toolchain or DB connections."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess as sp
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("check-advisories.py").resolve()
PROGRAMS = runpy.run_path(str(SCRIPT))["PROGRAMS"]
SOURCE = "1" * 40
TREE = "2" * 40

# This PATH has no other executables. All tools verify the private environment.
TOOL = '''
from pathlib import Path
import json, os, sys
tool = Path(sys.argv[0])
args = sys.argv[1:]
here = tool.parent
case = (here / "case").read_text()
assert Path.home() == Path.cwd() and os.environ["GOMAXPROCS"] == "2"
assert not any(k in os.environ for k in ("NPM_TOKEN", "NODE_OPTIONS", "HTTP_PROXY", "GITHUB_TOKEN"))
with (here / "calls").open("a") as log:
    print(tool.name, *args, file=log)
if tool.name == "git":
    assert os.environ["GIT_NO_LAZY_FETCH"] == "1" and os.environ["GIT_ALLOW_PROTOCOL"] == ""
    if args[2] == "rev-parse":
        assert args[-1] == "1" * 40 + "^{tree}"
        print("3" * 40 if case == "tree" else "2" * 40)
    else:
        assert args[2:4] == ["cat-file", "blob"] and args[-1].startswith("1" * 40 + ":frontend/")
        print((here / Path(args[-1]).name).read_text())
elif tool.name == "go":
    assert args[:3] == ["version", "-m", "-json"]
    print(json.dumps({"Path":"golang.org/x/vuln/cmd/govulncheck",
                      "Main":{"Version":"v1.10.0" if case == "version" else "v1.11.0"}}))
elif tool.name == "npm":
    if args == ["--version"]:
        print("11.19.1")
        sys.exit()
    assert args[0] == "audit"
    assert {"--json", "--ignore-scripts", "--include=optional", "--include=peer", "--include=dev",
            "--package-lock-only", "--registry=https://registry.npmjs.org/"} <= set(args)
    assert not Path(".npmrc").exists() and not Path("node_modules").exists()
    assert json.loads(Path("package-lock.json").read_text()) == json.loads((here / "package-lock.json").read_text())
    bad = case == "npm"
    vuln = {"dep0":{"severity":"low"}} if bad else {}
    print(json.dumps({"auditReportVersion":2, "vulnerabilities":vuln, "metadata":{
        "dependencies":{"total":117 if case == "partial" else 118},
        "vulnerabilities":{"info":0, "low":int(bad), "moderate":0, "high":0, "critical":0, "total":int(bad)}}}))
    sys.exit(int(bad or case == "error"))
else:
    assert tool.name == "govulncheck"
    assert set(args[:-1]) == {"-mode=binary","-scan=symbol","-format=json","-db=https://vuln.go.dev"}
    program = Path(args[-1])
    assert program.parent == Path.cwd() / "bin"
    if case == "broken" and program.name == "forge-spirits":
        print("private-marker", file=sys.stderr)
        sys.exit(1)
    def send(k,v):
        print(json.dumps({k:v},indent=2))
    send("config", dict(protocol_version="v1.0.0", scanner_name="govulncheck", scanner_version="v1.11.0",
                        db="https://vuln.go.dev", db_last_modified="2026-12-01T10:00:00Z",
                        scan_level="symbol", scan_mode="binary"))
    send("SBOM", dict(go_version="go1.26.1",roots=[program.read_text().split("/cmd/")[0]],
                      modules=[dict(path="stdlib",version="go1.26.1")]))
    send("osv", {"id":"GO-2026-0000"})
    if case == "truncated" and program.name == "forge-spirits":
        sys.exit()
    send("progress", {"message":"Checking the binary against the vulnerabilities..."})
    if case == "go" and program.name == "forge-spirits":
        for fields in ({}, {"package":"net/http"}, {"package":"net/http","function":"Do"}):
            send("finding", {"osv":"GO-2026-0000","trace":[dict(module="stdlib", **fields)]})
        send("finding", {"osv":"GO-2026-0001","trace":[dict(module="stdlib")]})
'''


class AdvisoryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        for name in ("npm", "go", "git", "govulncheck"):
            shim = self.root / name
            shim.write_text(f"#!{sys.executable} -I\n" + TOOL)
            shim.chmod(0o700)
        self.bundle = self.root / "slot"
        (self.bundle / "bin").mkdir(parents=True)
        for path, pkg in PROGRAMS.items():
            (self.bundle / path).write_text(pkg)
        (self.bundle / "BUILD").write_text(f"source={SOURCE}\ntree={TREE}\ntarget=darwin-arm64\ngo=go1.26.1\n")
        manifest = "".join(f"{hashlib.sha256((self.bundle / p).read_bytes()).hexdigest()}  ./{p}\n"
                           for p in ["BUILD", *PROGRAMS])
        (self.bundle / "SHA256SUMS").write_text(manifest)
        self.pin = hashlib.sha256(manifest.encode()).hexdigest()
        package = {"name":"fixture", "version":"1.0.0", "dependencies":{}, "devDependencies":{}}
        (self.root / "package.json").write_text(json.dumps(package))
        entries = {"":package}
        for i in range(118):
            url = f"https://registry.npmjs.org/dep{i}/-/dep{i}-1.0.0.tgz"
            entries[f"node_modules/dep{i}"] = dict(resolved=url, version="1.0.0", integrity="sha512-AAAA")
        self.lock = self.root / "package-lock.json"
        self.lock.write_text(json.dumps(dict(lockfileVersion=3, packages=entries)))

    def invoke(self, case, code):
        (self.root / "case").write_text(case)
        (self.root / "calls").write_text("")
        result = sp.run([sys.executable, "-IB", SCRIPT, "--bundle", self.bundle,
                         "--manifest-sha256", self.pin, "--govulncheck", self.root / "govulncheck"],
                        env=dict(PATH=str(self.root), HOME=str(self.root), NPM_TOKEN="private-marker",
                                 GITHUB_TOKEN="private-marker", HTTP_PROXY="private-marker",
                                 NODE_OPTIONS="private-marker"), text=True, capture_output=True, timeout=60)
        self.assertEqual(result.returncode, code, result.stdout[:200] + result.stderr[:200])
        self.assertNotIn("private-marker", result.stdout + result.stderr)
        self.assertNotIn(str(self.root), result.stdout)
        self.calls = (self.root / "calls").read_text()
        return json.loads(result.stdout)

    def test_exact_programs_and_full_lock(self):
        report = self.invoke("clean", 0)
        self.assertEqual(report["status"], "clean")
        self.assertEqual(len(report["programs"]), 18)
        self.assertEqual(report["programs"].keys(), PROGRAMS.keys())
        self.assertEqual(report["npm"]["dependencies"], 118)

    def test_findings_even_with_exit_zero(self):
        report = self.invoke("go", 1)
        self.assertEqual(report["programs"]["bin/forge-spirits"]["findings"],
                         {"GO-2026-0000":"symbol", "GO-2026-0001":"module"})
        self.assertIn("npm audit", self.calls)
        self.assertEqual(self.invoke("npm", 1)["npm"]["findings"], {"dep0":"low"})

    def test_incomplete_is_never_clean(self):
        for case in ("truncated", "broken", "partial", "error"):
            with self.subTest(case=case):
                report = self.invoke(case, 2)
                self.assertEqual(report["status"], "incomplete")
                self.assertEqual(self.calls.count("govulncheck -mode=binary"), 18)
                self.assertIn("npm audit", self.calls)

    def test_refuse_before_audit(self):
        for case in ("tree", "version"):
            self.invoke(case, 2)
            self.assertNotIn("npm audit", self.calls)
            self.assertNotIn("govulncheck -mode", self.calls)
        self.lock.write_text(self.lock.read_text().replace("registry.npmjs.org", "private.invalid"))
        self.invoke("private", 2)
        self.assertNotIn("npm audit", self.calls)

    def test_wrong_manifest_pin(self):
        self.pin = "0" * 64
        self.invoke("pin", 2)
        self.assertFalse(self.calls)

    def test_reject_modified_missing_extra_and_linked_binaries(self):
        cli = self.bundle / "bin/forge-spirits"
        extra = self.bundle / "bin/extra"
        extra.write_text("extra")
        self.invoke("extra", 2)
        self.assertFalse(self.calls)
        extra.unlink()
        cli.write_text("tampered")
        self.invoke("tamper", 2)
        cli.unlink()
        self.invoke("missing", 2)
        cli.symlink_to(self.root / "npm")
        self.invoke("link", 2)
        self.assertFalse(self.calls)


if __name__ == "__main__":
    unittest.main()
