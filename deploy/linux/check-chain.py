"""Read-only acceptance of a repository profile or successive schedule deliveries via a private panel socket."""
import argparse
import hashlib
import http.client
import json
import re
import socket
import subprocess


class Panel(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(10)
        self.sock.connect(args.socket)


def read(path, binary=False):
    client = Panel("127.0.0.1", args.panel_port)
    try:
        client.request("GET", "/api/v1/" + path)
        response = client.getresponse()
        if response.status != 200:
            raise SystemExit(f"panel HTTP {response.status}")
        content = response.read(16777217)
        if len(content) > 16777216:
            raise SystemExit("response too large")
        return content if binary else json.loads(content)
    finally:
        client.close()


def git(*argv):
    return subprocess.check_output(["git", "-C", args.repository, *argv]).decode().strip()


def require(value, message):
    if not value:
        raise SystemExit(message)


def identifier(value):
    require(re.fullmatch(r"[a-zA-Z0-9._-]{1,128}", value) and value not in (".", ".."), "invalid id")
    return value


def worker_id(value):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value):
        raise argparse.ArgumentTypeError("invalid workerId")
    return value


def check(task, commit, parent):
    path = f"projects/{identifier(args.project or 'site')}/tasks/{identifier(task)}"
    card = read(path)
    require(card["status"] == "done", f"{task} is {card['status']}")
    attempts = read(path + "/attempts")
    require(not attempts.get("nextCursor"), "more attempts than one page")
    done = [a for a in attempts["items"] if a["status"] == "completed"]
    require(len(done) == 1, "expected one completed attempt")
    require(done[0]["taskId"] == task and done[0]["projectId"] == (args.project or "site"), "wrong attempt scope")
    require(done[0].get("workerId") == args.worker, f"workerId mismatch (expected {args.worker})")
    worker = "workers/" + args.worker
    report = read(worker + "/reports/" + identifier(done[0]["reportId"]))
    require(report["attemptId"] == done[0]["attemptId"], "wrong report")
    require(report["verification"] == "passed" and parent in report["summary"], "wrong base or verification")
    merges = [r for r in report["receipts"] if r["kind"] == "merge"]
    require(len(merges) == 1 and merges[0]["status"] == "confirmed" and
            commit in merges[0]["evidence"], "wrong merge receipt")
    files = [f for f in report["artifacts"] if f["sha256"] == report["packageId"]]
    require(len(files) == 1, "expected one matching package")
    patch = read(worker + "/artifacts/" + identifier(files[0]["artifactId"]) + "/content", True)
    require(hashlib.sha256(patch).hexdigest() == report["packageId"], "wrong download digest")
    print(task, done[0]["attemptId"], commit, report["packageId"])
    return card["fields"]["dependsOn"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("repository")
    parser.add_argument("base")
    parser.add_argument("first")
    parser.add_argument("second", nargs="?")
    parser.add_argument("--project", help="check the first delivery of a connected project")
    parser.add_argument("--worker", type=worker_id, default="home", help="expected worker ID for every task (default: home)")
    parser.add_argument("--panel-port", type=int, default=19090, help="port in the private HTTP Host header")
    parser.add_argument("--socket", default="/run/forge-spirits-panel.sock")
    parser.add_argument("--third", help="dependent weekly task ID")
    parser.add_argument("--tip", help="last delivery on the current first-parent chain")
    args = parser.parse_args()
    if not 1 <= args.panel_port <= 65535:
        parser.error("invalid panel port")
    live = git("rev-parse", "refs/heads/work")
    head = args.tip or live
    require(re.fullmatch(r"[a-f0-9]{40}", head) and head in git("rev-list", "--first-parent", live).splitlines(),
            "tip outside current chain")
    if args.project is not None:
        require(not args.second and not args.third, "supply just one task for --project")
        profiles = [p for p in read("repository-profiles")["items"] if p["projectId"] == args.project]
        require(len(profiles) == 1 and profiles[0]["commit"] == args.base and
                profiles[0]["deliveryBranch"] == "work", "wrong profile")
        require(git("rev-parse", head + "^") == args.base, "wrong base")
        changed = subprocess.check_output(["git", "-C", args.repository, "diff", "--no-ext-diff",
                                          "--no-renames", "--name-only", "-z", args.base, head])
        require(changed and set(changed.decode().split("\0")[:-1]) <= set(profiles[0]["paths"]),
                "unexpected changes")
        check(args.first, head, args.base)
        require(git("rev-parse", "refs/heads/work") == live, "head changed during verification")
        print("PASS project, Git paths, report, receipt and download")
        raise SystemExit(0)
    require(args.second, "missing second task")
    second = git("rev-parse", head + "^") if args.third else head
    first = git("rev-parse", second + "^")
    require(git("rev-parse", first + "^") == args.base, "unexpected chain")
    check(args.first, first, args.base)
    require(check(args.second, second, first) == [args.first], "missing dependency")
    schedules = [(first, "hourly", 3600), (second, "hourly", 3600), (second, "daily", 86400)]
    if args.third:
        require(check(args.third, head, second) == [args.second], "missing weekly dependency")
        require(git("diff", "--name-only", second, head) == "weekly.json", "unexpected weekly changes")
        schedules.extend([(head, "hourly", 3600), (head, "daily", 86400), (head, "weekly", 604800)])
    for rev, name, seconds in schedules:
        data = json.loads(git("show", rev + ":" + name + ".json"), object_pairs_hook=list)
        require(data == [("everySeconds", seconds)] and type(data[0][1]) is int, "unexpected schedule")
    require(git("rev-parse", "refs/heads/work") == live, "head changed during verification")
    print("PASS independent Git, dependency, reports, receipts and downloads")
