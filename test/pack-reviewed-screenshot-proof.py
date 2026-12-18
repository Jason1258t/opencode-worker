"""Produce the exact reviewed one-shot archive; no secrets or unlisted bundle files."""
import hashlib
import io
import json
import pathlib
import re
import sys
import tarfile

base = pathlib.Path(sys.argv[1])
output = pathlib.Path(sys.argv[2])
src = pathlib.Path(__file__).absolute().parent.parent
manifest_bytes = (base / "fixture-manifest.json").read_bytes()
assert hashlib.sha256(manifest_bytes).hexdigest() == "64cec8532b1ba6e492682a0868ded1591c8513773943707bed723726f60d317f"
files = json.loads(manifest_bytes)["files"]
markers = re.compile(
    rb"AIza[0-9A-Za-z_-]{35}|-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----|"
    rb"sk-cp-[a-zA-Z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{20,}|Bearer [a-zA-Z0-9._~-]{28,}|"
    rb"tail[0-9a-f]{6}\.ts\.net|home-server\.tail|tfc-plans-fd2c\.web\.app|firebaseio\.com|supabase\.co"
)
scripts = (
    "browser-preflight.mjs", "browser-runtime.mjs", "screenshot-job-contract.mjs",
    "screenshot-fixture-runtime.mjs", "screenshot-isolated-probe.mjs",
    "screenshot-one-shot-unit.sh", "screenshot-reviewed-fixture.mjs",
)
fixed = {"dev/index.html", "dev/freellmapi/index.html"}
manifest_paths = {file["path"] for file in files}
assert all(re.fullmatch(r"assets/[a-zA-Z0-9_.-]+\.(js|css|woff2)", path) or path in fixed for path in manifest_paths)
assert fixed <= manifest_paths
assert {p.relative_to(base).as_posix() for p in base.rglob("*") if p.is_file()} == manifest_paths | {"fixture-manifest.json"}
for file in files:
    b = (base / file["path"]).read_bytes()
    assert len(b) == file["bytes"] and hashlib.sha256(b).hexdigest() == file["sha256"]
    assert not markers.search(b), "Potential credential or live endpoint in fixture"
items = [(name, src / name) for name in scripts]
items += [(f"fixture/{name}", base / name) for name in ["fixture-manifest.json", *manifest_paths]]
with tarfile.open(output, "w", format=tarfile.USTAR_FORMAT) as tar:
    for name, path in sorted(items):
        assert path.is_file() and not path.is_symlink()
        data = path.read_bytes()
        info = tarfile.TarInfo(name)
        info.mode = 0o644
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
print(hashlib.sha256(output.read_bytes()).hexdigest())
