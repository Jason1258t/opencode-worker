"""Trusted argv fixture. Read and write only the scratch checkout’s answer.txt."""
import hashlib
from pathlib import Path
import re
import sys


path = Path("answer.txt")
before = path.read_bytes()
mode = sys.argv[1]
if mode == "verify":
    # The independent checkout must contain one of the two expected revisions.
    sys.exit(0 if before in [s.encode() for s in sys.argv[2:]] else 1)

title = sys.stdin.buffer.readline().strip()
if mode != "edit":
    sys.exit("unknown operation")
if title == b"first" and before.startswith(b"seed="):
    after = b"first=" + hashlib.sha256(before).hexdigest().encode() + b"\n"
elif title == b"second" and re.fullmatch(rb"first=[0-9a-f]{64}\n", before):
    # This cannot run against the initial checkout. No Git or broker access.
    after = before + b"second=" + hashlib.sha256(before).hexdigest().encode() + b"\n"
elif title == b"reject" and before.startswith(b"seed="):
    after = b"wrong answer\n"
else:
    sys.exit("unexpected task or base")
path.write_bytes(after)
