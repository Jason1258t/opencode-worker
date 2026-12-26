"""Read-only preflight for an extracted scripts/preview.sh Linux package."""
import argparse
import hashlib
import mmap
import os
from pathlib import Path
import platform
import re
import stat


# scripts/build.sh builds ./cmd/... in each of these modules.
COMMANDS = {
    "worker": "browser connections delivery harness lifecycle office office-backup spirits verify",
    "analytics": "analytics",
    "backend": "backend backend-shared preflight",
    "exchange": "order-archive",
    "dispatch": "dispatch",
    "search": "search",
    "research": "research researchd",
}
PROGRAMS = {f"bin/forge-{cmd}": f"forge.local/{module}/cmd/forge-{cmd}"
            for module, commands in COMMANDS.items() for cmd in commands.split()}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def go_string(data, offset):
    # Go 1.18+ inline build info stores a uvarint length before each string.
    size = 0
    for shift in range(0, 21, 7):
        require(offset < len(data), "truncated Go build info")
        byte = data[offset]
        offset += 1
        size |= (byte & 127) << shift
        if byte < 128:
            require(offset + size <= len(data), "truncated Go string")
            return data[offset:offset + size], offset + size
    raise ValueError("oversized Go build info")


def check_program(data, name, go):
    # ELF64 little-endian ET_EXEC, EM_X86_64.
    require(data[:7] == b"\x7fELF\x02\x01\x01" and data[16:20] == b"\x02\0>\0",
            f"expected Linux amd64 executable: {name}")
    offset = data.find(b"\xff Go buildinf:\x08\x02")
    require(offset >= 64 and offset % 16 == 0, f"missing Go build info: {name}")
    version, offset = go_string(data, offset + 32)
    info, _ = go_string(data, offset)
    # The linker wraps module metadata with 16-byte sentinels.
    lines = info[16:-16].splitlines()
    require(version == go.encode() and lines and lines[0] == b"path\t" + PROGRAMS[name].encode(),
            f"wrong command or Go version: {name}")
    for key, value in ((b"GOOS", b"linux"), (b"GOARCH", b"amd64"), (b"CGO_ENABLED", b"0")):
        prefix = b"build\t" + key + b"="
        require([line for line in lines if line.startswith(prefix)] == [prefix + value],
                f"wrong {key.decode()}: {name}")


def inventory(root):
    meta = root.lstat()
    require(stat.S_ISDIR(meta.st_mode) or (stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1),
            f"link or special file: {root.name!r}")
    require(not meta.st_mode & 0o7022, f"unsafe permissions: {root.name!r}")
    if stat.S_ISDIR(meta.st_mode):
        entries = list(root.iterdir())
        require(entries, f"empty directory: {root.name!r}")
        for entry in entries:
            yield from inventory(entry)
    else:
        yield root


def verify(root, source, manifest_sha256):
    require(platform.system() == "Linux" and platform.machine() in ("x86_64", "amd64"),
            "requires a Linux amd64 host")
    require(re.fullmatch("[0-9a-f]{40}", source), "expected full source commit")
    require(root.name == f"forge-spirits-preview-{source}-linux-amd64", "wrong preview directory")
    require(".." not in root.parts and root.absolute() == root.resolve(strict=True)
            and root.is_dir(), "expected directory without links")
    files = {path.relative_to(root).as_posix() for path in inventory(root)}
    require("SHA256SUMS" in files, "missing SHA256SUMS")
    manifest = (root / "SHA256SUMS").read_bytes()
    require(hashlib.sha256(manifest).hexdigest() == manifest_sha256, "untrusted SHA256SUMS")
    expected = {}
    for line in manifest.decode().splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  \./(.+)", line)
        require(match and match[2] not in expected, "invalid or duplicate SHA256SUMS entry")
        expected[match[2]] = match[1]
    # Compare against names discovered on disk before using any manifest path.
    require(files - {"SHA256SUMS"} == expected.keys(), "missing or extra files")
    require({"BUILD", "ui/index.html"} <= files and
            {name for name in files if name.startswith("bin/")} == PROGRAMS.keys(),
            "incomplete preview or unexpected program")
    for name, digest in expected.items():
        with (root / name).open("rb") as stream:
            checksum = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                checksum.update(chunk)
            require(checksum.hexdigest() == digest, f"checksum mismatch: {name!r}")

    build = {}
    for line in (root / "BUILD").read_text(encoding="utf-8").splitlines():
        key, sep, value = line.partition("=")
        require(sep and key not in build and value, "invalid BUILD entry")
        build[key] = value
    require(build.keys() == {"channel", "source", "tree", "target", "go", "node", "npm"}
            and build["channel"] == "preview" and build["source"] == source
            and build["target"] == "linux-amd64" and re.fullmatch("[0-9a-f]{40}", build["tree"]),
            "wrong BUILD metadata")
    require((root / "ui/index.html").stat().st_size, "empty UI")
    for name in PROGRAMS:
        path = root / name
        require(path.stat().st_mode & stat.S_IXUSR and os.access(path, os.X_OK),
                f"not executable: {name}")
        with path.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
            check_program(data, name, build["go"])
    print(f"verified linux-amd64 source={source} tree={build['tree']} programs={len(PROGRAMS)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--source", required=True, help="trusted full Git commit")
    parser.add_argument("--manifest-sha256", required=True, help="trusted digest of inner SHA256SUMS")
    args = parser.parse_args()
    try:
        verify(args.directory, args.source, args.manifest_sha256)
    except (OSError, ValueError, RuntimeError) as error:
        parser.exit(1, f"preview rejected: {error}\n")
