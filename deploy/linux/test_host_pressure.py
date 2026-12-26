import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("host_pressure", Path(__file__).with_name("host-pressure.py"))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)


class HostSampleTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.group = "sys/fs/cgroup/system.slice"

    def write(self, name, data):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(str(data))

    def service(self, name, memory, swap, step, io=None):
        directory = f"{self.group}/{name}"
        self.write(f"{directory}/memory.current", memory * 2**20)
        self.write(f"{directory}/memory.swap.current", swap * 2**20)
        self.write(f"{directory}/memory.stat", f"workingset_refault_file {100 * step}")
        self.write(f"{directory}/io.pressure", f"some avg10=0.1 total={step * 500000}")
        self.write(f"{directory}/io.stat", io if io is not None else
                   f"253:0 rbytes={step * 2**21}\n8:0 wbytes=0 rbytes={step * 2**21}")

    def sample(self, step):
        self.write("proc/meminfo", "MemAvailable: 8192 kB\nSwapFree: 2048 kB\nSwapTotal: 3072 kB")
        self.write("proc/stat", f"cpu  {step*90} 0 0 0 {step*10} 0 0 0 45 0")
        self.write("proc/vmstat", f"workingset_refault_file {step*150}\npgmajfault {step*2}\npswpin 1\npswpout 2")
        for kind in ("cpu", "io", "memory"):
            self.write(f"proc/pressure/{kind}", f"some avg10=0.30 total={step*1000000}\nfull total=5")
        self.write("proc/diskstats", "\n".join(
            f"{identity} {step*10} 0 {step*4096} {step*180} 0 0 0 0 0 {step*1900} 0"
            for identity in ("8 0 sda", "8 2 sda2", "253 0 dm-0", "7 1 loop1")))
        self.write("sys/block/sda/queue/rotational", "1")
        (self.root / "sys/block/sda/slaves").mkdir(exist_ok=True)
        with patch.object(host.time, "monotonic", return_value=2 * step):
            return host.sample(self.root / "proc", self.root / "sys")

    def test_disk_mapper_partition_and_privacy(self):
        def take(step):
            self.service("model.service", 1024, 0, step)
            self.service("db.slice/db@private-user.service", 50, 20, step, "253:0 rbytes=0")
            self.service("model.service/private.service", 4096, 40, step)
            self.write("proc/43/cmdline", "private-argv")
            self.write("proc/43/environ", "private-secret")
            return self.sample(step)

        result = host.report(take(1), take(2), 1)
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual(result["observed_groups"], 2)
        self.assertEqual(result["available_mib"], 8)
        self.assertEqual(result["swap_used_mib"], 1)
        self.assertEqual(result["iowait_pct"], 10)
        self.assertEqual(result["psi_pct"]["io"], {"some": 50, "full": 0})
        self.assertEqual(result["vm_delta"]["workingset_refault_file"], 150)
        self.assertEqual(result["disks"], {"8:0": dict(kind="rotational", read_mib_s=1,
                                                       read_await_ms=18, busy_pct=95)})
        model, db = result["leaders"]
        self.assertEqual((model["unit"], model["read_mib_s"], model["read_layer"]), ("model.service", 1, "disk"))
        self.assertEqual((model["io_some_pct"], model["file_refaults"]), (25, 100))
        self.assertEqual(db["rank"], {"swap_mib": 1})
        self.assertIn("rotational_reads_with_file_refaults_and_io_stalls", result["hints"])

    def test_dm_only_and_stacked_mapper(self):
        devices = {"253:0": ("dm",), "253:1": ("dm",)}
        self.assertEqual(host.service_read({"253:0": 1}, {"253:0": 101}, devices), (100, "dm"))
        both = {"253:0": 100, "253:1": 100}
        self.assertEqual(host.service_read(both, both, devices), (None, None))

    def test_missing_and_reset_are_unknown(self):
        self.service("model.service", 1, 0, 3)
        first = self.sample(3)
        self.service("model.service", 1, 0, 1)
        self.service("new.service", 10, 0, 10)
        (self.root / self.group / "model.service/memory.swap.current").unlink()
        second = self.sample(1)
        second["timestamp"] = first["timestamp"] + 2
        result = host.report(first, second, 5)
        self.assertEqual(len(result["leaders"]), 2)
        for row in result["leaders"]:
            self.assertIsNone(row["read_mib_s"])
            self.assertIsNone(row["file_refaults"])
        self.assertIsNone(result["disks"]["8:0"]["read_mib_s"])
        self.assertIsNone(result["psi_pct"]["io"]["some"])
        self.assertIn("cgroup_data_missing_or_unreadable", result["hints"])
        self.assertNotIn("rotational_reads_with_file_refaults_and_io_stalls", result["hints"])

    def test_permission_denied(self):
        with patch.object(Path, "read_text", side_effect=PermissionError("private")), \
                patch.object(Path, "iterdir", side_effect=PermissionError("private")):
            result = host.report(host.sample(), host.sample(), 5)
        self.assertEqual(result["leaders"], [])
        self.assertIsNone(result["available_mib"])
        self.assertNotIn("private", json.dumps(result))
        self.assertIn("host_counters_unavailable_or_reset", result["hints"])
