"""One read-only Linux host and systemd cgroup v2 sample. No process inspection."""
import argparse
import json
from pathlib import Path
import re
import time


def read(path):
    try:
        return path.read_text(encoding="ascii")
    except (OSError, UnicodeError):
        return None


def number(value):
    return int(value) if value and value.isdecimal() and len(value) <= 20 else None


def fields(text):
    return {parts[0].rstrip(":"): number(parts[1]) for line in (text or "").splitlines()
            if len(parts := line.split()) >= 2}


def delta(start, end):
    return end - start if None not in (start, end) and end >= start else None


def scale(value, divisor):
    return round(value / divisor, 3) if value is not None and divisor else None


def pressure(path):
    totals = {}
    for line in (read(path) or "").splitlines():
        parts = line.split()
        if parts and parts[0] in ("some", "full"):
            totals[parts[0]] = number(dict(p.split("=", 1) for p in parts[1:] if "=" in p).get("total"))
    return totals


def block_devices(proc, sys):
    # Only whole disks at the bottom of the stack. Keep mapper counters
    # separately for cgroups whose io.stat exposes no physical layer.
    devices = {}
    for line in (read(proc / "diskstats") or "").splitlines():
        row = line.split()
        if len(row) < 14 or not re.fullmatch(r"[a-zA-Z0-9_-]+", row[2]):
            continue
        name = row[2]
        root = sys / "block" / name
        if re.fullmatch(r"dm-\d+", name):
            kind = "dm"
        elif name.startswith(("loop", "ram", "zram", "md")):
            continue
        else:
            try:
                if any((root / "slaves").iterdir()):
                    continue
            except OSError:  # Includes partitions, which have no /sys/block entry.
                continue
            kind = {"1": "rotational", "0": "nonrotational"}.get(
                (read(root / "queue/rotational") or "").strip(), "unknown")
        key = row[0] + ":" + row[1]
        if re.fullmatch(r"\d+:\d+", key):
            devices[key] = (kind, *(number(row[i]) for i in (3, 5, 6, 12)))
    return devices


def groups(root):
    # Walk only systemd slices. Each service already includes its descendants.
    pending = [root / "system.slice"]
    result = {}
    incomplete = False
    for name in ("user.slice", "machine.slice"):
        try:
            if (root / name).is_dir():
                result[root / name] = name
        except OSError:
            incomplete = True
    while pending:
        try:
            for path in pending.pop().iterdir():
                if path.is_symlink():
                    continue
                if path.suffix == ".slice":
                    pending.append(path)
                elif path.suffix in (".service", ".scope"):
                    name = path.name.split("@", 1)[0]
                    if path.suffix == ".scope" or not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", name):
                        name = "other" + path.suffix
                    elif "@" in path.name:
                        name += "@.service"
                    result[path] = name
        except OSError:
            incomplete = True
    services = {}
    for path, name in result.items():
        try:
            identity = (path, path.stat().st_ino)
        except OSError:
            incomplete = True
            continue
        stats = fields(read(path / "memory.stat"))
        io = read(path / "io.stat")
        reads = {}
        for line in (io or "").splitlines():
            parts = line.split()
            if parts:
                reads[parts[0]] = number(dict(p.split("=", 1) for p in parts[1:] if "=" in p).get("rbytes"))
        memory = number((read(path / "memory.current") or "").strip())
        swap = number((read(path / "memory.swap.current") or "").strip())
        wait = pressure(path / "io.pressure").get("some")
        refaults = stats.get("workingset_refault_file")
        incomplete |= None in (memory, swap, io, wait, refaults)
        services[identity] = (name, memory, swap, reads, wait, refaults)
    return services, incomplete


def cpu_ticks(proc):
    line = (read(proc / "stat") or "").partition("\n")[0].split()
    if line[:1] == ["cpu"] and len(line) >= 9:
        ticks = [number(p) for p in line[1:9]]  # guest time is already in user/nice
        if None not in ticks:
            return sum(ticks), ticks[4]
    return None, None


def sample(proc=Path("/proc"), sys=Path("/sys")):
    services, incomplete = groups(sys / "fs/cgroup")
    return dict(services=services, incomplete=incomplete, devices=block_devices(proc, sys),
                memory=fields(read(proc / "meminfo")), vm=fields(read(proc / "vmstat")),
                psi={k: pressure(proc / "pressure" / k) for k in ("cpu", "memory", "io")},
                cpu=cpu_ticks(proc), timestamp=time.monotonic())


def service_read(before, after, devices):
    # Do not add dm to the underlying disk or sum stacked mapper volumes.
    disk = [delta(before.get(k), after[k]) for k in after if k in devices and devices[k][0] != "dm"]
    dm = [delta(before.get(k), after[k]) for k in after if k in devices and devices[k][0] == "dm"]
    if disk and None not in disk and (sum(disk) or not dm):
        return sum(disk), "disk"
    if len(dm) == 1 and dm[0] is not None:
        return dm[0], "dm"
    return None, None


def report(a, b, top):
    seconds = b["timestamp"] - a["timestamp"]
    psi = {k: {mode: scale(delta(a["psi"][k].get(mode), values.get(mode)), seconds * 10000)
               for mode in ("some", "full")} for k, values in b["psi"].items()}
    vm = {k: delta(a["vm"].get(k), b["vm"].get(k))
          for k in ("workingset_refault_file", "pgmajfault", "pswpin", "pswpout")}
    ticks, wait_ticks = [delta(x, y) for x, y in zip(a["cpu"], b["cpu"])]
    mem = b["memory"]
    disks = {}
    for key, values in b["devices"].items():
        if values[0] == "dm":
            continue
        old = a["devices"].get(key, [None] * 5)
        count, sectors, wait, busy = [delta(x, y) for x, y in zip(old[1:], values[1:])]
        disks[key] = dict(kind=values[0], read_mib_s=scale(sectors, 2048 * seconds),
                          read_await_ms=scale(wait, count), busy_pct=scale(busy, seconds * 10))

    rows = []
    for identity, (name, memory, swap, reads, wait, refaults) in b["services"].items():
        prev = a["services"].get(identity, (None, None, None, {}, None, None))
        size, source = service_read(prev[3], reads, b["devices"])
        rows.append(dict(unit=name, memory_mib=scale(memory, 2**20), swap_mib=scale(swap, 2**20),
                         read_mib_s=scale(size, seconds * 2**20), read_layer=source,
                         io_some_pct=scale(delta(prev[4], wait), seconds * 10000),
                         file_refaults=delta(prev[5], refaults)))
    leaders = []
    for field in ("read_mib_s", "memory_mib", "swap_mib"):
        ranked = sorted((r for r in rows if r[field]), key=lambda r: r[field], reverse=True)
        for rank, row in enumerate(ranked[:top], 1):
            if "rank" not in row:
                row["rank"] = {}
                leaders.append(row)
            row["rank"][field] = rank

    incomplete = a["incomplete"] or b["incomplete"] or not rows
    hints = []
    if incomplete:
        hints.append("cgroup_data_missing_or_unreadable")
    if not disks or any(v["read_mib_s"] is None for v in disks.values()):
        hints.append("disk_counters_unavailable_or_reset")
    if (any(v["some"] is None for v in psi.values()) or None in vm.values()
            or None in (ticks, wait_ticks, mem.get("MemAvailable"), mem.get("SwapFree"), mem.get("SwapTotal"))):
        hints.append("host_counters_unavailable_or_reset")
    if any(r["read_mib_s"] is None for r in rows):
        hints.append("some_service_reads_unknown")
    if any(r["file_refaults"] is None or r["io_some_pct"] is None for r in rows):
        hints.append("some_service_counters_missing_or_reset")
    if (psi["io"]["some"] and vm["workingset_refault_file"] and
            any(v["kind"] == "rotational" and v["read_mib_s"] for v in disks.values())):
        hints.append("rotational_reads_with_file_refaults_and_io_stalls")
    if vm["pswpin"]:
        hints.append("swap_in_observed")
    return dict(seconds=round(seconds, 3), available_mib=scale(mem.get("MemAvailable"), 1024),
                swap_used_mib=scale(delta(mem.get("SwapFree"), mem.get("SwapTotal")), 1024),
                iowait_pct=scale(wait_ticks, ticks / 100 if ticks else None), psi_pct=psi,
                vm_delta=vm, disks=disks, observed_groups=len(rows), leaders=leaders, hints=hints)


class Options(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "Expected --seconds 1..300 and --top 1..20\n")


if __name__ == "__main__":
    parser = Options(description=__doc__)
    parser.add_argument("--seconds", type=int, default=10, metavar="1..300")
    parser.add_argument("--top", type=int, default=5, metavar="1..20")
    args = parser.parse_args()
    if not 1 <= args.seconds <= 300 or not 1 <= args.top <= 20:
        parser.error("seconds must be 1..300 and top must be 1..20")
    first = sample()
    time.sleep(args.seconds)
    print(json.dumps(report(first, sample(), args.top), indent=2))
