# Implementation plan

1. Criterion 1. Extract `validPullIdentity` and `isCandidatePull` in `src/queue.ts` and reuse them in `eligible()` and `inspectSource()` in `src/candidate.ts` so queue ingestion and planner inspection enforce one candidate-validation flow.
2. Criteria 2, 3, and 5. Add `runOrderedWithConcurrency()` in `src/concurrency.ts` with sliding-window bounded concurrency, `maxAhead` lookahead limiting, strict index-order consumption, `AbortController` early-exit cancellation, synchronous drain re-checking (`draining`, `drainRequested`, `settled[commit]`), and `shouldSkip` re-evaluation during ordered consumption before propagating speculative errors.
3. Criteria 3 and 4. Export `PullCache` and `pullCacheKey` from `src/candidate.ts` and extend `inspectSource()` with optional `{ pullCache, signal }` options to reuse fetched pull payloads within a planning pass and halt follow-up file pagination when aborted.
4. Criteria 2, 3, and 4. Refactor `Worker.nextPlan()`, `Worker.inspectIndividualCandidate()`, `Worker.fillPlan()`, and `Worker.repairPlan()` in `src/worker.ts` to use `runOrderedWithConcurrency` + `createLimiter(inspectConcurrency)`, separate read-only inspection from commit-time side effects, share `PullCache`, memoize `priorReady` by `parent.id`, overlap `branches/develop` with `openPRs`, run independent `sourceCI` and `changesRequested` checks concurrently, and re-read `pulls/{num}` once when `mergeable === null`.
5. Criterion 6. Add unit and planner concurrency tests in `src/concurrency.test.ts` and `src/worker-concurrency.test.ts` covering sliding-window throughput, early-exit cancellation, pull reuse, `mergeable === null` conflict re-reads, deterministic out-of-order consumption, drain deadlock prevention, and `shouldSkip` error suppression. Run all CI parity checks locally and keep spec records synchronized.

Keep admission and repair selection in the ordered consumer of `fillPlan`. Exercise the case where a later file list finishes first and the first PR fills the batch.

Use persisted batch and recovery states to restrict planning and dashboard availability. Keep pending CI retries exclusive. Verify restarts, manual queues, timeout and terminal release.

## Isolated waits and recovery admission

Use the newest actionable project reservation while retaining all per-source exclusions. Record Loop waits only during ordered consumption. Attempt a verified recovery before considering fresh work. For a split timeout, bind the repair to the original task, exact revision and review evidence. Recheck current ownership and use the durable delivery receipt. Preserve all other timeout and approval guards.

Reuse ordered candidate evaluation for a bounded second pass over current direct recoveries. Require fresh admission and the existing claim checks before dispatch. Keep the preferred recovery first on each tick.

## Maximum simultaneous project progress

Track active checks and new dispatch attempts per repository. Recompute free slots and quota order on each settlement. Reserve capacity for unfinished plans only until a durable batch takes over. Release each repository independently so Loop can advance. Use the existing coalesced worker wake after completion or new Loop approval. Verify slow peers, overlapping polls, restarts, pauses and reduced limits. Deploy worker and dashboard together after verification.

## Shared project turns

Admit work from the complete registry through a single SQLite transaction shared by worker and PC. Rotate on dispatch and refill from waiting projects. Count execution separately from reservations.

## Independent task selection

Reproduce the production case with queued and waiting PR repairs. Keep each PR reservation in place and distinguish it from a live project claim before task selection.

## Independent PR review and evidence renewal

Record independent review candidates with the last confirmed board. Check availability twice, including inside the PC transaction. Count the additional read-only session in usage and show both actions together.

## Shared project and review workflow

Retire the stored integration mode. Migrate active selections by repository and workspace, preserving leases. Pass the selected heads and base to the permitted GitHub writer. Validate the combined tree and keep the existing CI and PC gates on the published candidate.

## Independent integration checks

Resolve the integration gate and fallback from operator configuration. Inject the gate into the worker and keep all scheduling, persisted pauses and merge checks in the coordinator.

## Project identity and capabilities

Read verified bindings in persisted turn order. Revalidate the current workspace and workflow identity at execution. Compare the same workload under different names and enrollment histories, then vary one permission and check that only the corresponding action changes. Keep queue ownership independent of review adapter and CI implementation.

## Unpublished selections and turn refill

Use the batch store and normal worker recovery pass to reconcile previously unpublished selections. Verify GitHub branch and PR history and guard the exact local attempt in the write transaction. Fence GitHub publication before the ref write. Keep branch synchronization behind live approval and a durable effect. Exercise worker scheduling with the SQLite project planner enabled, including a finishing check and temporary claims. Verify locally, then inspect the deployed planner and recovery records separately.

## Automatic progress after review

Use the existing recovery pass and transaction guards for old holds. Filter project ownership consistently in the worker, Loop and dashboard. Check failed originals against live GitHub before returning to selection. Match the workflow matrix as data without evaluating expressions. Exercise the planner with SQLite and mocked GitHub, then verify production independently with worker receipts and GitHub jobs.

## PR capacity

Separate project ownership from PR capacity in project-planner.ts. Keep task-only claims local, retain PR leases and recheck both kinds of work at PC pickup. Test full capacity, pause and resume, pending sends and an independent review beside a task with the limit set to one.

## Oldest actionable PR in each project

For criterion 17, collect createdAt in Metrics. Order visits, PC offers and approved candidates within the existing scheduler. Keep the existing REST jobs ordered by creation.

For [18](spec.md#holds-and-individual-selections), reconcile the individual selection and admission in SQLite. Check the operator hold by PR number and the review decision by head. Exercise restart, a new head, an expired wait and an unrelated candidate while preserving independent claims.

For [19](spec.md#automatic-task-starts), count linked open sources in the advice inventory before automatic dispatch. Exercise a duplicate link, a draft, a closed PR, a custom threshold, zero and a full Loop queue. Vary batch size independently. Show the wait and PR age in the dashboard. Use in-memory SQLite fixtures and simulated GitHub responses.

## Finishing approved PRs

Follow-up authorized by Fran. Relate the latest review receipt and GitHub check summary to each current task and head in LoopCycle (20). Consume scheduling hints only on inspection. Split passive synchronization delays from accepted updates at the protected writer, using the existing durable block and admission transaction (21). Finish individual selections promptly and keep the group collection window (22). Verify through simulated reviews, SQLite restarts and CI transitions, then compare production merges against the pre-deployment inventory.

For criterion 23, cover the observed 59-comment discussion and the next page for long-lived PRs. Read bounded comment pages, validate identity and reject incomplete evidence at the writer. Keep the existing review timeout for genuinely unanswered requests.

For criterion 24, isolate the exact FORBIDDEN field path, retry the same page without the rollup and remember that capability per project for 15 minutes. Reuse the ordinary review and required-job paths.

## Individual review and grouped line limits

Fran authorized the single-PR exemption and retained the multi-PR limit. Remove source exclusions in REST, GraphQL and patch routing. Apply the budget to multi-source planning and commit validation, with separate errors for unverifiable totals (25). Share the isolation rule between ordinary work, Loop and retries. Preserve the configured worker delay, report individual processing in the panel and retire size-only recovery in [managed CI](../2026-12-23-managed-ci/spec.md#recover-stalled-tasks) (26).

## Protected paths and change risk

Fran authorized risk-based review of noncritical paths. Separate path integrity and critical exclusions from changes requiring a patch. Share hunk validation with review preparation, check metadata structurally and screen script effects before the normal scope review (27). Let inventory report pending evidence, verify the source and immutable comparison, and check blob identity in both integration paths. Cover incomplete evidence, mixed PRs, concurrent edits and substitutions (28).

## Finishing after develop advances

Fran authorized prioritizing completion in all projects. Observe the repository ref during inventory, independently of each PR's base. Treat a changed tip and a superseded PC offer as one-shot scheduling hints in LoopCycle (29). Use the exact newly created review receipt to defer unrelated repair dispatch during this pass, including after a selected branch changes head. Keep the writer and review authorization paths intact (30). Cover multiple imports, stale offers, denial of optional metadata, alternating bases, blocked work, repair ordering and live checks.

## Loop discovery and project turns

Keep a local project lock while checking linked PRs. Recheck the current snapshot and claim SQLite capacity when sending an effect, committing a new group or requesting individual fallback CI. Preserve existing receipt replay and the PC pickup transaction. Release temporary capacity on every exit. Exercise a competing PC claim, a limit reduction and four simultaneous projects. Update operator and dashboard guidance, then verify the worker and UI together.

The first rollout exposed offers that expired during a PC reconnect with no further base change. Apply the existing PC deadline to the same completion priority (32). Distinguish expiry from a superseded base. Do not key priority on the renewal timestamp. Preserve the current-head filter and exercise invalid, live, manual and repeated offers in the planner.

## PC pickup after a worker rollout

Fran authorized a 15-second retry for an unavailable queue (33). Separate the PC reviewer's retry decision from the last message logged by concurrent reviews. Test failed pickup, recovery and long pauses with simulated responses. Update the operator guide. After merge, replace the standalone reviewer between jobs and verify the service. The worker image excludes the PC tools.

## Completed reviews without a verdict

For criterion 34, distinguish the terminal response inside the existing bot and commit checks. Leave the public state unknown and preserve the evidence digest. Use the passive hold path to release the selection while keeping all merge gates. Test the persisted selection after a tick with completed, running, malformed, incomplete and cached running reviews.

## Clean reviews after a develop sync

Fran authorized keeping the Codex approval when the PR's own change is identical and `develop` did not touch the same files (35). Take the reviewed commit from the trusted bot's clean summary, compare immutable trees in `carried-approval.ts` and store the result by head, base and reviewed commit. Use the same evidence before requesting a review and in the final merge check. Leave scope, Loop admission, CI and the manual path unchanged.

## One PR or batch at a time

Record one selection per project before dispatching reviews. Check membership when offering and claiming work, including PC pickup, queued manual requests and the external batch writer. Verify the complete set of PRs and heads before publication. Check the selection for Dependabot dispatch and PC pickup. Distinguish an outstanding request for human approval from an active review. Track completion separately for a live review, CI and an uncertain merge so one cannot prolong or release the others. Reconcile active reviews, CI and uncertain writes after a restart. Verify the order of selection, review, CI and merge from dispatch records for two projects, with both individual and grouped work. Keep the protected writer responsible for the pre-review synchronization (37) and the existing checks for reusing a GitHub review (35).

On each Loop poll, record in `project_selection_idle` the first time Loop cannot advance a project and clear it when it can. Skip the poll during a Stitch backoff. Readers outside the cycle use `liveSelection`, which ignores a selection once the project has been idle for 15 minutes, unless a batch is integrating. Give the block for an unconfirmed protected write a `retainUntil` deadline and let `retainsTurn` decide retention in the cycle and in `defersPR`. Stamp a deadline on holds saved without one, because manual holds are never inspected again.

## Follow-up to the review of 0925b09b

Recheck manual actions against the live selection before each protected write. Count unanswered protected posts consistently across the dashboard and planner. Compare direct review commands with bot activity before carrying an approval. Reserve capacity for compatible peers before review, track source checks and split checks by exact revision, record Loop availability per project and collect sent dependency opinions independently of new dispatch.

Keep the expected batch size while checking a surviving source after withdrawal. A read of its CI is allowed even when approval has expired. Compare direct commands to the exact local receipt before treating them as independent requests. Recheck the wait reason when a selected commit changes.

## Follow-up to the review of 5026b3c2

Read the local receipt once after GitHub feedback arrives. Separate the veto on carrying approval from the one-hour wait for a maintainer command. Persist a last observation for each pending operation and allow a reconciliation pass after a long restart. Keep the dashboard explicit about the manual merge guard.

Check direct commands on the first read and the final review preflight, independently of eligibility for approval reuse. Expired commands still prevent reuse but no longer change the evidence for a fresh second opinion.

Use the current head’s summary to date the response when earlier summaries remain. Keep the existing refusal of ambiguous current-head summaries.

## Prefer finished checks and approvals

Use the existing GitHub rollup, review receipts and Loop admission for the current revision to order the next selection in LoopCycle. Check known base mismatches and retain one-shot revalidation and rotation. Choose peers before dispatch from the same stage without the collection delay for ready PRs. Keep the writer's independent verification, project rotation, current turn and deadlines. Update operator guidance and the approved PR row in Tareas.

## Priority follow-up for #436

Keep the pending collection in ProjectBatch across unrelated inspections. In LoopCycle separate observed progress, verified review receipts and PC offer expiry. Apply the same evidence checks before grouping older snapshots. Exercise criteria 17, 20, 29 and 32 with simulated polls, including a renewal and a CI transition outside the inspection budget. Share the approval predicate between scheduling and the dashboard.

Bind the same priority test to the projects, maintainer and combined roles. Exercise the same fixed individual turn on both split workers. Record a passive remote result check just like other inspections, then verify that the next cycle reaches the remaining PRs.

## Priority evidence after #436

Store the Claude base at dispatch and repair old receipts on exact replay with the same compare-and-set used for votes (20). After a rollup-only denial use scoped, time-limited Actions reads on the full and incremental inventory paths (24). Validate the configured project jobs, managed workflow or both orchestrator workflows. Exercise stale and unavailable evidence, both worker roles and a compatible batch.

## Review follow-up for #460

Resolve required jobs from the verified project configuration before granting an Actions hint (24). Track whether the project declared its jobs independently of any gate or workflow override. Keep merge defaults unchanged. Keep the three concurrent lookups and six-second budget. Rotate the first group by PR number per project after timeouts, independently of GitHub response order and the planner's selection order (20, 24). Use explicit environments in tests and a controlled deadline to exercise repeated timeouts. Share the Claude receipt identity check between timeout handling and exact replay (20).

## Skipped checks and selection priority

Read check names, execution results and commit statuses with the existing inventory queries. Share the required job list with Actions. Reject incomplete results, isolate optional field denials and refresh priority even when only job conclusions change. Store verified hints separately from legacy aggregate-only evidence. Exercise the same selection with both roles, including approvals and compatible peers (20, 24).

Preserve workflow paths and job names through both priority checks. Share the job outcome rules while validating each API's evidence separately. Exercise explicit denial of the rollup state and workflow metadata. Test each role with the exact required jobs and vary just one conclusion (20, 24).

## Idle recovery and live selection

Resolve the project owner in one worker method used by `nextPlan` and the dashboard reservation. Skip a recovering batch whose rows are all queued reviews when the live selection names none of its PRs. Keep the existing per-source reservation, retry sources and selection checks unchanged. Cover the idle owner, pending CI and an owner inside the selection in `src/scheduling.test.ts`, then replay a production snapshot with writes blocked.

## Scope retries after routine errors

Reuse the durable scope receipt for unavailable evidence. Preserve verdicts and the evidence hash across concurrent operations.

## Recover project capacity

Reproduce stalled turns from a failed combined CI, an incomplete comparison and a task started over a selection. Guard the shared scheduler, separate branch synchronization from review, reconcile the exact failed integration and persist its individual queue. Verify the required jobs, pending reviews and operator holds on the sources and integration again if CI recovers. Match pinned replacement jobs to the exact run, owner and routing expression. Retry an explicitly refused close only after backoff. Test concurrent projects, manual orders, changed heads, missing checks, pending reviews, ambiguous writes and restart boundaries.
