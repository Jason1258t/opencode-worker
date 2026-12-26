"""Cross-check a single disposable project run before recording the approved package."""

import json
import re
from datetime import datetime


def timestamp(value):
    # Go emits RFC3339Nano. Python's %f accepts at most six digits.
    value = re.sub(r"(\.\d{6})\d+", r"\1", value)
    fmt = "%Y-%m-%dT%H:%M:%S" + (".%f" if "." in value else "") + "%z"
    return datetime.strptime(value, fmt)


def record_approved(call, check, folder, task, attempt, package, proof):
    def worker(*args):
        return json.loads(call(folder / "forge", "--json", "--config",
                               folder / "worker.yaml", *args))["data"]

    def stats(*args, stdin=b""):
        return call(folder / "stats", "-db", folder / "stats.db", *args, stdin=stdin)

    for filename in ("stats", "forge", "stats.db", "worker.yaml"):
        path = folder / filename
        check(path.is_file() and not path.is_symlink(), "invalid project test file")

    # A fallback is not a new task attempt. The route evidence below is valid
    # only in this isolated one-task fixture, never in a shared metrics store.
    runs = worker("attempt", "list", "site", task)
    check(len(runs) == 1 and runs[0]["attemptId"] == attempt
          and runs[0]["taskId"] == task and runs[0]["projectId"] == "site"
          and runs[0]["status"] == "completed", "worker attempt mismatch")
    report = worker("report", "show", runs[0]["reportId"])
    check(report["attemptId"] == attempt and report["verification"] == "passed"
          and report["packageId"] == package, "approval does not match worker report")
    events = worker("logs", "--attempt", attempt)
    times = {event["EventID"]: timestamp(event["At"]) for event in events
             if event["AttemptID"] == attempt and event["EventID"] in ("start", "end")}
    duration = int((times["end"] - times["start"]).total_seconds() * 1000)
    check(duration >= 0, "negative attempt duration")

    rows = json.loads(stats("summary"))["items"]
    counts = {row["model"]: (row["requests"], row["calls"], row["errors"]) for row in rows}
    check(len(rows) == 2 and counts == {"limited": (2, 1, 1), "fixture": (0, 2, 0)}
          and all(row["harness"] == "opencode" and row["origin"] == "demo" for row in rows),
          "unexpected gateway observations")
    effort = dict(attemptId=attempt, packageSha256=package, durationMs=duration,
                  model="limited", harness="opencode",
                  fallbacks=[dict(model="fixture", harness="opencode")])
    data = dict(project="site", origin="demo", taskId=task, kind="file-write",
                difficulty="fixture", criteriaVersion="answer-accept-v1",
                environment=runs[0]["isolation"], expectedAttempts=1, attempts=[effort],
                receipt=dict(id=proof, attemptId=attempt, packageSha256=package,
                             decision="accepted"))
    body = (json.dumps(data) + "\n").encode()
    reviews = []
    for _ in range(2):
        stats("task-record", stdin=body)
        reviews.append(json.loads(stats("-project", "site", "-origin", "demo", "recommend")))
    check(reviews[0] == reviews[1], "replay changed supervisor evidence")
    review, = reviews[0]
    group, = review["comparisons"]
    accepted, = group["accepted"]
    check(review["reviewOnly"] and not review["proposals"] and group["tasks"] == 1
          and group["expectedAttempts"] == 1 and group["missingAttempts"] == 0
          and [(r["model"], r["harness"]) for r in group["routes"]]
          == [("limited", "opencode"), ("fixture", "opencode")]
          and {"demo_only", "mixed_routes"}.issubset(group["exclusions"])
          and group["durationMs"] == {"known": duration, "measured": 1}
          and group["spendMicrosUsd"] == {"known": None, "measured": 0}
          and group["costPerAcceptedMicrosUsd"] is None
          and accepted == dict(taskId=task, attemptId=attempt, attempts=1,
                               receiptId=proof, packageSha256=package, costMicrosUsd=None),
          "unexpected supervisor evidence or recommendation")
    print(f"PASS approved patch → Supervisor demo, 1 attempt ({duration} ms), "
          "limited → fixture, cost unknown, replay stable, no proposals")


if __name__ == "__main__":
    import os
    import subprocess
    import sys
    from pathlib import Path

    def check(condition, message):
        if not condition:
            raise RuntimeError(message)

    def call(*args, stdin=b""):
        return subprocess.check_output(args, input=stdin, timeout=30)

    folder = Path(sys.argv[1]).resolve()
    check(folder.parent == Path("/tmp").resolve() and folder.name.startswith("forgeproject.") and
          folder.stat().st_uid == os.getuid() and folder.stat().st_mode & 0o077 == 0,
          "expected private project test directory")
    verified = json.loads((folder / "verified.json").read_text())
    record_approved(call, check, folder, *sys.argv[2:], verified["proof"])
