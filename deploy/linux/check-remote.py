"""Read-only proof of a private cabinet delivery chain. Run on the authorized Mac."""
import argparse
import hashlib
import json
import re
import subprocess
from urllib.parse import urlparse
from urllib.request import build_opener, HTTPRedirectHandler


class Direct(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def require(condition, detail):
    if not condition:
        raise SystemExit(detail)


def ident(value):
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}", value), "invalid identifier")
    return value


def panel(path, raw=False):
    with build_opener(Direct()).open(args.panel.rstrip("/") + "/api/v1/" + path, timeout=15) as result:
        require(result.status == 200, "panel unavailable")
        content = result.read(16 * 1024 * 1024 + 1)
    require(len(content) <= 16 * 1024 * 1024, "response too large")
    return content if raw else json.loads(content)


def github(path):
    data = subprocess.check_output(
        ["gh", "api", "--hostname", "github.com", "--method", "GET", "repos/" + args.repo + "/" + path],
        timeout=20,
    )
    return json.loads(data)


def check_destination(repo, base_branch, initial, branch, parent, pull):
    pr = github("pulls/" + pull)
    require(pr["state"] == "open" and pr["head"]["sha"] == parent and pr["head"]["ref"] == branch and
            pr["base"]["ref"] == base_branch and pr["base"].get("sha") == initial and
            all(pr[key]["repo"]["full_name"] == repo for key in ("base", "head")), "PR changed")
    require(github("git/ref/heads/" + branch)["object"]["sha"] == parent, "branch changed")
    require(github("git/ref/heads/" + base_branch)["object"]["sha"] == initial, "base changed")


def check():
    origin = urlparse(args.panel)
    require(origin.scheme == "https" and origin.netloc and not origin.username and
            not origin.query and not origin.fragment and origin.path in ("", "/"), "invalid panel origin")
    require(re.fullmatch(r"[A-Za-z0-9_-]+/[A-Za-z0-9_-][A-Za-z0-9_.-]*", args.repo), "invalid repository")
    profiles = [p for p in panel("repository-profiles")["items"] if p["projectId"] == ident(args.project)]
    require(len(profiles) == 1, "profile missing")
    profile = profiles[0]
    require(profile["repository"] == "https://github.com/" + args.repo + ".git", "wrong repository")
    branch = profile["remoteBranch"]
    require(branch.startswith("forge/") and branch != profile["branch"], "wrong target")
    require(args.base == profile["commit"] and re.fullmatch("[a-f0-9]{40}", args.base), "wrong initial commit")
    parent, previous, pull = args.base, None, None
    for task in args.tasks:
        path = f"projects/{args.project}/tasks/{ident(task)}"
        card = panel(path)
        require(card["taskId"] == task and card["projectId"] == args.project and card["status"] == "done",
                "wrong card or incomplete task")
        require(previous is None or previous in card["fields"]["dependsOn"], "missing prerequisite")
        attempts = panel(path + "/attempts")
        done = [a for a in attempts["items"] if a["status"] == "completed"]
        require(not attempts.get("nextCursor") and len(done) == 1 and done[0]["taskId"] == task and
                done[0]["projectId"] == args.project and done[0]["generation"] == card["generation"],
                "cannot identify confirmed generation")
        attempt = done[0]
        worker = "workers/" + ident(attempt["workerId"])
        report = panel(worker + "/reports/" + ident(attempt["reportId"]))
        require(report["verification"] == "passed" and parent in report["summary"] and
                report["attemptId"] == attempt["attemptId"], "wrong verification")
        package = report["packageId"]
        files = [f for f in report["artifacts"] if f["sha256"] == package]
        require(len(files) == 1, "package missing")
        patch = panel(worker + "/artifacts/" + ident(files[0]["artifactId"]) + "/content", True)
        require(hashlib.sha256(patch).hexdigest() == package, "package mismatch")
        actions = {}
        for receipt in report["receipts"]:
            require(receipt["status"] == "confirmed", "unconfirmed action")
            if receipt["kind"] in ("merge", "branch", "pr"):
                require(receipt["kind"] not in actions, "duplicate receipt")
                actions[receipt["kind"]] = receipt["evidence"]
        require(set(actions) == {"merge", "branch", "pr"}, "missing receipt")
        commit = actions["branch"].split(" ")[-1]
        require(re.fullmatch("[0-9a-f]{40}", commit) and actions["branch"] == f"refs/heads/{branch} {commit}",
                "branch mismatch")
        link, sha = actions["pr"].split(" ")
        number = link.split("/")[-1]
        require(re.fullmatch("[1-9][0-9]*", number) and sha == commit and
                link == f"https://github.com/{args.repo}/pull/{number}" and pull in (None, number),
                "PR mismatch")
        obj = github("git/commits/" + commit)
        require(obj["sha"] == commit and [p["sha"] for p in obj["parents"]] == [parent] and
                obj["message"].strip() == "Package SHA-256 " + package, "wrong remote commit")
        tree = obj["tree"]["sha"]
        require(actions["merge"] == f"refs/heads/work {commit} tree {tree} sha256 {package}", "wrong tree")
        print(task, attempt["attemptId"], commit, package, link)
        previous, parent, pull = task, commit, number
    check_destination(args.repo, profile["branch"], args.base, branch, parent, pull)
    print("PASS remote ancestry, verified trees, package downloads and one open pull request")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("panel", "repo", "project", "base"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("tasks", nargs="+")
    args = parser.parse_args()
    check()
