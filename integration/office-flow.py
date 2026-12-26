"""Bridge real office and delivery CLIs inside a disposable local workspace."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def run(root):
    # No inherited Git config, project directories, remotes, hooks or model keys.
    env = dict(PATH=os.environ["PATH"], HOME=str(root), LC_ALL="C",
               GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
               GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="",
               GIT_NO_REPLACE_OBJECTS="1", GIT_NO_LAZY_FETCH="1")
    tools = Path.cwd()
    ledger = root / "office"
    storage = []
    if len(sys.argv) == 5:
        folder = Path(sys.argv[1]).resolve().parent
        check(folder.parent == Path("/tmp").resolve() and folder.name.startswith("forgeproject.") and
              folder.stat().st_uid == os.getuid() and folder.stat().st_mode & 0o077 == 0,
              "expected private project test directory")
        ledger = folder / "office"
        storage = ["-office-dsn-env", "FS_OFFICE_DB"]

    def call(*args, stdin=b"", code=0, discard=False, expected_error=None):
        child = env
        if storage and args[0] == tools / "forge-office":
            child = dict(env, FS_OFFICE_DB=f"host={folder} user=fs_office dbname=office sslmode=disable")
        result = subprocess.run(args, cwd=root, env=child, input=stdin,
                                stdout=subprocess.DEVNULL if discard else subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=30)
        check(result.returncode == code,
              f"{args[0]} returned {result.returncode} instead of {code}: {result.stderr!r}")
        if expected_error is not None:
            check(expected_error in result.stderr, f"unexpected refusal: {result.stderr!r}")
        return result.stdout

    def git(directory, *args):
        check(directory.resolve().parent == (destination if directory == bare else root),
              "non-fixture Git directory")
        return call("git", "-C", directory, "-c", "core.hooksPath=/dev/null", *args)

    def office(actor, action, order_id, code=0, **kwargs):
        req = dict(project="site", action=action, id=order_id, **kwargs)
        if action != "show":
            req["key"] = f"{order_id}-{action}"
        data = call(tools / "forge-office", "-dir", ledger, *storage,
                    "-config", tools / "roster.json", "-actor", actor,
                    stdin=json.dumps(req).encode(), code=code,
                    expected_error=b"office: access denied" if code else None)
        return json.loads(data) if not code else None

    def delivery(action, actor, order, *extra, **options):
        request = root / "order.json"
        request.write_text(json.dumps(order))
        result = call(tools / "forge-delivery", action, "-actor", actor,
                      "-state", journal, "-profile", profile_path,
                      "-order", request, *extra, **options)
        return json.loads(result) if result and not options.get("code") else None

    def translate(order):
        check(order["state"] == "running", "order not taken")
        return dict(id=order["id"], projectId=order["project"], owner=order["target"],
                    expiresAt=order["deadline"], sha256=order["subject"])

    destination = folder if storage else root
    journal = folder / "data" / "delivery" if storage else root / "journal"
    profile_path = folder / "delivery.json" if storage else root / "profile.json"
    source, qa = root / "source", root / "qa"
    bare, stage = destination / "bare.git", destination / "stage"
    for d in (source, qa, bare, stage):
        d.mkdir(mode=0o700)
    check(len(sys.argv) in (1, 5), "expected patch, task, attempt and digest")
    external = len(sys.argv) == 5
    task, attempt = sys.argv[2:4] if external else ("task1", "run1")
    expected = "answer.txt" if external else "app.conf"
    after = b"ACCEPT\n" if external else b"ready=true\n"
    for repo in (source, qa):
        git(repo, "init", "-q", "--template=")
        if not external:
            (repo / "app.conf").write_bytes(b"ready=false\n")
            git(repo, "add", "--", "app.conf")
    git(bare, "init", "--bare", "-q", "--template=")
    (source / "app.conf").write_bytes(after)
    patch = root / "change.patch"
    payload = Path(sys.argv[1]).read_bytes() if external else git(source, "diff", "--binary", "--", "app.conf")
    patch.write_bytes(payload)
    package = sha(payload)
    if external:
        check(package == sys.argv[4], "worker digest mismatch")
    deadline = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    links = dict(task=task, attempt=attempt, subject=package, deadline=deadline)
    steps = [
        dict(kind="branch", target=str(bare), ref="results/task1"),
        dict(kind="release", target=str(bare), ref="v1"),
        dict(kind="deploy", target=str(stage)),
    ]
    profile = dict(version=1, projectId="site", reviewer="qa", publisher="release", steps=steps)
    if external:
        check(json.loads(profile_path.read_text()) == profile, "unexpected worker delivery policy")
    else:
        profile_path.write_text(json.dumps(profile))

    # Acceptance includes an independent criterion check, beyond checking the digest.
    office("coder", "issue", "verify", kind="acceptance", target="qa",
           expected=f"Only {expected} must change, setting {after.decode().strip()}", **links)
    acceptance = office("qa", "start", "verify")["order"]
    review = dict(translate(acceptance), taskId=acceptance["task"],
                  attemptId=acceptance["attempt"])
    # The office keeps its own order ID. The journal binds acceptance to the Worker attempt.
    review["id"] = attempt
    git(qa, "apply", "--check", "--index", patch)
    git(qa, "apply", "--index", patch)
    check(git(qa, "ls-files") == (expected + "\n").encode() and git(qa, "show", ":" + expected) == after,
          "patch did not meet the criterion")
    decision = delivery("accept", "qa", review, "-package", patch,
                        "-reason", "Independent fixture criterion passed")["decision"]
    check(decision["accepted"] and decision["order"]["sha256"] == package, "missing acceptance")
    office("qa", "submit", "verify", text=decision["reason"], verdict="pass",
           evidence=decision["order"]["id"])

    def request_delivery(destination="staging", code=0):
        return office("qa", "issue", "ship", kind="delivery", target="release",
                      expected="Deliver fixture patch to staging", parent="verify",
                      destination=destination, code=code, **links)

    request_delivery(code=1)  # Office still requires explicit sender approval.
    office("coder", "approve", "verify")
    request_delivery(destination="production", code=1)
    request_delivery()
    order = office("release", "start", "ship")["order"]
    check(order["destination"] == "staging" and order["subject"] == package, "unexpected target")
    check(order["parent"] == acceptance["id"] and order["attempt"] == review["attemptId"]
          and order["task"] == review["taskId"], "delivery not bound to accepted attempt")
    publication = dict(translate(order), acceptanceId=review["id"],
                       actions=[step["kind"] for step in steps])
    print("PASS independent patch check, acceptance SHA-256, approval and destination policy")

    # A different actor or a changed package cannot create even the first ref.
    delivery("deliver", "qa", publication, "-package", patch, code=4)
    patch.write_bytes(payload + b"tampered\n")
    delivery("deliver", "release", publication, "-package", patch, code=5)
    check(not git(bare, "for-each-ref") and not list(stage.iterdir()), "unexpected delivery")
    print("PASS denied unauthorized actor and changed patch before any delivery")

    # Simulate lost response by discarding stdout. Resolve through read-only
    # inspection from a new process after the original package is gone.
    patch.write_bytes(payload)
    delivery("deliver", "release", publication, "-package", patch, discard=True)
    office("release", "unknown", "ship", evidence=publication["id"])
    patch.unlink()
    record = delivery("reconcile", "release", publication)
    receipts = record["receipts"]
    check([r["kind"] for r in receipts] == publication["actions"] and
          all(r["status"] == "confirmed" and package in r["evidence"] for r in receipts)
          and len({r["operationId"] for r in receipts}) == len(steps), "missing receipts")

    refs = git(bare, "for-each-ref", "--format=%(refname)").decode().splitlines()
    check(refs == ["refs/heads/results/task1", "refs/tags/v1"], "unexpected refs")
    commits = {git(bare, "rev-parse", "--verify", ref).decode().strip() for ref in refs}
    check(len(commits) == 1, "branch and tag diverged")
    commit = commits.pop()
    for ref, receipt in zip(refs, receipts):
        check(ref in receipt["evidence"] and commit in receipt["evidence"], "wrong Git receipt")
        check(git(bare, "ls-tree", "--name-only", ref) == b"package.bin\n", "unexpected tree")
        check(git(bare, "show", ref + ":package.bin") == payload, "wrong Git artifact")
    check((stage / "package.bin").read_bytes() == payload, "wrong staged artifact")

    # The evidence reference binds the exact receipt bundle, in step order.
    proof = sha(json.dumps(receipts, sort_keys=True, separators=(",", ":")).encode())
    office("release", "reconcile", "ship", text="Refs and staged bytes verified", evidence=proof)
    office("qa", "approve", "ship")
    check(request_delivery()["replay"], "intent not deduplicated")
    final = office("qa", "show", "ship")["order"]
    check([event["state"] for event in final["history"]] ==
          ["issued", "running", "unknown", "submitted", "approved"]
          and final["history"][-2]["evidence"] == proof, "incorrect order history")
    check(delivery("reconcile", "release", publication)["receipts"] == receipts, "unstable receipts")
    if external:
        (folder / "verified.json").write_text(json.dumps(dict(receipts=receipts, proof=proof)))
    print(f"PASS lost reply, three receipts, exact branch + tag + deploy, replay, Git {commit}, patch {package}")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="trial-", dir=Path.cwd()) as tmp:
        run(Path(tmp).resolve())
