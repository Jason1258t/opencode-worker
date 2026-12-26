import hashlib
import io
from pathlib import Path
import runpy
import subprocess
import tarfile
import tempfile
import unittest

kit = runpy.run_path(str(Path(__file__).with_name("release.py")))
SOURCE = "1" * 40
TARGET = "linux-amd64"


def ssh(*args):
    return subprocess.run(["ssh-keygen", *map(str, args)], check=True, capture_output=True).stdout


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.public = self.root / "key.pub"
        key = self.root / "key"
        ssh("-q", "-t", "ed25519", "-N", "", "-f", key)
        self.pin = ssh("-lf", self.public, "-E", "sha256").decode().split()[1]
        rows = []
        for target in kit["TARGETS"]:
            name = kit["filename"](SOURCE, target)
            (self.root / name).write_bytes(target.encode())
            rows.append(hashlib.sha256(target.encode()).hexdigest() + "  " + name + "\n")
        self.sums = self.root / "SHA256SUMS"
        self.sums.write_text("".join(rows))
        ssh("-Y", "sign", "-f", key, "-n", "forge-spirits-v1-test", self.sums)

    def verify(self, purpose="test", source=SOURCE):
        return kit["verify_signature"](self.root, source, self.public, self.pin, purpose)

    def test_signed_pair(self):
        hashes = self.verify()
        self.assertEqual(len(hashes), 2)
        for name, digest in hashes.items():
            path = self.root / name
            kit["copy_checked"](path, digest, None)
            path.write_bytes(b"other")
            with self.assertRaisesRegex(ValueError, "checksum"):
                kit["copy_checked"](path, digest, None)
        with self.assertRaisesRegex(ValueError, "purpose"):
            self.verify("candidate")
        with self.assertRaisesRegex(ValueError, "candidate"):
            self.verify(source="2" * 40)
        self.sums.write_bytes(self.sums.read_bytes()[::-1])
        with self.assertRaisesRegex(ValueError, "signature"):
            self.verify()

    def test_untrusted_key(self):
        self.pin = "SHA256:other"
        with self.assertRaisesRegex(ValueError, "key"):
            self.verify()

    def test_reject_unsafe_entry(self):
        for name, kind in [("../escape", tarfile.REGTYPE), ("link", tarfile.SYMTYPE),
                           ("hard", tarfile.LNKTYPE), ("pipe", tarfile.FIFOTYPE)]:
            data = io.BytesIO()
            with tarfile.open(fileobj=data, mode="w:gz") as tar:
                member = tarfile.TarInfo(kit["filename"](SOURCE, TARGET)[:-7] + "/" + name)
                member.type = kind
                tar.addfile(member)
            data.seek(0)
            with self.assertRaisesRegex(ValueError, "entry"):
                kit["unpack"](data, self.root, SOURCE, TARGET)
            self.assertFalse((self.root / "escape").exists())
