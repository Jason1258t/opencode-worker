import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class UnitsTest(unittest.TestCase):
    def render(self, **extra):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / "units"
        script = Path(__file__).with_name("units.sh")
        subprocess.run(["bash", script, path, "operator"], check=True, capture_output=True,
                       env={"PATH": os.environ["PATH"], **extra})
        return path

    def test_device_access_opt_in(self):
        host = "server.example.ts.net:9443"
        node = "nExampleDevice"
        access = "forge-spirits-access.socket"
        local = self.render()
        self.assertFalse((local / access).exists())
        self.assertIn("forge-researchd", (local / "forge-spirits-research.service").read_text())
        for invalid in [{"FS_ACCESS_HOST": host}, {"FS_ACCESS_NODE": node},
                        {"FS_ACCESS_HOST": host, "FS_ACCESS_NODE": node + "\nExecStart=x"}]:
            with self.assertRaises(subprocess.CalledProcessError):
                self.render(**invalid)
        dual = self.render(FS_ACCESS_HOST=host, FS_ACCESS_NODE=node)
        self.assertIn("SocketMode=0600\nSocketUser=root", (dual / access).read_text())
        config = (dual / "forge-spirits-panel.service.d/10-access.conf").read_text()
        self.assertIn("Sockets=forge-spirits-panel.socket " + access, config)
        self.assertIn(f"-access-host {host} -access-node {node}", config)
