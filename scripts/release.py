"""Verify an exact pair of Forge Spirits archives, or unpack one to a new directory."""
import argparse
import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import tarfile
import tempfile

TARGETS = ("darwin-arm64", "linux-amd64")
PRINCIPAL = "forge-spirits-v1"
LIMIT = 1024**3


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def filename(source, target):
    require(re.fullmatch("[0-9a-f]{40}", source) and target in TARGETS, "invalid source or target")
    return f"forge-spirits-preview-{source}-{target}.tar.gz"


def regular(path, limit):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and 0 < st.st_size <= limit, f"invalid file: {path.name}")
    return path


def verify_signature(folder, source, public, fingerprint, purpose):
    raw = regular(folder / "SHA256SUMS", 4096).read_bytes()
    signature = regular(folder / "SHA256SUMS.sig", 4096).read_bytes()
    key = regular(public, 4096).read_bytes().strip()
    require(re.fullmatch(rb"ssh-ed25519 [A-Za-z0-9+/=]+( [^\r\n]*)?", key), "expected one Ed25519 public key")
    with tempfile.TemporaryDirectory() as d:
        path = Path(d)
        (path / "key").write_bytes(key + b"\n")
        result = subprocess.run(["ssh-keygen", "-lf", str(path / "key"), "-E", "sha256"],
                                capture_output=True, check=True, timeout=10)
        require(result.stdout.split()[1] == fingerprint.encode(), "unexpected signing key")
        (path / "signers").write_bytes(PRINCIPAL.encode() + b" " + key + b"\n")
        (path / "signature").write_bytes(signature)
        result = subprocess.run(["ssh-keygen", "-Y", "verify", "-f", str(path / "signers"),
                                 "-I", PRINCIPAL, "-n", f"{PRINCIPAL}-{purpose}", "-s", str(path / "signature")],
                                input=raw, capture_output=True, timeout=10)
        require(result.returncode == 0, "invalid signature or release purpose")
    names = [filename(source, t) for t in TARGETS]
    entries = raw.decode("ascii").splitlines()
    require(len(entries) == len(names), "expected two platform archives")
    hashes = {}
    for entry, name in zip(entries, names):
        require(re.fullmatch(r"[a-f0-9]{64}  " + re.escape(name), entry), "incorrect candidate or platform")
        hashes[name] = entry[:64]
    return hashes


def copy_checked(path, checksum, out):
    digest = hashlib.sha256()
    with regular(path, LIMIT).open("rb") as stream:
        size = 0
        while data := stream.read(1024 * 1024):
            size += len(data)
            require(size <= LIMIT, "oversized archive")
            digest.update(data)
            if out is not None:
                out.write(data)
    require(digest.hexdigest() == checksum, "archive checksum mismatch")


def unpack(stream, parent, source, target):
    # Extract files ourselves. Never trust tar ownership, mode bits, links or paths.
    name = filename(source, target).removesuffix(".tar.gz")
    root = parent / name
    seen = set()
    actual = {}
    total = 0
    with tarfile.open(fileobj=stream, mode="r|gz") as archive:
        for member in archive:
            path = PurePosixPath(member.name)
            total += member.size
            require(0 <= member.size and total <= LIMIT and len(seen) < 10000, "excessive archive")
            require((member.isfile() or member.isdir()) and path.parts and path.parts[0] == name
                    and path.as_posix() == member.name and ".." not in path.parts
                    and not re.search(r"[\x00-\x1f\\]", member.name) and path not in seen,
                    "invalid archive entry")
            seen.add(path)
            dest = parent / path
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True, mode=0o700)
                continue
            dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with archive.extractfile(member) as f, dest.open("xb") as output:
                digest = hashlib.sha256()
                while data := f.read(1024 * 1024):
                    output.write(data)
                    digest.update(data)
            require(dest.stat().st_size == member.size, "truncated archive")
            dest.chmod(0o700 if member.mode & 0o111 else 0o600)
            actual["./" + path.relative_to(name).as_posix()] = digest.hexdigest()
    pin = actual.pop("./SHA256SUMS", None)
    require(pin and "./BUILD" in actual and "./ui/index.html" in actual and "./bin/forge-spirits" in actual,
            "incomplete archive")
    rows = (root / "SHA256SUMS").read_text().splitlines()
    require(sorted(rows) == sorted(f"{digest}  {path}" for path, digest in actual.items()),
            "incomplete or inconsistent inner manifest")
    lines = (root / "BUILD").read_text().splitlines()
    meta = dict(line.split("=", 1) for line in lines)
    require(len(lines) == len(meta) and meta["source"] == source and meta["target"] == target
            and re.fullmatch("[0-9a-f]{40}", meta["tree"]), "unexpected BUILD metadata")
    return root, pin, meta["tree"]


def prepare(folder, source, target, digest, releases):
    require(releases.is_absolute() and releases.resolve(strict=True) == releases
            and releases.is_dir() and releases.stat().st_uid == os.geteuid()
            and releases.stat().st_mode & 0o077 == 0, "expected private release directory")
    name = filename(source, target)
    dest = releases / name.removesuffix(".tar.gz")
    require(not os.path.lexists(dest), "release already exists")
    with tempfile.TemporaryDirectory(dir=releases) as work, tempfile.TemporaryFile(dir=work) as stream:
        copy_checked(folder / name, digest, stream)
        stream.seek(0)
        root, pin, tree = unpack(stream, Path(work), source, target)
        root.rename(dest)
        print(f"verified {dest} tree={tree} manifest={pin}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--source", required=True)
    parser.add_argument("--key", required=True, type=Path)
    parser.add_argument("--fingerprint", required=True)
    parser.add_argument("--purpose", required=True, choices=["test", "candidate", "release"])
    parser.add_argument("--extract", choices=TARGETS)
    parser.add_argument("--releases", type=Path)
    options = parser.parse_args()
    if bool(options.extract) != bool(options.releases):
        parser.error("--extract and --releases must be used together")
    os.umask(0o077)
    try:
        hashes = verify_signature(options.folder, options.source, options.key, options.fingerprint, options.purpose)
        if options.extract:
            name = filename(options.source, options.extract)
            prepare(options.folder, options.source, options.extract, hashes[name], options.releases)
        else:
            for name, digest in hashes.items():
                copy_checked(options.folder / name, digest, None)
                print("verified", name)
    except (OSError, KeyError, ValueError, tarfile.TarError, subprocess.SubprocessError) as error:
        parser.exit(1, f"rejected: {error}\n")


if __name__ == "__main__":
    main()
