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

    def test_project_drop_ins(self):
        pattern = "*.service.d/20-projects.conf"
        self.assertEqual(list(self.render().glob(pattern)), [])
        dual = self.render(FS_ENABLE_PROJECTS="1", FS_ACCESS_HOST="server.example.ts.net:9443",
                           FS_ACCESS_NODE="nExampleDevice")
        self.assertTrue((dual / "forge-spirits-panel.service.d/10-access.conf").is_file())
        expected = {"forge-spirits-" + unit + ".service.d" for unit in ("worker", "panel", "office")}
        self.assertEqual({p.parent.name for p in dual.glob(pattern)}, expected)
        for path in dual.glob(pattern):
            content = "[Service]\nEnvironment=FS_PROJECTS_DIR=/var/lib/forge-spirits/projects\n"
            if "panel" in path.parent.name:
                content += "Environment=FS_REPOSITORY_POLICY=/etc/forge-spirits/repositories.json\n"
            self.assertEqual(path.read_text(), content)

    def test_github_access_only_for_registrar_and_publisher(self):
        with self.assertRaises(subprocess.CalledProcessError):
            self.render(FS_ENABLE_GITHUB="1")
        path = self.render(FS_ENABLE_PROJECTS="1", FS_ENABLE_GITHUB="1")
        files = list(path.glob("*.service.d/30-github.conf"))
        self.assertEqual({f.parent.name for f in files},
                         {"forge-spirits-office.service.d", "forge-spirits-panel.service.d"})
        for f in files:
            self.assertEqual(f.read_text(), "[Service]\nEnvironment=FS_GITHUB_POLICY=/etc/forge-spirits/github.json\n"
                             "Environment=FS_GITHUB_STATE=/var/lib/forge-spirits/github-issuance\n")
