#!/usr/bin/env python3
"""Disposable CI Linux/systemd only: real JDK21, actual independent addon fixture."""
import hashlib
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile

P = pathlib.Path
assert os.geteuid() == 0 and len(sys.argv) == 3
jdk, repo = map(lambda x: P(x).resolve(), sys.argv[1:])
source_commit = "a35c9b343f644e996df161c813006519bc577efe"
assert subprocess.check_output(["git", "-c", "safe.directory=" + str(repo), "-C", str(repo), "rev-parse", "HEAD"]).decode().strip() == source_commit
base = P("/var/lib/ocw-addon-inputs")
checks = P("/var/lib/ocw-addon-checks")
assert not base.exists() and not checks.exists(), "CI-only fresh disposable system"
base.mkdir(mode=0o755)
checks.mkdir(mode=0o711)
uid = gid = 65021
user = "ocw-addon-ci"
subprocess.run(["groupadd", "--gid", str(gid), user], check=True)
subprocess.run(["useradd", "--uid", str(uid), "--gid", str(gid), "--no-create-home", "--home-dir", "/nonexistent", "--shell", "/usr/sbin/nologin", user], check=True)
sha = lambda b: hashlib.sha256(b).hexdigest()
raw = lambda obj: json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
addon = "ee-extras-mod"
lang = addon + "/src/main/java/ee/extras/pcb/lang/"
file = lang + "Lexer.java"
fixture = addon + "/test/fixtures/acceptance/LexerCommentAcceptance.java"
files = sorted(lang + f + ".java" for f in ["Lexer", "Token", "TokenType", "LangError", "LangLimits"])
assert sha((repo / fixture).read_bytes()) == "69c32fd84533f458b3e4a8859db1f6ba86a41cac6e5a60a670b3366fd71eb25c"
try:
    temp = P(tempfile.mkdtemp(prefix="stage-", dir=base))
    shutil.copytree(jdk, temp / "jdk", symlinks=False)
    for f in files + [fixture]:
        target = temp / "source" / f
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(repo / f, target)
    entries = []
    for folder, dirs, names in os.walk(temp):
        p = P(folder)
        os.chmod(p, 0o755)
        for name in names:
            item = p / name
            st = item.stat()
            assert stat.S_ISREG(st.st_mode) and not item.is_symlink()
            os.chmod(item, 0o555 if st.st_mode & 0o111 else 0o444)
            with item.open("rb") as handle:
                entries.append({"path":str(item.relative_to(temp)), "bytes":st.st_size, "sha256":hashlib.file_digest(handle,"sha256").hexdigest()})
    release = (temp / "jdk/release").read_text()
    version = next(x.split('"')[1] for x in release.splitlines() if x.startswith("JAVA_VERSION="))
    manifest = {"schema":1,"repository":"Jason1258t/tfc-addons","sourceCommit":source_commit,"jdkVersion":version,
                "entries":sorted(entries,key=lambda x:x["path"]),"recipes":[{"id":"java-pcb-lexer","addon":addon,"files":files,"editable":[file],"fixture":fixture,"fixtureClass":"LexerCommentAcceptance","expectedStdout":"LexerCommentAcceptance: 4 checks passed\n"}]}
    mf = base / "manifest.json"; mf.write_bytes(raw(manifest)); mf.chmod(0o444)
    digest = sha(mf.read_bytes()); root = base / digest; temp.rename(root)
    source = (repo / file).read_text()
    before = sha(source.encode())
    def run(content, name, success):
        request = {"schema":1,"profile":"bounded-addon-java-v1","repository":"Jason1258t/tfc-addons","sourceCommit":source_commit,"recipeId":"java-pcb-lexer","runnerUid":uid,"runnerGid":gid,
                   "artifact":{"sourceCommit":source_commit,"changes":[{"file":file,"before":before,"after":sha(content.encode()),"content":content}]}}
        rf=base/(name+".json");rf.write_bytes(raw(request));rf.chmod(0o444)
        result=subprocess.run([sys.executable,str(P(__file__).parents[1]/"tools/addon-jdk-check.py"),"run","--input",str(root),"--manifest",str(mf),"--manifest-sha",digest,"--request",str(rf),"--request-sha",sha(rf.read_bytes())],capture_output=True,text=True)
        if success:
            assert result.returncode==0, result.stderr
            receipt=json.loads(result.stdout)
            assert receipt["compilePassed"] and receipt["fixturePassed"] and not receipt["gitDelivered"] and not receipt["gameAcceptance"]
            print("ACTUAL Linux JDK compile/fixture PASS",receipt["fixtureOutputSha256"])
        else:
            assert result.returncode != 0 and "objective fixture failed after compilation" in result.stderr, result.stderr
            print("ACTUAL Linux baseline fixture rejected")
    run(source+"\n// Baseline behavior, no fix.\n","baseline",False)
    old="                out.append(c);\n                if (c == quote) {"
    new="                out.append(c);\n                if (c == '\\\\' && i + 1 < line.length()) {\n                    out.append(line.charAt(++i));\n                    continue;\n                }\n                if (c == quote) {"
    assert source.count(old)==1
    run(source.replace(old,new,1),"reference",True)
finally:
    subprocess.run(["userdel",user],check=False)
    subprocess.run(["groupdel",user],check=False)
    shutil.rmtree(base)
    shutil.rmtree(checks)
