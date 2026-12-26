import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

inv = runpy.run_path(str(Path(__file__).with_name("inventory.py")))


class InventoryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.src, self.out = self.root / "source", self.root / "licenses"
        self.src.mkdir()
        self.out.mkdir()

    def test_notices_deduplicate_and_preserve_sources(self):
        (self.src / "NOTICE").write_text("extra")
        (self.src / "LICENSE").write_text("terms")
        (self.src / "other").mkdir()
        (self.src / "other/LICENSE").write_text("terms")
        (self.src / "notice_response.go").write_text("code")
        (self.src / ".env").write_text("private")
        items = inv["notices"](self.src, self.out)
        self.assertEqual(items, inv["notices"](self.src, self.out))
        self.assertEqual([x["source"] for x in items], ["LICENSE", "NOTICE", "other/LICENSE"])
        self.assertEqual(len(list(self.out.iterdir())), 2)
        for item in items:
            data = (self.root / item["file"]).read_bytes()
            self.assertEqual(item["sha256"], hashlib.sha256(data).hexdigest())
            self.assertEqual(data, (self.src / item["source"]).read_bytes())

    def test_reject_incomplete_or_linked_notices(self):
        (self.src / "NOTICE").write_text("notice")
        with self.assertRaisesRegex(ValueError, "missing"):
            inv["notices"](self.src, self.out)
        license_file = self.src / "LICENSE"
        license_file.symlink_to(self.src / "NOTICE")
        with self.assertRaisesRegex(ValueError, "linked"):
            inv["notices"](self.src, self.out)
        license_file.unlink()
        license_file.write_text("-----BEGIN PRIVATE KEY-----")
        with self.assertRaisesRegex(ValueError, "invalid"):
            inv["notices"](self.src, self.out)

    def test_npm_runtime_lock_and_fonts(self):
        packages = {"": {}, "node_modules/dev": {"dev": True}}
        for name, font in inv["FONTS"].items():
            location = "node_modules/" + name
            pkg = self.src / location
            pkg.mkdir(parents=True)
            data = dict(name=name, license="OFL-1.1", version="6.0.0")
            (pkg / "package.json").write_text(json.dumps(data))
            (pkg / "LICENSE").write_text(font)
            packages[location] = dict(data, integrity="sha512-AAAA", resolved="https://unused.invalid/private")
        (self.src / "package-lock.json").write_text(json.dumps(dict(lockfileVersion=3, packages=packages)))
        data = inv["frontend"](self.src, self.out)
        self.assertEqual({x["name"] for x in data}, set(inv["FONTS"]))
        self.assertNotIn("private", json.dumps(data))
        self.assertNotIn(str(self.root), json.dumps(data))
        self.assertEqual({x.name for x in self.out.iterdir()}, set(inv["FONTS"].values()))
        (pkg / "package.json").write_text(json.dumps(dict(name=name, license="ISC", version="1")))
        with self.assertRaisesRegex(ValueError, "differs"):
            inv["frontend"](self.src, self.out)

    def test_go_per_command_and_platform(self):
        meta = {}
        for name, version in (("app", "v1.0.0"), ("cli", "v1.2.0")):
            folder = inv["module_path"](self.src, "example.org/Lib", version)
            folder.mkdir(parents=True)
            self.assertIn("!lib@", folder.name)
            (folder / "LICENSE").write_text(version)
            (self.root / "bin").mkdir(exist_ok=True)
            (self.root / "bin" / name).write_bytes(b"fixture")
            flags = {"GOOS": "linux", "GOARCH": "amd64", "CGO_ENABLED": "0", "-trimpath": "true"}
            meta[name] = dict(GoVersion="go1.26.1", Path="forge.local/demo/cmd/" + name,
                              Main=dict(Path="forge.local/demo"),
                              Deps=[dict(Path="example.org/Lib", Version=version, Sum="h1:AA==")],
                              Settings=[dict(Key=k, Value=v) for k, v in flags.items()])

        def read(*args):
            return str(self.src) if args[0] == "env" else json.dumps(meta[Path(args[-1]).name])

        commands = {"bin/" + name: row["Path"] for name, row in meta.items()}
        fn = inv["programs"]
        build = dict(go="go1.26.1", target="linux-amd64")
        with patch.dict(fn.__globals__, PROGRAMS=commands, go=read):
            programs, modules = fn(self.root, build, self.out)
            self.assertEqual(len(programs), 2)
            self.assertEqual([m["programs"] for m in modules], [["bin/app"], ["bin/cli"]])
            with self.assertRaisesRegex(ValueError, "platform"):
                fn(self.root, dict(build, target="darwin-arm64"), self.out)
            meta["app"]["Deps"][0]["Replace"] = dict(Path="/private/other")
            with self.assertRaisesRegex(ValueError, "unresolved"):
                fn(self.root, build, self.out)
            (self.root / "bin/cli").unlink()
            with self.assertRaisesRegex(ValueError, "commands"):
                fn(self.root, build, self.out)


if __name__ == "__main__":
    unittest.main()
