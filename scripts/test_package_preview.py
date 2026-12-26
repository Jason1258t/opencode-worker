import os
from pathlib import Path
import runpy
import tarfile
import tempfile
import unittest


pack = runpy.run_path(str(Path(__file__).with_name("package_preview.py")))["pack"]


class PackagingTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.work = Path(work.name)
        self.root = self.work / "bundle"
        self.root.mkdir()

    def test_only_content_names_and_executability_survive(self):
        names = ["bin/tool", "note", "nested/" + "текст" * 20]
        for i, order in enumerate((names, list(reversed(names)))):
            for name in order:
                path = self.root / name
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(b"sample")
                path.chmod((0o700 if name == "bin/tool" else 0o600) | (i * 0o044))
                os.utime(path, (100 + i, 200 + i))
            pack(self.root, self.work / str(i))
            for name in names:
                (self.root / name).unlink()
        self.assertEqual((self.work / "0").read_bytes(), (self.work / "1").read_bytes())
        with tarfile.open(self.work / "0") as archive:
            for entry in archive:
                self.assertEqual((entry.uid, entry.gid, entry.uname, entry.gname, entry.mtime), (0, 0, "", "", 0))
                self.assertEqual(entry.mode, 0o700 if entry.isdir() or entry.name == "bundle/bin/tool" else 0o600)
                if entry.isfile():
                    self.assertEqual(archive.extractfile(entry).read(), b"sample")

    def test_reject_links_special_files_and_existing_outputs(self):
        source = self.work / "source"
        source.write_bytes(b"private")
        with self.assertRaises(FileExistsError):
            pack(self.root, source)
        self.assertEqual(source.read_bytes(), b"private")
        with self.assertRaises(ValueError):
            pack(self.root, self.root / "inside")
        path = self.root / "entry"
        for i, create in enumerate((lambda: path.symlink_to(source), lambda: os.link(source, path),
                                    lambda: os.mkfifo(path))):
            create()
            with self.assertRaises(ValueError):
                pack(self.root, self.work / str(i))
            path.unlink()
