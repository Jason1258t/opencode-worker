"""Offline comparison of an OCW VACUUM INTO copy and an independently pinned plan."""
import hashlib
import json
import os
import re
import sqlite3
import stat
import sys
from contextlib import closing

FILES = {"queue.snapshot", "mapping.json"}
ACTIVE = {"pending", "blocked", "running"}
STATUS = ACTIVE | {"completed", "failed", "cancelled"}


def require(ok):
    if not ok:
        raise ValueError("invalid input")


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def reject_constant(_):
    raise ValueError("nonfinite JSON value")


def obj(raw):
    require(type(raw) is str)
    value = json.loads(raw, object_pairs_hook=unique, parse_constant=reject_constant)
    require(type(value) is dict)
    return value


def positive(value):
    return type(value) is int and 0 < value <= 2**53 - 1


def identifier(value):
    return type(value) is str and value and value.strip() == value and "\0" not in value


def private_copy(name, digest, limit):
    require(re.fullmatch("[a-f0-9]{64}", digest))
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        info = os.fstat(f.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        require(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o400)
        require(0 < info.st_size <= limit)
        data = f.read(info.st_size + 1)
        require(len(data) == info.st_size and hashlib.sha256(data).hexdigest() == digest)
        return data


def open_snapshot(db, raw):
    # A standalone VACUUM INTO snapshot uses rollback journal format, never a WAL.
    require(raw[:16] == b"SQLite format 3\0" and raw[18:20] == b"\x01\x01")
    db.deserialize(raw)
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA temp_store=MEMORY")
    db.execute("PRAGMA query_only=ON")
    tables = {name for _, name, kind, *_ in db.execute("PRAGMA main.table_list") if kind == "table"}
    require({"tasks", "settings", "attempt_results", "attempt_release_intent",
             "attempt_release", "outbox"} <= tables)
    require(db.execute("PRAGMA integrity_check(1)").fetchone() == ("ok",))


def read_attempts(db):
    result = {}
    for task, number, outcome, payload in db.execute("SELECT task_id,number,outcome,result FROM attempt_results"):
        require(positive(number) and identifier(outcome) and (task, number) not in result)
        session = obj(payload).get("sessionId")
        require(session is None or identifier(session))
        result[task, number] = dict(outcome=outcome, sessionId=session, intent=None, receipt=None)
    for table, field in (("attempt_release_intent", "intent"), ("attempt_release", "receipt")):
        for task, number, value in db.execute(f"SELECT task_id,number,{field} FROM {table}"):
            row = result[task, number]
            require(positive(number) and row["outcome"] == "completed" and not row[field])
            require(obj(value))
            row[field] = hashlib.sha256(value.encode("utf-8")).hexdigest()
    return result


def inventory(db):
    records = read_attempts(db)
    queues = {}
    counts = dict(active=0, unknownGeneration=0, attempts=0, withoutResult=0,
                  releaseIntentsWithoutReceipt=0, releaseReceipts=0, unsentEvents=0)
    active = set()
    for queue, project, dev, status, raw in db.execute("SELECT id,project,dev_id,status,data FROM tasks"):
        data = obj(raw)
        require(re.fullmatch("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", queue))
        require(queue not in queues and identifier(project) and positive(dev) and status in STATUS)
        require((queue, project, dev, status) == (data["id"], data["project"], data["devId"], data["status"]))
        require(positive(data["devId"]) and type(data["attempts"]) is list)
        generation = data.get("queueGeneration")
        # OCW also persisted integer zero before a valid claim generation.
        # Keep it distinct from null for the exact identity comparison.
        require(generation is None or (type(generation) is int and generation == 0) or positive(generation))
        counts["unknownGeneration"] += generation in (None, 0)
        if status in ACTIVE:
            require((project, dev) not in active)
            active.add((project, dev))
            counts["active"] += 1
        attempts = []
        for n, attempt in enumerate(data["attempts"], 1):
            require(positive(attempt["number"]) and attempt["number"] == n)
            worktree = attempt.get("worktree")
            require(worktree is None or identifier(worktree))
            record = records.pop((queue, n), None)
            if record is None:
                counts["withoutResult"] += 1
                record = dict(outcome=None, sessionId=None, intent=None, receipt=None)
            counts["attempts"] += 1
            counts["releaseIntentsWithoutReceipt"] += bool(record["intent"]) and not record["receipt"]
            counts["releaseReceipts"] += bool(record["receipt"])
            attempts.append(dict(number=n, worktree=worktree, **record))
        queues[queue] = dict(project=project, devId=dev, queueGeneration=generation,
                             status=status, attempts=attempts)
    require(queues)
    counts["unmappedResults"] = len(records)
    counts["unmappedReleaseEvidence"] = sum(bool(r["intent"] or r["receipt"]) for r in records.values())
    for (status,) in db.execute("SELECT status FROM outbox"):
        require(status in ("pending", "sent", "dead_letter"))
        counts["unsentEvents"] += status != "sent"
    pauses = {}
    for name, value in db.execute("SELECT key,value FROM settings WHERE key='paused' OR key GLOB 'executor-paused:*'"):
        require(name not in pauses and value in ("true", "false"))
        pauses[name] = value == "true"
    return queues, pauses, counts


def compare(plan, queues, pauses):
    require(set(plan) == {"version", "snapshotSha256", "authorityId", "pauses", "queues"})
    require(positive(plan["version"]) and plan["version"] == 1 and identifier(plan["authorityId"]))
    require(plan["pauses"] == pauses and all(type(v) is bool for v in plan["pauses"].values()))
    require(type(plan["queues"]) is dict and plan["queues"].keys() == queues.keys())
    forward, reverse = {}, {}
    for queue, row in plan["queues"].items():
        require(set(row) == {"source", "projectId", "taskId"})
        # JSON true, 1 and 1.0 must not compare equal.
        require(json.dumps(row["source"], sort_keys=True) == json.dumps(queues[queue], sort_keys=True))
        source = (row["source"]["project"], row["source"]["devId"])
        target = (row["projectId"], row["taskId"])
        require(all(identifier(x) for x in target))
        require(forward.setdefault(source, target) == target and reverse.setdefault(target, source) == source)
    return len(forward)


def main():
    report = dict(startAllowed=False, claimAllowed=False, cutoverAllowed=False)
    stage = "inputs"
    try:
        summary = len(sys.argv) == 3 and sys.argv[1] == "--inventory"
        files = {"queue.snapshot"} if summary else FILES
        require((summary or len(sys.argv) == 2) and set(os.listdir(".")) == files)
        directory = os.stat(".")
        require(directory.st_uid == os.geteuid() and not directory.st_mode & 0o077)
        stage = "mapping"
        plan = ({"snapshotSha256": sys.argv[2]} if summary else
                obj(private_copy("mapping.json", sys.argv[1], 16 << 20).decode("utf-8")))
        stage = "snapshot"
        raw = private_copy("queue.snapshot", plan["snapshotSha256"], 512 << 20)
        stage = "inventory"
        with closing(sqlite3.connect(":memory:")) as db:
            open_snapshot(db, raw)
            del raw
            queues, pauses, counts = inventory(db)
        stage = "recheck"
        private_copy("queue.snapshot", plan["snapshotSha256"], 512 << 20)
        if not summary:
            private_copy("mapping.json", sys.argv[1], 16 << 20)
        require(set(os.listdir(".")) == files)
        report.update(snapshotSha256=plan["snapshotSha256"], queues=len(queues),
                      paused=pauses.get("paused", False), **counts)
        stage = "inventory"
        if summary:
            report.update(comparison="not_performed")
        else:
            require(not counts["unmappedResults"])
            stage = "identity"
            cards = compare(plan, queues, pauses)
            report.update(comparison="matched", mappingSha256=sys.argv[1], cards=cards)
    except (MemoryError, ValueError, KeyError, TypeError, OSError, sqlite3.Error, RecursionError, AttributeError):
        print(json.dumps(dict(report, comparison="rejected", stage=stage)))
        return 2
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
