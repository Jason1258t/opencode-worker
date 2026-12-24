#!/usr/bin/env python3
"""Root-only bounded Java acceptance tool; does not launch a model or deliver Git.

Inputs are an independently prepared, root-owned immutable source/JDK tree and
an exact signed/pinned request. This entry point is NOT wired into live admission.
"""
import argparse
import hashlib
import json
import os
import pwd
import grp
import pathlib
import re
import selectors
import stat
import subprocess
import tempfile
import time
import uuid

P = pathlib.Path
FILE_MAX = 64 * 1024
TOTAL_MAX = 192 * 1024
DOC_MAX = 512 * 1024
OUTPUT_MAX = 1024 * 1024
SHA = re.compile(r"[a-f0-9]{64}\Z")
COMMIT = re.compile(r"[a-f0-9]{40}\Z")
SLUG = re.compile(r"[a-z][a-z0-9-]{0,40}\Z")
JAVA = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\Z")


def require(value, reason):
    if not value:
        raise ValueError(f"Addon Java check held: {reason}")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def exact(value, fields):
    return type(value) is dict and set(value) == set(fields.split())


def relative(text):
    return (isinstance(text, str) and 0 < len(text) <= 240 and not text.startswith("/")
            and "\\" not in text and all(32 <= ord(ch) != 127 for ch in text)
            and all(part not in ("", ".", "..", ".git") for part in text.split("/")))


def java_source(file, addon):
    return (relative(file) and file.startswith(addon + "/src/main/java/")
            and re.fullmatch(r"(?:[A-Za-z0-9_$.-]+/)*[A-Za-z0-9_$]+\.java", file) is not None)


def sorted_unique(values, limit):
    return isinstance(values, list) and 1 <= len(values) <= limit and all(isinstance(v, str) for v in values) and values == sorted(set(values))


def file_sha(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def immutable_file(path, uid):
    s = path.lstat()
    require(path.resolve() == path and stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_uid == uid and not s.st_mode & 0o222, "unsafe immutable file")
    return s


def immutable_tree(root, uid):
    require(root.resolve() == root and root.is_dir(), "input root")
    for folder, dirs, names in os.walk(root, followlinks=False):
        path = P(folder)
        s = path.lstat()
        require(path.resolve() == path and stat.S_ISDIR(s.st_mode) and s.st_uid == uid and not s.st_mode & 0o022, "unsafe input directory")
        for name in dirs:
            child = path / name
            require(not child.is_symlink(), "directory symlink")
        for name in names:
            child = path / name
            st = immutable_file(child, uid)
            yield str(child.relative_to(root)), st


def load_json(path, expected, uid, limit):
    st = immutable_file(path, uid)
    require(st.st_size <= limit, "JSON size")
    raw = path.read_bytes()
    require(SHA.fullmatch(expected) and sha(raw) == expected, "JSON hash")
    return json.loads(raw)


def validate_contract(root, manifest, request, uid=0):
    require(exact(manifest, "schema repository sourceCommit jdkVersion entries recipes") and manifest["schema"] == 1
            and manifest["repository"] == "Jason1258t/tfc-addons" and COMMIT.fullmatch(manifest["sourceCommit"])
            and isinstance(manifest["jdkVersion"], str) and re.fullmatch(r"21(?:\.[0-9]+){0,3}(?:\+[0-9]+)?", manifest["jdkVersion"]), "manifest identity")
    require(exact(request, "schema profile repository sourceCommit recipeId runnerUid runnerGid artifact") and request["schema"] == 1
            and request["profile"] == "bounded-addon-java-v1" and request["repository"] == manifest["repository"]
            and request["sourceCommit"] == manifest["sourceCommit"] and SLUG.fullmatch(request["recipeId"])
            and type(request["runnerUid"]) is int and 100 <= request["runnerUid"] < 65534
            and type(request["runnerGid"]) is int and 100 <= request["runnerGid"] < 65534, "request identity")
    entries = manifest["entries"]
    require(isinstance(entries, list) and 1 <= len(entries) <= 50000, "entry count")
    allowed = {}
    total = 0
    for item in entries:
        require(exact(item, "path bytes sha256") and relative(item["path"]) and item["path"].startswith(("jdk/", "source/"))
                and type(item["bytes"]) is int and 0 <= item["bytes"] <= 512 * 1024 * 1024 and SHA.fullmatch(item["sha256"])
                and item["path"] not in allowed, "entry identity")
        allowed[item["path"]] = item
        total += item["bytes"]
    require(list(allowed) == sorted(allowed) and total <= 2 * 1024**3, "manifest sort or size")
    actual = set()
    for rel, st in immutable_tree(root, uid):
        require(rel in allowed and st.st_size == allowed[rel]["bytes"] and file_sha(root / rel) == allowed[rel]["sha256"], "tree digest mismatch")
        actual.add(rel)
    require(actual == set(allowed), "manifest missing input")
    for binary in ("jdk/bin/java", "jdk/bin/javac", "jdk/release"):
        require(binary in allowed, "JDK input missing")
    for binary in ("jdk/bin/java", "jdk/bin/javac"):
        require((root / binary).stat().st_mode & 0o111, "JDK executable bit")
    release = (root / "jdk/release").read_text()
    require(f'JAVA_VERSION="{manifest["jdkVersion"]}"' in release, "JDK version")
    recipes = manifest["recipes"]
    require(isinstance(recipes, list) and 1 <= len(recipes) <= 32, "recipe count")
    ids = set()
    recipe = None
    for candidate in recipes:
        require(exact(candidate, "id addon files editable fixture fixtureClass expectedStdout") and SLUG.fullmatch(candidate["id"])
                and candidate["id"] not in ids and SLUG.fullmatch(candidate["addon"]), "recipe identity")
        ids.add(candidate["id"])
        addon = candidate["addon"]
        require(addon.endswith("-mod") and sorted_unique(candidate["files"], 128) and sorted_unique(candidate["editable"], 6)
                and all(java_source(f, addon) and "source/" + f in allowed for f in candidate["files"])
                and set(candidate["editable"]) <= set(candidate["files"]), "source recipe")
        require(relative(candidate["fixture"]) and candidate["fixture"].startswith(addon + "/test/fixtures/acceptance/")
                and candidate["fixture"].endswith(".java") and "source/" + candidate["fixture"] in allowed
                and JAVA.fullmatch(candidate["fixtureClass"]) and isinstance(candidate["expectedStdout"], str)
                and 0 < len(candidate["expectedStdout"].encode()) <= 512, "fixture recipe")
        if candidate["id"] == request["recipeId"]:
            recipe = candidate
    require(recipe is not None, "recipe unapproved")
    artifact = request["artifact"]
    require(exact(artifact, "sourceCommit changes") and artifact["sourceCommit"] == request["sourceCommit"] and isinstance(artifact["changes"], list)
            and 1 <= len(artifact["changes"]) <= 6 and len(canonical(artifact)) <= DOC_MAX, "artifact shape")
    changed = set()
    size = 0
    for change in artifact["changes"]:
        require(exact(change, "file before after content") and change["file"] in recipe["editable"] and change["file"] not in changed
                and SHA.fullmatch(change["before"]) and SHA.fullmatch(change["after"]) and change["before"] != change["after"]
                and isinstance(change["content"], str), "artifact file")
        data = change["content"].encode("utf-8")
        size += len(data)
        require(len(data) <= FILE_MAX and size <= TOTAL_MAX and sha(data) == change["after"]
                and allowed["source/" + change["file"]]["sha256"] == change["before"], "artifact hash/size")
        changed.add(change["file"])
    return recipe


def dedicated_account(uid, gid):
    user = pwd.getpwuid(uid)
    require(user.pw_name.startswith("ocw-addon-") and user.pw_gid == gid
            and user.pw_shell in ("/usr/sbin/nologin", "/sbin/nologin", "/bin/false")
            and set(os.getgrouplist(user.pw_name, gid)) == {gid}, "checker account not dedicated")


def no_processes(uid):
    for entry in P("/proc").iterdir():
        if entry.name.isdigit():
            try:
                status = (entry / "status").read_text()
                match = re.search(r"^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$", status, re.M)
                require(match is None or uid not in map(int, match.groups()), "checker UID already active")
            except (FileNotFoundError, ProcessLookupError):
                pass


def run_unit(command, cwd, uid, gid, write=None):
    """Fixed Linux systemd recipe, bounded capture and no network/credentials."""
    dedicated_account(uid, gid)
    no_processes(uid)
    unit = "ocw-addon-check-" + uuid.uuid4().hex
    props = [f"User={uid}", f"Group={gid}", "NoNewPrivileges=yes", "PrivateNetwork=yes", "PrivateTmp=yes",
             "PrivateDevices=yes", "ProtectSystem=strict", "ProtectHome=yes", "ProtectKernelTunables=yes",
             "ProtectKernelModules=yes", "ProtectControlGroups=yes", "RestrictSUIDSGID=yes", "RestrictNamespaces=yes",
             "RestrictAddressFamilies=AF_UNIX", "CapabilityBoundingSet=", "UMask=0077", "TasksMax=64", "MemoryMax=1G",
             "CPUQuota=200%", "RuntimeMaxSec=45", "LimitFSIZE=16777216", "LimitNOFILE=128",
             "InaccessiblePaths=-/var/lib/ocworker -/var/lib/ocw-supervised -/etc/ocw -/etc/ocw-direct"]
    if write:
        props.append("ReadWritePaths=" + str(write))
    argv = ["/usr/bin/systemd-run", "--wait", "--pipe", "--collect", "--quiet", "--unit=" + unit,
            "--working-directory=" + str(cwd), *["--property=" + p for p in props], "/usr/bin/env", "-i", "PATH=/usr/bin:/bin",
            "HOME=/nonexistent", "LANG=C.UTF-8", "LC_ALL=C.UTF-8", *map(str, command)]
    proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    output = {"stdout": bytearray(), "stderr": bytearray()}
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ, "stdout")
            selector.register(proc.stderr, selectors.EVENT_READ, "stderr")
            deadline = time.monotonic() + 55
            while selector.get_map():
                require(time.monotonic() < deadline, "checker timeout")
                for key, _ in selector.select(0.25):
                    block = os.read(key.fd, 65536)
                    if not block:
                        selector.unregister(key.fileobj)
                        continue
                    output[key.data].extend(block)
                    require(sum(map(len, output.values())) <= OUTPUT_MAX, "checker output limit")
        require(proc.wait(timeout=5) == 0, "checker returned nonzero: " + sha(output["stderr"]))
    finally:
        if proc.poll() is None:
            subprocess.run(["/usr/bin/systemctl", "stop", unit], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
            proc.kill()
            proc.wait(timeout=5)
        no_processes(uid)
    return bytes(output["stdout"]), bytes(output["stderr"])


def execute(root, manifest, request, recipe, receipt_dir):
    uid, gid = request["runnerUid"], request["runnerGid"]
    dedicated_account(uid, gid)
    no_processes(uid)
    with tempfile.TemporaryDirectory(prefix="addon-check-", dir=receipt_dir) as tmp:
        scratch = P(tmp)
        os.chmod(scratch, 0o755)
        source = scratch / "source"
        source.mkdir(mode=0o755)
        os.chmod(source, 0o755)
        changes = {c["file"]: c["content"].encode() for c in request["artifact"]["changes"]}
        inputs = recipe["files"] + [recipe["fixture"]]
        for f in inputs:
            dest = source / f
            dest.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
            for parent in dest.parents:
                if parent == source:
                    break
                os.chmod(parent, 0o755)
            data = changes[f] if f in changes else (root / "source" / f).read_bytes()
            dest.write_bytes(data)
            os.chmod(dest, 0o444)
        classes = scratch / "classes"
        classes.mkdir(mode=0o700)
        os.chown(classes, uid, gid)
        java = root / "jdk/bin/java"
        javac = root / "jdk/bin/javac"
        compile_out, compile_err = run_unit([javac, "-J-Xmx512m", "--release", "21", "-proc:none", "-encoding", "UTF-8", "-d", classes,
                                             *[source / f for f in inputs]], scratch, uid, gid, classes)
        # Compiler output is frozen before loading any candidate class. No test-time writes to classes/source.
        compiled = 0
        class_bytes = 0
        for folder, dirs, files in os.walk(classes, followlinks=False):
            path = P(folder)
            require(not path.is_symlink() and path.stat().st_uid == uid, "class directory custody")
            require(all(not (path / name).is_symlink() for name in dirs), "class directory symlink")
            for name in files:
                f = path / name
                st = f.lstat()
                require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == uid and f.suffix == ".class", "class custody")
                compiled += 1
                class_bytes += st.st_size
                require(compiled <= 4096 and st.st_size <= 16 * 1024 * 1024 and class_bytes <= 128 * 1024 * 1024, "compiled classes bound")
                os.chown(f, 0, 0)
                os.chmod(f, 0o444)
            os.chown(path, 0, 0)
            os.chmod(path, 0o555)
        require(compiled > 0, "no compiled classes")
        try:
            test_out, test_err = run_unit([java, "-Xmx512m", "-cp", classes, recipe["fixtureClass"]], scratch, uid, gid)
        except ValueError as exc:
            raise ValueError("objective fixture failed after compilation") from exc
        require(test_out == recipe["expectedStdout"].encode() and not test_err, "objective fixture result")
        # Artifacts and source were read-only throughout; confirm exact candidate/fixture bytes.
        for f in inputs:
            expected = changes[f] if f in changes else (root / "source" / f).read_bytes()
            require((source / f).read_bytes() == expected, "source changed")
        return {"schema": 1, "kind": "bounded-addon-java-check-v1", "repository": request["repository"],
                "sourceCommit": request["sourceCommit"], "recipeId": recipe["id"], "artifactSha256": sha(canonical(request["artifact"])),
                "jdkVersion": manifest["jdkVersion"], "compilePassed": True, "fixturePassed": True,
                "compileOutputSha256": sha(compile_out + compile_err), "fixtureOutputSha256": sha(test_out),
                "gameAcceptance": False, "gitDelivered": False}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("preflight", "run"))
    parser.add_argument("--input", type=P, required=True)
    parser.add_argument("--manifest", type=P, required=True)
    parser.add_argument("--manifest-sha", required=True)
    parser.add_argument("--request", type=P, required=True)
    parser.add_argument("--request-sha", required=True)
    args = parser.parse_args()
    require(os.geteuid() == 0 and os.uname().sysname == "Linux", "root Linux only")
    require(args.input.parent == P("/var/lib/ocw-addon-inputs") and SHA.fullmatch(args.input.name), "protected input path")
    for parent in (args.input.parent, args.input.parent.parent, args.input.parent.parent.parent):
        s = parent.lstat()
        require(parent.resolve() == parent and stat.S_ISDIR(s.st_mode) and s.st_uid == 0 and not s.st_mode & 0o022, "protected path custody")
    for p in (args.manifest, args.request):
        require(p.parent == args.input.parent and p.resolve() == p, "protected document path")
    manifest = load_json(args.manifest, args.manifest_sha, 0, 16 * 1024 * 1024)
    request = load_json(args.request, args.request_sha, 0, DOC_MAX)
    require(args.input.name == args.manifest_sha, "input identity")
    recipe = validate_contract(args.input, manifest, request)
    if args.mode == "preflight":
        result = {"schema": 1, "kind": "bounded-addon-java-preflight-v1", "recipeId": recipe["id"], "executed": False}
    else:
        receipts = P("/var/lib/ocw-addon-checks")
        st = receipts.lstat()
        require(receipts.resolve() == receipts and stat.S_ISDIR(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022 and st.st_mode & 0o001, "protected receipt root")
        result = execute(args.input, manifest, request, recipe, receipts)
    print(json.dumps({**result, "manifestSha256": args.manifest_sha, "requestSha256": args.request_sha}, sort_keys=True))


if __name__ == "__main__":
    main()
