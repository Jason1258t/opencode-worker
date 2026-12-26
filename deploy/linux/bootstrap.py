"""Initialize a new, private Forge Spirits group with an empty project registry."""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit


def require(ok, message):
    if not ok:
        raise ValueError(message)


def executable(path):
    resolved = path.resolve(strict=True)
    require(path.is_absolute() and resolved.is_file() and os.access(resolved, os.X_OK)
            and not resolved.stat().st_mode & 0o022, "expected trusted executable")
    return str(resolved)


def parameters(args):
    root = args.root
    ports = (args.panel, args.grpc, args.events)
    require(len(set(ports)) == 3 and all(1024 <= p <= 65535 for p in ports), "expected three separate ports")
    require(re.fullmatch(r"[a-z][a-z0-9_-]{0,40}", args.worker), "invalid worker id")
    require(args.route and len(set(args.route)) == len(args.route)
            and all(re.fullmatch(r"[a-z][a-z0-9_-]{0,40}", r) for r in args.route), "invalid route")
    require(1 <= args.slots <= 64, "invalid contractor limit")
    checks = ["python-unittest", "python-syntax", "json", "text"]
    suites = {}
    for name, test in args.suite:
        require(re.fullmatch(r"[a-z][a-z0-9_-]{0,40}", name) and name not in checks
                and len(test) <= 300
                and re.fullmatch(r"(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*/)*test_[a-zA-Z0-9_-]+\.py", test),
                "expected a named suite and a relative test_*.py path")
        paths = suites.setdefault(name, [])
        require(test not in paths and len(paths) < 64, "duplicate or excessive suite entries")
        paths.append(test)
    aliases = {}
    for name, mirror in args.mirror:
        path = Path(mirror)
        require(re.fullmatch(r"[a-z][a-z0-9_-]{0,40}", name) and name not in aliases
                and path == path.resolve(strict=True) and path.is_dir(), "invalid mirror")
        aliases[name] = mirror
    providers = {}
    for key, url, keyfile in args.provider:
        path = Path(keyfile)
        info = path.lstat()
        endpoint = urlsplit(url)
        require(re.fullmatch(r"FS_[A-Z][A-Z_0-9]*", key) and key + "_FILE" not in providers
                and key != "FS_EGRESS" and not key.endswith(("_FILE", "_BASE_URL"))
                and endpoint.hostname and endpoint.username is None and not endpoint.query
                and not endpoint.fragment and (endpoint.scheme == "https"
                    or endpoint.scheme == "http" and endpoint.hostname == "127.0.0.1" and endpoint.port)
                and path == path.resolve(strict=True) and stat.S_ISREG(info.st_mode)
                and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) in (0o400, 0o600)
                and info.st_nlink == 1 and 0 < info.st_size <= 8193, "invalid provider binding")
        providers[key + "_BASE_URL"] = url
        providers[key + "_FILE"] = keyfile
    if args.egress:
        path = args.egress
        require(path.resolve(strict=True) == path and path.is_file() and not path.stat().st_mode & 0o077
                and path.stat().st_uid == os.geteuid(), "invalid egress policy")
        providers["FS_EGRESS_FILE"] = str(path)
    worker = dict(apiVersion="forge.spirits/v1",
                  worker=dict(id=args.worker, dataDir="../state/data", maxContractors=args.slots,
                              initiallyPaused=args.paused),
                  tasks=dict(driver="sqlite", path="tasks.db"), history=dict(driver="sqlite", path="history.db"),
                  artifacts=dict(driver="local", directory="artifacts"), modules=[],
                  backend=dict(grpc=f"127.0.0.1:{args.grpc}",
                               events=f"wss://127.0.0.1:{args.events}/internal/worker/v1/events",
                               caFile="ca.pem", certFile="worker.pem", keyRef="file:" + str(root / "config/worker.key")))
    commands = root / "current/bin"
    repos = dict(hosts=["github.com"], aliases=aliases, harness=str(commands / "forge-harness"),
                 verify=str(commands / "forge-verify"), analytics=str(root / "state/stats.db"),
                 summary=str(root / "state/analytics.json"),
                 environments=[dict(id="linux", name="Linux · OpenCode", binary=executable(args.opencode),
                                    instructions=str(root / "current/worker/skills/contractor/SKILL.md"),
                                    envAllow=sorted(providers), routes=args.route,
                                    checks=checks + list(suites), suites=suites)])
    return {"group.json": dict(panelPort=args.panel, projects=True), "worker.yaml": worker,
            "repositories.json": repos, "providers.json": providers}


def certificates(out):
    # The signing key is needed only during initialization. No CA or service
    # key is shared between installations or included in the release payload.
    with tempfile.TemporaryDirectory(dir=out) as work:
        def run(*args):
            subprocess.run(["openssl", *args], cwd=work, check=True, capture_output=True, timeout=30)
        run("req", "-x509", "-newkey", "rsa:3072", "-nodes", "-days", "366", "-subj", "/CN=Forge-Spirits",
            "-keyout", "ca.key", "-out", "ca.pem")
        for role, ext in (("server", "serverAuth\nsubjectAltName=IP:127.0.0.1"), ("worker", "clientAuth")):
            run("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=" + role,
                "-keyout", role + ".key", "-out", role + ".csr")
            (Path(work) / "ext").write_text("basicConstraints=critical,CA:FALSE\nextendedKeyUsage=" + ext + "\n")
            run("x509", "-req", "-in", role + ".csr", "-days", "365", "-CA", "ca.pem",
                "-CAkey", "ca.key", "-CAcreateserial", "-extfile", "ext", "-out", role + ".pem")
            run("verify", "-purpose", "sslserver" if role == "server" else "sslclient",
                "-CAfile", "ca.pem", role + ".pem")
        for name in ("ca.pem", "worker.key", "worker.pem", "server.key", "server.pem"):
            (Path(work) / name).rename(out / name)
            (out / name).chmod(0o600)


def initialize(args):
    root = args.root
    require(sys.platform == "linux" and os.geteuid() != 0, "use an unprivileged Linux account")
    require(root.resolve(strict=True) == root and root.is_dir() and root.stat().st_uid == os.geteuid()
            and stat.S_IMODE(root.stat().st_mode) == 0o700 and len(os.fsencode(root)) <= 64
            and {p.name for p in root.iterdir()} == {"releases"}, "expected new private root with only releases")
    require(re.fullmatch("[0-9a-f]{40}", args.source) and re.fullmatch("[0-9a-f]{64}", args.manifest_sha256),
            "expected verified source and manifest digest")
    slot = root / "releases" / f"forge-spirits-preview-{args.source}-linux-amd64"
    here = Path(__file__).resolve().parent
    verify = runpy.run_path(str(here / "verify-preview.py"))["verify"]
    verify(slot, args.source, args.manifest_sha256)
    require((slot / "worker/skills/contractor/SKILL.md").is_file(), "missing Contractor instructions")
    cfg = parameters(args)
    nats = executable(args.nats)
    config = root / "config"
    config.mkdir(mode=0o700)
    for name, value in cfg.items():
        (config / name).write_text(json.dumps(value, indent=2) + "\n")
    certificates(config)
    subprocess.run([sys.executable, "-IB", here / "group.py", root, "init", "--nats", nats,
                    "--source", args.source, "--manifest-sha256", args.manifest_sha256], check=True)
    print("Initialized", root, "with an empty project registry. No services started.")


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("root", type=Path)
    p.add_argument("--source", required=True)
    p.add_argument("--manifest-sha256", required=True)
    p.add_argument("--worker", required=True)
    p.add_argument("--nats", type=Path, required=True)
    p.add_argument("--opencode", type=Path, required=True)
    p.add_argument("--route", action="append", required=True)
    p.add_argument("--suite", action="append", nargs=2, default=[], metavar=("NAME", "TEST_PATH"))
    p.add_argument("--mirror", action="append", nargs=2, default=[], metavar=("NAME", "PATH"))
    p.add_argument("--provider", action="append", nargs=3, default=[], metavar=("ENV", "URL", "KEYFILE"))
    p.add_argument("--egress", type=Path)
    p.add_argument("--slots", type=int, default=1)
    p.add_argument("--paused", action="store_true")
    for option, port in (("panel", 19090), ("grpc", 19101), ("events", 19102)):
        p.add_argument("--" + option, type=int, default=port)
    return p


if __name__ == "__main__":
    os.umask(0o077)
    cli = parser()
    try:
        initialize(cli.parse_args())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        cli.exit(1, f"initialization stopped: {error}\n")
