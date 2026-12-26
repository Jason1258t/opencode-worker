"""Collect shipped Go module provenance and notices from an unpacked build tree."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import stat
import subprocess

ROOT = Path(__file__).resolve().parents[1]
PROGRAMS = runpy.run_path(str(ROOT / "deploy/linux/verify-preview.py"))["PROGRAMS"]
NOTICE = re.compile(r"(licen[cs]e|copying|unlicense|notice|copyright|patents)(?:[-.][a-z0-9.-]+)?", re.I)
PRIMARY = re.compile(r"(licen[cs]e|copying|unlicense)(?:\.(?:txt|md))?", re.I)
FONTS = {"@fontsource-variable/manrope": "manrope", "@fontsource/ibm-plex-mono": "ibm-plex-mono"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def go(*args):
    return subprocess.check_output(["go", *args], text=True, timeout=60).strip()


def regular(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= 2**20,
            "expected one nonempty regular notice or metadata file")
    return path.read_bytes()


def notices(root, out, *, recursive=True, font=None, toolchain=False):
    """Include nested notices conservatively. Only named text files are eligible."""
    require(root.resolve(strict=True) == root and root.is_dir(), "unexpected dependency path")
    files = list(root.iterdir())
    if toolchain:
        # Homebrew keeps the Go distribution license next to libexec.
        if root.name == "libexec" and not (root / "LICENSE").exists():
            files.append(root.parent / "LICENSE")
        files.extend((root / "src/vendor").rglob("*"))
    elif recursive:
        files = list(root.rglob("*"))
    entries = []
    primary = False
    for path in sorted(files):
        if not NOTICE.fullmatch(path.name):
            continue
        if path.is_dir() and not path.is_symlink():
            continue
        name = path.relative_to(root).as_posix() if path.is_relative_to(root) else path.name
        require(path.resolve(strict=True) == path, "linked notice")
        raw = regular(path)
        require(raw.strip() and b"\0" not in raw and b"PRIVATE KEY-----" not in raw, "invalid notice")
        digest = hashlib.sha256(raw).hexdigest()
        main = bool(PRIMARY.fullmatch(name))
        primary |= main
        filename = font if font and main else digest + ".txt"
        dest = out / filename
        if dest.exists():
            require(regular(dest) == raw, "conflicting notice")
        else:
            dest.write_bytes(raw)
        entries.append(dict(source=name, file="licenses/" + filename, sha256=digest))
    require(primary, "missing top-level license for " + root.name)
    return entries


def frontend(root, out):
    lock = json.loads(regular(root / "package-lock.json"))
    require(lock["lockfileVersion"] == 3, "unsupported npm lockfile")
    packages = []
    for location, item in sorted(lock["packages"].items()):
        if not location or item.get("dev"):
            continue
        require(re.fullmatch(r"node_modules/(?:@[\w.-]+/)?[\w.-]+(?:/node_modules/(?:@[\w.-]+/)?[\w.-]+)*", location)
                and not ({"..", ".", ""} & set(location.split("/"))), "unexpected npm location")
        name = location.split("node_modules/")[-1]
        directory = root / location
        require(directory.resolve(strict=True) == directory, "linked npm package")
        installed = json.loads(regular(directory / "package.json"))
        require(re.fullmatch(r"[a-zA-Z0-9._+-]+", item["version"])
                and re.fullmatch(r"[a-zA-Z0-9.()+ -]+", item["license"])
                and installed["name"] == name and installed["version"] == item["version"]
                and installed["license"] == item["license"], "npm package differs from lock: " + name)
        require(re.fullmatch(r"sha512-[A-Za-z0-9+/]+={0,2}", item["integrity"]), "invalid npm checksum")
        packages.append(dict(name=name, version=item["version"], integrity=item["integrity"],
                             declaredLicense=item["license"], location=location,
                             notices=notices(directory, out, recursive=False, font=FONTS.get(name))))
    require(set(FONTS) <= {pkg["name"] for pkg in packages}, "missing bundled font")
    return packages


def module_path(cache, name, version):
    require(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9._~-]*(/[a-zA-Z0-9_][a-zA-Z0-9._~-]*)*", name)
            and re.fullmatch(r"v[0-9][a-zA-Z0-9.+-]*", version), "invalid module path")
    return cache / re.sub("[A-Z]", lambda m: "!" + m[0].lower(), name + "@" + version)


def programs(bundle, build, out):
    cache = Path(go("env", "GOMODCACHE")).resolve(strict=True)
    require({"bin/" + f.name for f in (bundle / "bin").iterdir()} == set(PROGRAMS), "unexpected commands")
    modules = {}
    commands = []
    for program, pkg in sorted(PROGRAMS.items()):
        binary = bundle / program
        require(stat.S_ISREG(binary.lstat().st_mode), "invalid command")
        info = json.loads(go("version", "-m", "-json", str(binary)))
        settings = {s["Key"]: s["Value"] for s in info["Settings"]}
        require(info["GoVersion"] == build["go"] and info["Path"] == pkg
                and info["Main"]["Path"] == pkg.split("/cmd/")[0]
                and settings["GOOS"] + "-" + settings["GOARCH"] == build["target"]
                and settings["CGO_ENABLED"] == "0" and settings["-trimpath"] == "true",
                "wrong command or platform: " + program)
        local = []
        for dep in info.get("Deps", []):
            name, version = dep["Path"], dep["Version"]
            if name.startswith("forge.local/"):
                require(re.fullmatch(r"forge\.local/[a-z]+", name)
                        and dep["Replace"]["Path"] == "../" + name.split("/")[1],
                        "unexpected internal module")
                local.append(name)
                continue
            require("Replace" not in dep and re.fullmatch(r"h1:[A-Za-z0-9+/]+=*", dep["Sum"]),
                    "unresolved external module")
            key = name, version
            if key not in modules:
                root = module_path(cache, name, version)
                modules[key] = dict(name=name, version=version, checksum=dep["Sum"], programs=[],
                                    notices=notices(root, out))
            require(modules[key]["checksum"] == dep["Sum"], "inconsistent dependency checksum")
            modules[key]["programs"].append(program)
        commands.append(dict(file=program, package=pkg, internalModules=sorted(local)))
    return commands, [modules[key] for key in sorted(modules)]


def inventory(bundle):
    build = dict(line.split("=", 1) for line in (bundle / "BUILD").read_text().splitlines())
    require(all(re.fullmatch("[0-9a-f]{40}", build[key]) for key in ("source", "tree")), "invalid Git pin")
    require(build["go"] == go("env", "GOVERSION"), "different Go toolchain")
    require(build["target"] in ("linux-amd64", "darwin-arm64"), "unsupported target")
    out = bundle / "licenses"
    out.mkdir()
    commands, modules = programs(bundle, build, out)
    data = dict(version=1, source=build["source"], tree=build["tree"], target=build["target"],
                programs=commands, goModules=modules,
                goRuntime=dict(version=build["go"], notices=notices(
                    Path(go("env", "GOROOT")).resolve(strict=True), out, toolchain=True)),
                npmNonDevLock=frontend(ROOT / "frontend", out))
    with (bundle / "DEPENDENCIES.json").open("x", encoding="utf-8") as f:
        json.dump(data, f, sort_keys=True, indent=2)
        f.write("\n")
    print(f"Inventory: {len(commands)} commands, {len(modules)} external Go module versions, "
          f"{len(data['npmNonDevLock'])} npm lock entries")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("bundle", type=Path)
    try:
        inventory(cli.parse_args().bundle)
    except (OSError, KeyError, ValueError, subprocess.SubprocessError) as error:
        cli.exit(1, f"invalid dependency inventory: {error}\n")
