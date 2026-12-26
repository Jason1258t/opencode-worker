import hashlib
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch


probe = runpy.run_path(str(Path(__file__).with_name("verify-preview.py")))
SOURCE = "1" * 40


def binary(command):
    elf = b"\x7fELF\x02\x01\x01" + bytes(9) + b"\x02\0>\0" + bytes(44)
    header = b"\xff Go buildinf:\x08\x02" + bytes(16)
    info = bytes(16) + (f"path\t{command}\nbuild\tGOOS=linux\nbuild\tGOARCH=amd64\n"
                        "build\tCGO_ENABLED=0\n").encode() + bytes(16)
    size = bytes([len(info)]) if len(info) < 128 else bytes([len(info) % 128 + 128, 1])
    return elf + header + b"\x08go1.26.1" + size + info


class PreviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / f"forge-spirits-preview-{SOURCE}-linux-amd64"
        (self.root / "bin").mkdir(parents=True)
        (self.root / "ui").mkdir()
        (self.root / "ui/index.html").write_bytes(b"preview")
        self.build = self.root / "BUILD"
        self.build.write_text(f"channel=preview\nsource={SOURCE}\ntree={'2'*40}\n"
                              "target=linux-amd64\ngo=go1.26.1\nnode=v24.0.0\nnpm=11.0.0\n")
        for name, command in probe["PROGRAMS"].items():
            path = self.root / name
            path.write_bytes(binary(command))
            path.chmod(0o700)
        self.worker = self.root / "bin/forge-spirits"
        self.manifest = self.root / "SHA256SUMS"
        self.seal()
        for path in [self.root, *self.root.rglob("*")]:
            path.chmod(path.stat().st_mode & 0o700)

    def seal(self):
        entries = []
        for path in sorted(self.root.rglob("*")):
            if path.is_file() and path != self.manifest:
                digest = hashlib.sha256(path.read_bytes()).hexdigest()
                entries.append(f"{digest}  ./{path.relative_to(self.root)}\n")
        self.manifest.write_text("".join(entries))
        self.pin = hashlib.sha256(self.manifest.read_bytes()).hexdigest()

    def verify(self, system="Linux", machine="x86_64"):
        with patch("platform.system", return_value=system), patch("platform.machine", return_value=machine):
            probe["verify"](self.root, SOURCE, self.pin)

    def test_preview_and_host(self):
        self.verify()
        with self.assertRaisesRegex(ValueError, "host"):
            self.verify("Darwin")
        with self.assertRaisesRegex(ValueError, "host"):
            self.verify(machine="aarch64")

    def test_modified_files_and_substituted_manifest(self):
        original = self.pin
        self.worker.write_bytes(b"unexpected")
        with self.assertRaisesRegex(ValueError, "checksum"):
            self.verify()
        self.seal()
        self.pin = original
        with self.assertRaisesRegex(ValueError, "untrusted"):
            self.verify()

    def test_invalid_entries(self):
        manifest = self.manifest.read_bytes()
        for entry in (manifest, b"bad\n", b"a"*64 + b"  ./../outside\n"):
            self.manifest.write_bytes(manifest + entry)
            self.pin = hashlib.sha256(self.manifest.read_bytes()).hexdigest()
            with self.assertRaises(ValueError):
                self.verify()

    def test_metadata(self):
        original = self.build.read_text()
        for old, new in ((SOURCE, "3"*40), ("preview", "stable"), ("linux", "darwin"),
                         ("amd64", "arm64"), ("go1.26.1", "go1.25.0"), ("npm=", "go=")):
            self.build.write_text(original.replace(old, new))
            self.seal()
            with self.subTest(field=old), self.assertRaises(ValueError):
                self.verify()

    def test_platform_and_command(self):
        original = self.worker.read_bytes()
        for wrong in (original[:75], original.replace(b">\0", b"\xb7\0"),
                      original.replace(b"linux", b"other"), original.replace(b"amd64", b"arm64"),
                      (self.root / "bin/forge-dispatch").read_bytes()):
            self.worker.write_bytes(wrong)
            self.seal()
            with self.assertRaises(ValueError):
                self.verify()

    def test_required_executables(self):
        self.worker.chmod(0o600)
        with self.assertRaisesRegex(ValueError, "not executable"):
            self.verify()
        self.worker.unlink()
        self.seal()
        with self.assertRaisesRegex(ValueError, "incomplete"):
            self.verify()

    def test_directory_and_permissions(self):
        actual = self.root
        self.root = actual.parent / "other" / actual.name
        self.root.parent.symlink_to(actual.parent)
        with self.assertRaisesRegex(ValueError, "without links"):
            self.verify()
        self.root = actual
        self.root.chmod(0o777)
        with self.assertRaisesRegex(ValueError, "unsafe"):
            self.verify()

    def test_links_and_unexpected_files(self):
        extra = self.root / "bin/unexpected"
        for create in (lambda: extra.symlink_to(self.worker), lambda: extra.symlink_to(self.root),
                       lambda: os.link(self.worker, extra), lambda: os.mkfifo(extra)):
            create()
            with self.assertRaisesRegex(ValueError, "link or special"):
                self.verify()
            extra.unlink()
        extra.mkdir(mode=0o700)
        with self.assertRaisesRegex(ValueError, "empty directory"):
            self.verify()
        extra.rmdir()
        extra.write_bytes(b"extra")
        extra.chmod(0o600)
        with self.assertRaisesRegex(ValueError, "extra"):
            self.verify()
        self.seal()
        with self.assertRaisesRegex(ValueError, "unexpected program"):
            self.verify()
