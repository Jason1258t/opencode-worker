---
name: quality-offline-acceptance
description: Repeat the isolated OCW objective-quality CLI acceptance without model requests, production SQLite, keys or queue changes.
---

# Isolated objective-quality acceptance

Use for offline regression of `ocw quality catalog/evaluate/show` and `/stats/quality`.
Follow the workspace's [dev-session](https://github.com/Jason1258t/tfc-plans/blob/main/.claude/skills/dev-session/SKILL.md),
[ship](https://github.com/Jason1258t/tfc-plans/blob/main/.claude/skills/ship/SKILL.md) and
[ocw-report](https://github.com/Jason1258t/tfc-plans/blob/main/.claude/skills/ocw-report/SKILL.md) skills for task ownership,
delivery and report attachments; this skill only defines the isolated acceptance.

## Run

1. Select the candidate's own opencode-worker worktree on Node >=24. Record its full SHA
   and clean/dirty state. Do not substitute historical source for current main or replace
   `quality-runner.mjs`. The portable source is task #1013 attachment
   `file:TbuR6lXr4sSHcUhCY8XS`, `acceptance.mjs`, historical source
   `78445d8d1c1aa4b679c234414700c3bb9e78d1ab`. PR71's final merge is
   `e186ae391e2e9229e0f18eaa1d45410210f3dd80`; these are distinct revisions.
2. From the candidate run:

   ```sh
   QC_REPO="$PWD" node test/quality-offline-acceptance.mjs
   ```

   The script creates disposable HOME/config/SQLite, clears inherited environment,
   denies fetch in every CLI subprocess (including rejected inputs), bounds CLI execution
   to 15 seconds and allows only loopback HTTP in the parent. It requires no API client,
   key, worker, tracker or model. No fixture response executes as code.

3. Require exit 0 and exactly **20** checks. Read the printed evidence directory:
   `verdict.json`, `ledger.json`, `provenance.json`, `cleanup.json`. Confirm
   `scratchRemoved=true`, source/candidate/script/module hashes and clean candidate state.
   Attach only these synthetic files plus command logs to the task using `dev_file_put` with `report=true`; never attach SQLite, source response files, HOME or real archives.
   Attachments belong in the tracker, not Git. Remove retained evidence after upload if
   no longer needed. On failure inspect the assertion and cleanup receipt; do not lower
   assertions to force success. Re-run after fixing the candidate or reviewed protocol drift.

## Required assertions

The 20 groups cover positive answers; identical replay; negative answers; 429 retry
with distinct physical history and `firstAttemptPassed=false`; five error classes
(timeout/network/server/tool/unknown); partial timeout/hash; cancellation; partial
coverage; caller-recorded-unverified; changed runId rejection; physical-id collision;
dataset hash rejection; retry-index rejection; hashes without raw responses; zero
generation/outbox; HTTP auth 401, foreign Origin 403, saved retry 200 and missing run 404.
Catalog/version/evaluator hash and no holdout are additional preconditions.

The 20 groups exercise recorded input, not actual runner dispatch. For changes to
`quality-runner.mjs`, also recover and review the **23** runner fixture assertions from
#1013 `file:aHoQffoEel4TqRNIflEj`, `ocw-quality-runner-acceptance.mjs` against current
contracts. Run only in disposable HOME/SQLite; its local HTTP dispatch, crash/recovery,
pre-cancel, partial-body and provenance checks complement rather than replace the 20.
Neither count is a count of provider calls.

## Evidence boundary

Always report **synthetic**, `qualityMeasured=false`, `modelQualityScore=null` and zero
model requests. `sourceKind=recorded` remains `caller-recorded-unverified`.
`runner-observed-fixture` proves a local fixture observation only. Do not infer model
quality, provider success, live attribution or rollout from these results. Never access
production DBs/archives, change keys/queue/pause/Chromium, enable listeners or send model
requests as part of this procedure. Coordinate any separate live rollout with its owner.
