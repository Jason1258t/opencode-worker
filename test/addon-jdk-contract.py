import copy
import importlib.util
import pathlib
import tempfile
import unittest
import os
import hashlib

P = pathlib.Path
spec = importlib.util.spec_from_file_location("addon", P(__file__).parents[1] / "tools/addon-jdk-check.py")
a = importlib.util.module_from_spec(spec)
spec.loader.exec_module(a)


class Contract(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = P(self.tmp.name).resolve()
        self.file = "fixture-mod/src/main/java/pkg/Main.java"
        self.fixture = "fixture-mod/test/fixtures/acceptance/Check.java"
        files = {"jdk/bin/java": b"test-only", "jdk/bin/javac": b"test-only", "jdk/release": b'JAVA_VERSION="21.0.1"\n',
                 "source/"+self.file: b"class Main {}", "source/"+self.fixture: b"class Check {}"}
        entries = []
        for f, data in sorted(files.items()):
            p = self.root / f
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
            p.chmod(0o555 if f.startswith("jdk/bin/") else 0o444)
            entries.append({"path": f, "bytes": len(data), "sha256": a.sha(data)})
        self.manifest = {"schema": 1, "repository": "Jason1258t/tfc-addons", "sourceCommit": "a"*40, "jdkVersion": "21.0.1",
                         "entries": entries, "recipes": [{"id":"java-fixture", "addon":"fixture-mod", "files":[self.file], "editable":[self.file],
                         "fixture":self.fixture,"fixtureClass":"Check","expectedStdout":"pass\n"}]}
        self.request = {"schema":1,"profile":"bounded-addon-java-v1","repository":"Jason1258t/tfc-addons","sourceCommit":"a"*40,
                        "recipeId":"java-fixture","runnerUid":500,"runnerGid":500,
                        "artifact":{"sourceCommit":"a"*40,"changes":[{"file":self.file,"before":a.sha(files["source/"+self.file]),"after":a.sha(b"class Main { int x; }"),"content":"class Main { int x; }"}]}}
    def validate(self, manifest=None, request=None):
        return a.validate_contract(self.root, self.manifest if manifest is None else manifest,
                                   self.request if request is None else request, os.getuid())
    def test_exact_recipe(self):
        self.assertEqual(self.validate()["id"], "java-fixture")
    def test_fail_closed_request(self):
        for mutate in [lambda r:r.update(command="sh"), lambda r:r.update(recipeId="other"),
                       lambda r:r.update(sourceCommit="b"*40), lambda r:r["artifact"]["changes"][0].update(file=self.fixture),
                       lambda r:r["artifact"]["changes"][0].update(file="fixture-mod/build.gradle"),
                       lambda r:r["artifact"]["changes"][0].update(before="f"*64),
                       lambda r:r["artifact"]["changes"][0].update(content="x"*65537,after=a.sha(b"x"*65537))]:
            r=copy.deepcopy(self.request);mutate(r)
            with self.assertRaises((ValueError,TypeError)): self.validate(request=r)
    def test_manifest_digest_and_symlink(self):
        p=self.root/"source"/self.fixture;p.chmod(0o644);p.write_text("tampered");p.chmod(0o444)
        with self.assertRaises(ValueError): self.validate()
        p.unlink();p.symlink_to(self.root/"source"/self.file)
        with self.assertRaises(ValueError): self.validate()

if __name__ == "__main__": unittest.main()
