import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class ProfileTest(unittest.TestCase):
    def test_scoped_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            src, dst = Path(tmp, "old"), Path(tmp, "new")
            cmd = [sys.executable, Path(__file__).with_name("xray-profile.py"), src, dst]
            outbound = {"tag": "xhttp-tls", "protocol": "vless",
                        "streamSettings": {"security": "tls"}}
            original = json.dumps({"outbounds": [{"protocol": "freedom"}, outbound],
                                   "inbounds": [{"port": 1234}]})
            src.write_text(original)
            subprocess.run(cmd, check=True)
            data = json.loads(dst.read_bytes())
            self.assertEqual(src.read_text(), original)
            self.assertEqual(dst.stat().st_mode & 0o777, 0o600)
            self.assertEqual([x["port"] for x in data["inbounds"]], [1080, 8118])
            self.assertEqual(data["outbounds"][0]["protocol"], "blackhole")
            self.assertEqual(data["outbounds"][1:], [outbound])
            rule, = data["routing"]["rules"]
            self.assertEqual(rule["port"], "443")
            self.assertTrue(all(x.startswith("full:") for x in rule["domain"]))
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            dst.unlink()
            src.write_text('{"outbounds":[]}')
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            self.assertFalse(dst.exists())
