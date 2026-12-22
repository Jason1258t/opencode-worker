# Workspace snapshot v1

Optional `workspace` object: `schemaVersion:1`, `pre`, `post`, `consultation` arrays (maximum 20 each); `weekly` object or null; `repair` and `archive` are `{status:'unpublished'}` until a trusted receipt publisher exists.

Each observation: `{project,queueId,queueGeneration:number|null,attemptNumber,observedAt,finding,source}`. Source is controller-pre/controller-post. Findings are an explicit known enum. Consultation additionally `{nextAction,requiresGrant:true}` from known controller advice; never execution. No arbitrary text, paths or grants.

Weekly: `{jobId,status,intervalMs,nextRunAt,lastAudit:null|{observedAt,complete,projectCount}}` from the exact config-bound existing scheduler job. Absent audit remains null; manual operator reports do not become scheduler facts. No argv/stdout/project paths. Snapshot collection time never substitutes observation time.

Empty arrays mean no published observations, not clean workspaces. Absent workspace means old producer. Pre is captured in controller-owned attempt metadata at audit time, not parsed from runner journal. Post is read only from durable controller attempt_results.

Weekly additionally: lastRunAt nullable; lastRunStatus unknown/succeeded/failed/partial. lastAudit includes counts whitelist active/protected/resumable/dirty/unmerged/cleanMerged/unavailable, unavailableProjects and unknownCounts:boolean. Malformed counts force partial; times derive lastResult.finishedAt.

Pre capture rereads the current running attempt after the asynchronous audit, matches generation/number/unit/directory and preserves concurrent markers. Pre generation is captured with that observation. Post generation requires matching protected result provenance; unknown identity stays null. Candidate tasks are selected by saved attempt/audit/creation timestamps, never queue order or snapshot clock.

Native weekly counts are sparse: an own plain counts object, including empty {}, denotes known zero omitted categories. A valid alias references a real non-alias project row; unavailable errors remain unavailable. Missing counts, invalid rows/aliases, dryRun other than true or truncation above 10000 projects produce unknown/partial.
