"""Produce a reproducible root-reviewed service archive from exact verified fixture sources."""
import hashlib
import io
import pathlib
import sys
import tarfile

source, output = (pathlib.Path(p) for p in sys.argv[1:])
repo = pathlib.Path(__file__).absolute().parent.parent
parts = {}
with tarfile.open(source, "r") as fixture_proof:
    for entry in fixture_proof.getmembers():
        if entry.name.startswith("fixture/"):
            assert entry.isfile()
            parts[entry.name] = fixture_proof.extractfile(entry).read()
assert "fixture/fixture-manifest.json" in parts
wanted = (
    "browser-preflight.mjs", "browser-runtime.mjs", "screenshot-reviewed-fixture.mjs",
    "screenshot-service/broker.py", "screenshot-service/render.mjs", "screenshot-service/install.sh",
    "screenshot-service/ocw-screenshot.socket", "screenshot-service/ocw-screenshot@.service",
)
parts.update({name: (repo / name).read_bytes() for name in wanted})
parts["files.sha256"] = "".join(
    hashlib.sha256(value).hexdigest() + "  " + name + "\n" for name, value in sorted(parts.items())
).encode()
with tarfile.open(output, "w", format=tarfile.USTAR_FORMAT) as tar:
    for name, data in sorted(parts.items()):
        member = tarfile.TarInfo(name)
        member.mode = 0o644
        member.size = len(data)
        tar.addfile(member, io.BytesIO(data))
print(hashlib.sha256(output.read_bytes()).hexdigest())
