import pathlib
import subprocess
import tempfile
import unittest


class ResearchUnitTest(unittest.TestCase):
    """Regression test for the optional research systemd service unit."""

    def setUp(self):
        self.script = pathlib.Path(__file__).with_name("units.sh")

    def test_research_service_is_rendered(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            outdir = pathlib.Path(tmpdir) / "units-out"
            result = subprocess.run(
                ["bash", str(self.script), str(outdir), "operator"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(
                result.returncode, 0,
                msg="units.sh failed:\nstdout:\n%s\nstderr:\n%s"
                % (result.stdout, result.stderr),
            )

            service_path = outdir / "forge-spirits-research.service"
            self.assertTrue(
                service_path.is_file(),
                msg="expected %s to be rendered" % service_path,
            )
            lines = service_path.read_text().splitlines()

        self.assertIn(
            "ExecStart=/opt/forge-spirits/bin/forge-researchd"
            " -dir /var/lib/forge-spirits/office"
            " -roster /etc/forge-spirits/research-roster.json"
            " -plan /etc/forge-spirits/plan.json"
            " -project site",
            lines,
        )
        self.assertIn(
            "EnvironmentFile=/etc/forge-spirits/broker.env", lines
        )
        self.assertIn("NoNewPrivileges=yes", lines)


if __name__ == "__main__":
    unittest.main()
