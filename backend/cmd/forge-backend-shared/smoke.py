"""Run both stock binaries on a new local SQLite profile with temporary mTLS."""
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess as sp
import tempfile
import time
import urllib.request

root = Path(__file__).resolve().parents[3]


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return f"127.0.0.1:{sock.getsockname()[1]}"


def run(d):
    def command(*args, cwd=d):
        sp.run(args, cwd=cwd, check=True, timeout=90, stdout=sp.DEVNULL)

    command("go", "build", "-mod=readonly", "-o", d / "panel", "./cmd/forge-backend-shared", cwd=root / "backend")
    command("go", "build", "-mod=readonly", "-o", d / "worker", "./cmd/forge-spirits", cwd=root / "worker")
    command("openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
            "-days", "1", "-subj", "/CN=fixture", "-keyout", "ca.key", "-out", "ca.pem")
    for role, ext in (("server", "serverAuth\nsubjectAltName=IP:127.0.0.1"), ("worker", "clientAuth")):
        (d / "ext").write_text("extendedKeyUsage=" + ext + "\n")
        command("openssl", "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
                "-subj", "/CN=" + role, "-keyout", role + ".key", "-out", role + ".csr")
        command("openssl", "x509", "-req", "-days", "1", "-in", role + ".csr", "-CA", "ca.pem",
                "-CAkey", "ca.key", "-CAcreateserial", "-extfile", "ext", "-out", role + ".pem")

    addr, grpc, ws = port(), port(), port()
    origin = "http://" + addr
    yaml = (root / "worker/config/local.yaml").read_text()
    if yaml.splitlines().count("modules: []") != 1:
        raise ValueError("expected a local profile with no modules")
    yaml = yaml.replace("modules: []", "modules: [{id: demo, enabled: true, configFile: demo.yaml}]", 1)
    (d / "demo.yaml").write_text("version: 1\ndurationMs: 1800\n")
    (d / "worker.yaml").write_text(yaml + f"""
backend:
  grpc: {grpc}
  events: wss://{ws}/internal/worker/v1/events
  caFile: ./ca.pem
  certFile: ./worker.pem
  keyRef: file:{d}/worker.key
""")
    panel = [d / "panel", "-local-user", "-data-dir", d / "data", "-init-project", "site",
             "-worker", "home", "-listen", addr, "-grpc", grpc, "-events", ws,
             "-cert", "server.pem", "-key", "server.key", "-ca", "ca.pem", "-client-cert", "worker.pem"]
    # Do not inherit a live project registry or worker credentials.
    env = {"HOME": str(d), "PATH": os.environ["PATH"]}
    processes = []
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def api(path, key=None, body=None, raw=False):
        headers = {"Origin": origin}
        if key:
            headers.update({"Idempotency-Key": key, "Content-Type": "application/json"})
        req = urllib.request.Request(origin + "/api/v1" + path, json.dumps(body).encode() if key else None, headers)
        with client.open(req, timeout=3) as response:
            return response.read() if raw else json.load(response)

    def wait(path, predicate):
        for _ in range(160):
            assert all(p.poll() is None for p in processes)
            try:
                value = api(path)
                if predicate(value):
                    return value
            except urllib.error.URLError:
                pass
            time.sleep(0.1)
        raise TimeoutError(path)

    def stop():
        p = processes.pop()
        p.terminate()
        assert p.wait(timeout=8) == 0

    try:
        tasks = "/projects/site/tasks"
        processes.append(sp.Popen(panel, cwd=d, env=env))
        wait(tasks, lambda v: not v["items"])
        card = api(tasks, "new", dict(title="smoke", description="", criteria=[], dependsOn=[]))
        path = tasks + "/" + card["taskId"]
        for _ in range(2):
            assert api(path + "/queue", "queue", {"expectedRevision": "1"})["generation"] == 1
        stop()
        processes.append(sp.Popen(panel, cwd=d, env=env))
        wait(path, lambda v: v["status"] == "queued")
        processes.append(sp.Popen([d / "worker", "--config", d / "worker.yaml", "serve"], cwd=d, env=env))
        wait(path, lambda v: v["status"] == "done" and v["revision"] == "4")
        attempts = wait(path + "/attempts", lambda v: v["items"] and v["items"][0]["reportId"])
        attempt, = attempts["items"]
        report = wait("/workers/home/reports/" + attempt["reportId"], lambda v: v["artifacts"][0]["available"])
        artifact, = report["artifacts"]
        data = api("/workers/home/artifacts/" + artifact["artifactId"] + "/content", raw=True)
        assert hashlib.sha256(data).hexdigest() == artifact["sha256"]
        print("OK SQLite restart, Worker mTLS, one attempt, verified download")
    finally:
        while processes:
            stop()


if __name__ == "__main__":
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="forge-", dir="/tmp") as name:
        run(Path(name))
