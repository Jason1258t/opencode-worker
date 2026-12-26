"""Audit one verified Forge Spirits preview and its committed frontend lock."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess as sp
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PROGRAMS = runpy.run_path(str(ROOT / "deploy/linux/verify-preview.py"))["PROGRAMS"]
SCANNER = "v1.11.0"
DATABASE = "https://vuln.go.dev"
REGISTRY = "https://registry.npmjs.org/"
ERRORS = (OSError, sp.SubprocessError, ValueError, TypeError, KeyError, AttributeError, IndexError)


def require(ok):
    if not ok:
        raise ValueError("invalid input or incomplete scan")


def regular(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    return path.read_bytes()


def stage(bundle, pin, work):
    manifest = regular(bundle / "SHA256SUMS")
    require(sha256(manifest).hexdigest() == pin)
    hashes = {}
    for line in manifest.decode().splitlines():
        digest, name = line.split("  ./", 1)
        require(re.fullmatch("[0-9a-f]{64}", digest) and name not in hashes)
        hashes[name] = digest
    require(stat.S_ISDIR((bundle / "bin").lstat().st_mode))
    require({f"bin/{p.name}" for p in (bundle / "bin").iterdir()} ==
            {p for p in hashes if p.startswith("bin/")} == PROGRAMS.keys())
    # Scan exactly the authenticated bytes. Do not execute code from the bundle.
    (work / "bin").mkdir()
    for name in ["BUILD", *PROGRAMS]:
        raw = regular(bundle / name)
        require(sha256(raw).hexdigest() == hashes[name])
        (work / name).write_bytes(raw)
    build = dict(line.split("=", 1) for line in (work / "BUILD").read_text().splitlines())
    require(all(re.fullmatch("[0-9a-f]{40}", build[k]) for k in ("source", "tree")))
    require(build["target"] in ("linux-amd64", "darwin-arm64") and re.fullmatch(r"go1\.\d+\.\d+", build["go"]))
    return build


def command(work, args, codes=(0,)):
    # No operator credentials, proxies, Go toolchain downloads or user npmrc.
    env = dict(PATH=os.environ["PATH"], HOME=str(work), TMPDIR=str(work), GOMAXPROCS="2",
               GOTOOLCHAIN="local", GOPROXY="off", GIT_NO_LAZY_FETCH="1", GIT_NO_REPLACE_OBJECTS="1",
               GIT_ALLOW_PROTOCOL="", GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0",
               NPM_CONFIG_UPDATE_NOTIFIER="false",
               NPM_CONFIG_USERCONFIG=str(work / "user.npmrc"), NPM_CONFIG_GLOBALCONFIG=str(work / "global.npmrc"))
    result = sp.run(args, cwd=work, env=env, stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.DEVNULL, timeout=180)
    require(result.returncode in codes)
    return result


def frontend(work, build):
    source = build["source"]
    git = ["git", "-C", str(ROOT)]
    require(command(work, git + ["rev-parse", "--verify", source + "^{tree}"]).stdout.decode().strip() == build["tree"])
    for filename in ("package.json", "package-lock.json"):
        raw = command(work, git + ["cat-file", "blob", source + ":frontend/" + filename]).stdout
        (work / filename).write_bytes(raw)
    package = json.loads((work / "package.json").read_bytes())
    lock = json.loads(raw)
    entries = lock["packages"]
    require(lock["lockfileVersion"] == 3 and len(entries) > 1)
    for k in ("name", "version", "dependencies", "devDependencies"):
        require(package[k] == entries[""][k])
    # Permit the public registry lock format used by this project, never a
    # local link, Git URL, private registry, alias or authenticated tarball URL.
    names = set()
    for path, entry in entries.items():
        if not path:
            continue
        name = path.split("node_modules/")[-1]
        version = entry["version"]
        require(path.startswith("node_modules/") and re.fullmatch(r"(@[\w.-]+/)?[\w.-]+", name)
                and re.fullmatch(r"\d+\.\d+\.\d+[-+.\w]*", version) and not entry.get("link")
                and entry.get("name", name) == name and entry["integrity"].startswith("sha512-")
                and entry["resolved"] == f"{REGISTRY}{name}/-/{name.split('/')[-1]}-{version}.tgz")
        names.add(name)
    return dict(lockSHA256=sha256(raw).hexdigest(), dependencies=len(entries) - 1), names


def audit(work, expected, names):
    proc = command(work, ["npm", "audit", "--json", "--package-lock-only", "--ignore-scripts",
                          "--include=dev", "--include=optional", "--include=peer", "--audit-level=info",
                          "--fetch-retries=0", "--registry=" + REGISTRY], codes=(0, 1))
    result = json.loads(proc.stdout)
    require(result["auditReportVersion"] == 2 and "error" not in result and "message" not in result)
    meta = result["metadata"]
    vulns = result["vulnerabilities"]
    require(meta["dependencies"]["total"] == expected and vulns.keys() <= names)
    counts = meta["vulnerabilities"]
    require(counts["total"] == len(vulns) and (proc.returncode == 0 or vulns))
    severities = ("info", "low", "moderate", "high", "critical")
    require(all(v["severity"] in severities for v in vulns.values()))
    for severity in severities:
        require(counts[severity] == sum(v["severity"] == severity for v in vulns.values()))
    return {name: v["severity"] for name, v in vulns.items()}


def messages(raw):
    # govulncheck emits a sequence of multiline JSON objects, not JSON lines.
    decoder = json.JSONDecoder()
    text = raw.decode()
    offset = 0
    while offset < len(text):
        if text[offset].isspace():
            offset += 1
            continue
        obj, offset = decoder.raw_decode(text, offset)
        require(isinstance(obj, dict) and len(obj) == 1)
        yield next(iter(obj.items()))


def scan(work, scanner, program, go):
    raw = command(work, [scanner, "-mode=binary", "-format=json", "-scan=symbol",
                         "-db=" + DATABASE, str(work / program)]).stdout
    updated = None
    sbom = checked = False
    findings = {}
    for tag, item in messages(raw):
        if tag == "config":
            require(not updated and item["scanner_name"] == "govulncheck" and item["scanner_version"] == SCANNER
                    and item["db"] == DATABASE and item["protocol_version"] == "v1.0.0"
                    and item["scan_level"] == "symbol" and item["scan_mode"] == "binary")
            updated = item["db_last_modified"]
            require(re.fullmatch(r"[0-9T:.+-]+Z", updated))
            datetime.fromisoformat(updated[:-1])
        elif tag == "SBOM":
            require(not sbom and item["go_version"] == go and item["roots"] == [PROGRAMS[program].split("/cmd/")[0]]
                    and {"path": "stdlib", "version": go} in item["modules"])
            sbom = True
        elif tag == "progress":
            require(not item["message"].startswith("warning:"))
            checked |= item["message"] == "Checking the binary against the vulnerabilities..."
        elif tag == "finding":
            # JSON mode can return 0 even with findings. Collapse repeated
            # traces and retain the strongest match for each advisory.
            osv = item["osv"]
            require(re.fullmatch(r"GO-\d{4}-\d+", osv))
            frame, = item["trace"]
            require(frame["module"])
            level = 2 if frame.get("function") else 1 if frame.get("package") else 0
            findings[osv] = max(level, findings.get(osv, 0))
        else:
            require(tag == "osv")  # Raw database entries precede version filtering.
    require(updated and sbom and checked)
    return dict(dbModified=updated, findings={k: ("module", "package", "symbol")[v] for k, v in findings.items()})


def check(args, report, work):
    report["stage"] = "bundle"
    build = stage(args.bundle, args.manifest_sha256, work)
    report.update(build={k: build[k] for k in ("source", "tree", "target", "go")}, manifest=args.manifest_sha256)
    report["stage"] = "frontend lock"
    report["npm"], names = frontend(work, build)
    report["stage"] = "tools"
    require(args.govulncheck.is_absolute())
    tool = json.loads(command(work, ["go", "version", "-m", "-json", args.govulncheck]).stdout)
    require(tool["Path"] == "golang.org/x/vuln/cmd/govulncheck" and tool["Main"]["Version"] == SCANNER)
    version = command(work, ["npm", "--version"]).stdout.decode().strip()
    require(re.fullmatch(r"11\.\d+\.\d+", version))
    report["npm"].update(version=version, registry=REGISTRY)
    report.update(govulncheck=SCANNER, database=DATABASE, programs={})
    report["stage"] = "scan"
    errors = []
    for program in sorted(PROGRAMS):
        try:
            report["programs"][program] = scan(work, args.govulncheck, program, build["go"])
        except ERRORS:
            errors.append(program)
    try:
        report["npm"]["findings"] = audit(work, report["npm"]["dependencies"], names)
    except ERRORS:
        errors.append("npm")
    if errors:
        report["incomplete"] = errors
        return 2
    del report["stage"]
    return int(bool(report["npm"]["findings"]) or any(p["findings"] for p in report["programs"].values()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--manifest-sha256", required=True)
    parser.add_argument("--govulncheck", type=Path, required=True)
    args = parser.parse_args()
    report = dict(started=datetime.now(timezone.utc).isoformat())
    try:
        with tempfile.TemporaryDirectory() as tmp:
            code = check(args, report, Path(tmp).resolve())
    except ERRORS:
        code = 2
    report["status"] = ("clean", "findings", "incomplete")[code]
    print(json.dumps(report, sort_keys=True, indent=2))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
