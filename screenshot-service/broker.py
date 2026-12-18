"""Single systemd socket activation. A request can only name a reviewed fixture."""
import base64
import hashlib
import json
import os
import pathlib
import re
import select
import socket
import struct
import subprocess
import time

FIXTURES = {"freellmapi-mobile": (390, 844), "worker-dashboard": (1440, 900)}
MANIFEST = "64cec8532b1ba6e492682a0868ded1591c8513773943707bed723726f60d317f"
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", re.ASCII)
PNG_MAX = 1024 * 1024
MAX_HEADER = 4096
MAX_REQUEST = 1024
SO_PEERPIDFD = getattr(socket, "SO_PEERPIDFD", 77)  # Linux native x86_64 ABI
STATE = pathlib.Path("/var/lib/ocw-screenshot")
ROUTE = b"POST /v1/capture HTTP/1.1"


def authorized(conn, expected_uid, controller):
    peer_pid, peer_uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if peer_pid <= 1 or peer_uid != expected_uid:
        return False
    (fd,) = struct.unpack("i", conn.getsockopt(socket.SOL_SOCKET, SO_PEERPIDFD, 4))
    try:
        pol = select.poll()
        pol.register(fd, select.POLLIN)
        # Fail closed if there are controller subprocesses rather than authorizing a peer just for sharing its UID.
        with controller.open("rb") as file:
            group = file.read(4097).split()
        return group == [str(peer_pid).encode()] and not pol.poll(0)
    finally:
        os.close(fd)


def read_request(conn):
    buf = bytearray()
    while b"\r\n\r\n" not in buf:
        part = conn.recv(min(1024, MAX_HEADER - len(buf)))
        if not part:
            raise ValueError()
        buf.extend(part)
    header, data = bytes(buf).split(b"\r\n\r\n", 1)
    if len(header) > MAX_HEADER:
        raise ValueError()
    first, *rows = header.split(b"\r\n")
    if first != ROUTE:
        raise ValueError()
    fields = {}
    for row in rows:
        name, sep, value = row.partition(b":")
        name = name.lower()
        if not sep or not re.fullmatch(rb"[a-z0-9-]+", name) or name in fields:
            raise ValueError()
        if name not in {b"host", b"connection", b"content-length", b"content-type",
                        b"accept", b"user-agent"}:
            raise ValueError()
        fields[name] = value.strip()
    size = fields.get(b"content-length", b"")
    if fields.get(b"content-type") != b"application/json" or not re.fullmatch(rb"[1-9][0-9]{0,3}", size):
        raise ValueError()
    size = int(size)
    if size > MAX_REQUEST or len(data) > size:
        raise ValueError()
    while len(data) < size:
        part = conn.recv(size - len(data))
        if not part:
            raise ValueError()
        data += part

    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError()
        return result

    body = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    if type(body) is not dict or set(body) != {"version", "requestId", "fixtureId", "manifestSha256"}:
        raise ValueError()
    if type(body["version"]) is not int or body["version"] != 1 or type(body["requestId"]) is not str:
        raise ValueError()
    if (
        not UUID.fullmatch(body["requestId"])
        or type(body["fixtureId"]) is not str
        or body["fixtureId"] not in FIXTURES
        or body["manifestSha256"] != MANIFEST
    ):
        raise ValueError()
    return body


def reserve(request_id):
    count = 0
    now = time.time()
    for entry in STATE.iterdir():
        if not UUID.fullmatch(entry.name) or not entry.is_file() or entry.is_symlink():
            raise ValueError()
        if now - entry.stat().st_mtime > 3600:
            entry.unlink()
        else:
            count += 1
            if count >= 512:
                raise ValueError()
    fd = os.open(STATE / request_id, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    os.close(fd)


def capture(fixture):
    source = pathlib.Path(__file__).absolute().with_name("render.mjs")
    child = subprocess.Popen(
        ["/usr/bin/node", str(source), fixture],
        env={
            "HOME": "/tmp", "TMPDIR": "/tmp", "PATH": "/usr/bin:/bin",
            "OCW_PROBE_HOST_NET_NAMESPACE": os.environ["OCW_PROBE_HOST_NET_NAMESPACE"],
        },
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, close_fds=True,
    )
    try:
        png = child.stdout.read(PNG_MAX + 1)
        if child.wait(timeout=2) or not 60 <= len(png) <= PNG_MAX:
            raise ValueError()
        if png[:16] != b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR" or struct.unpack(">2I", png[16:24]) != FIXTURES[fixture]:
            raise ValueError()
        return png
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        child.stdout.close()


def send(conn, status, content):
    body = json.dumps(content, ensure_ascii=True, separators=(",", ":")).encode()
    conn.sendall(
        f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
        + body
    )


def main():
    with socket.fromfd(0, socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(4)
        try:
            uid = int(os.environ["OCW_CAPTURE_UID"])
            controller = pathlib.Path("/sys/fs/cgroup") / os.environ["OCW_CAPTURE_CGROUP"].lstrip("/") / "cgroup.procs"
            if not authorized(conn, uid, controller):
                send(conn, "403 Forbidden", {"error": "forbidden"})
                return
        except (OSError, ValueError, KeyError, struct.error):
            send(conn, "403 Forbidden", {"error": "forbidden"})
            return
        try:
            body = read_request(conn)
        except (ValueError, OSError):
            send(conn, "400 Bad Request", {"error": "invalid_request"})
            return
        try:
            reserve(body["requestId"])
        except (ValueError, OSError):
            send(conn, "409 Conflict", {"error": "request_unavailable"})
            return
        try:
            png = capture(body["fixtureId"])
        except (ValueError, OSError, subprocess.SubprocessError):
            send(conn, "503 Service Unavailable", {"error": "capture_unavailable"})
            return
        width, height = FIXTURES[body["fixtureId"]]
        send(conn, "200 OK", {
            **body, "width": width, "height": height,
            "pngSha256": hashlib.sha256(png).hexdigest(),
            "pngBase64": base64.b64encode(png).decode(),
        })


if __name__ == "__main__":
    try:
        main()
    except OSError:
        # Connection already closed; no raw request, environment or stderr to systemd.
        pass
