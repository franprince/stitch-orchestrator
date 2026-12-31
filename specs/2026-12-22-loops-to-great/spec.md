# Run Stitch Loops until Great

Status — Done

Fran requested automatic operation across projects, model decisions on suggestions and finished tasks, repairs with fresh review, cancellation of obsolete work, synchronization with Stitch and another run of each drained goal until Stitch reports Great. The request covers design and implementation. Live deployment and changes to repository permissions are separate operations.

## Problem and inputs

Previously, configured projects, the orchestrator and saved imports could disagree about membership. The migration pins the verified workspace of each participating project. The dashboard, PC and worker all read the resulting registry.

Inputs include the selected workspace, repository and develop branch, the goal's health and generation, active insights, alternatives, tasks and artifacts, current GitHub changes, reviews and CI, pauses, limits and durable receipts. Outputs include verified Google requests, model verdicts, review and repair work, merges to develop, feedback and per-goal progress.

## One import registry

Every participating project must have a persisted import record. The [batch planner](../2026-12-25-batch-planner/spec.md#one-planner-for-all-projects), Loop, PR synchronization, review queues, PC workers, CI, maintenance and dashboard use the same persisted membership. Keep one current association between a canonical repository and a verified Stitch workspace. Resolve trusted renames against the same identity.

1. Use the same owner, repository, workspace, branch and authorization checks for migration, manual import, reimport and restart. Accept a unique matching workspace. Keep ambiguous, conflicting, inaccessible or stale associations out of dispatch and show why. Preserve read-only access where permitted until the workspace targets `develop`. Discovery alone never opts in an unrelated repository.
2. Migrate the four existing server projects and the orchestrator through the same verified import process as Bookmark Save. Reconcile the saved Bookmark Save import. Reuse the established association when it matches. Preserve active work, settings, pauses, history, limits, provider credentials by reference and delivery receipts. Make migration and reimport idempotent. Keep an existing approval valid only for its original evidence and expiry. Repeated imports cannot duplicate work or reset budgets.
3. Use legacy settings such as `ENABLED_REPOS`, `BATCH_REPOS`, workspace variables, built-in names and self-discovery only to migrate existing membership. Once migrated, the import record is authoritative. No hidden fallback may re-add a removed repository or grant a turn. Release permissions remain separately controlled.
4. Give every import the same settings, pause, removal and reimport lifecycle. Revalidate the association and current authorization before reserving work and before external changes. On removal, stop new claims, invalidate queued work and reconcile any outstanding attempt without replaying it. Preserve history and leave the remote workspace intact. Explicit reimport requires fresh validation.
5. Test a migration from four server entries, one self-discovered workspace and one saved import. Verify exactly six unique records and the same membership on every consumer. Repeat after restart, a rename, a duplicate import, a conflicting binding, paused work and removal during PC pickup. Verify a new import participates without editing a fixed list.

## Acceptance

1. Each verified import enters the loop automatically, including on restart. Show a reason for waits. Retire Manual mode and its persisted exclusions. Only an operator pause or exhaustion of credit suspends automation. Preserve explicit pauses, quota limits, branch validation and fresh repository evidence. An unsafe action waits for new evidence without stopping other work. Do not expand release rights.
2. Decide start, discard or wait with a model for each actionable set of alternatives. Verify currency before spending and again before acting. Exclude unavailable options and duplicates. Use a shared dashboard-adjustable budget of 48 automatic model requests per rolling 24 hours, counting selection, review, escalation and uncertain sends, cool down after unproductive runs, expose usage and reuse decisions only for matching evidence. Isolate project failures and rotate scarce slots.
3. A submitted task occupies capacity until reconciled. Request missing proposals. Confirm actionable state with Stitch and keep uncertain writes reserved across restarts. A confirmed rate limit allows delayed revalidation.
4. Review a finished task against the current change and base. A merge to develop requires current model approval, write authority and the [CI rules for the authorized integration path](../2026-12-23-managed-ci/spec.md#integration-gate). Only a direct Loop merge outside batch integration may proceed without CI, under criterion 15. A fixable rejection goes back for a targeted repair and a new review. A changed revision, uncertain approval or skipped check cannot inherit approval.
5. If current evidence shows a task lost its value, stop local work, request a stop for the exact obsolete task, preserve its history, flag unconfirmed stops, archive finished obsolete tasks, close only the verified associated unmerged PR and dismiss the corresponding insight in Stitch. Resolve integrated insights. Confirm remote state and surface incomplete synchronization. Never infer cancellation from a local status or delete unrelated work.
6. Requeue only the specific drained goal. Include unfinished assessments, task orders, repairs, PRs and unsynchronized results in the drain test. Suppress concurrent generations, duplicates, uncontrolled retries, blocked goals and new work after Great. Treat only a numeric +3 as Great. Finish existing work at +3 and resume on a lower score. An empty list alone is never success.
7. Demonstrate mixed projects, quota exhaustion, a restart mid-cycle, failure recovery, obsolete work, changed commits, synchronized merge and a repeat generation stopping at Great using offline clients. Run repository quality gates without production credentials.

8. Show observed provider quotas and remaining units separately from the shared model budget, task capacity and batch sessions. Identify unavailable readings and never send paid probes. Fran added this requirement during implementation.

## Evidence

- The [Google v2alpha discovery document](https://jules.googleapis.com/$discovery/rest?version=v2alpha) reviewed on 2026-12-22 reports goal health from −3 to +3. It names +3 “Very healthy”. The UI wording “Great” needs a mapping. Unset means unassessed. Goal states include ANALYZING and CREATING_ASSETS. The API can generate insights for named goals, report the last execution and generate assessments for named insights.
- The same contract exposes dismissal and resolution with etags. Task state is output-only. A task can receive a message, be archived or be deleted. Deletion has no documented guarantee of stopping execution.
- [How loops run](https://stitch.google.com/loop/docs/how-goals-run) describes independent scheduled runs. [Run tasks](https://stitch.google.com/loop/docs/run-tasks) describes follow-up commits, messages and automatic CI fixes. A task can also produce a completion message without a PR.
- Before changes, offline tests reproduced an ignored import, a rejected settings change, two starts for the first project while others waited, a billed request for a stale option and a 429 that became a permanent manual start. The public health endpoint measures the worker tick. It does not certify Loop progress or disclose historical spending.

## Boundaries and uncertainties

Use Google's documented v2alpha operations. Distinguish remote cancellation from archival or dismissal. Do not fabricate completion, bypass an operator hold, merge without permission or change production deployment policy. A project with missing access or an unverifiable check must identify the missing prerequisite while independent work continues.

## Spec refinement

Status: completed

Settled in round 1 — Selected projects may integrate reviewed Loop changes under criteria 4 and 15. Apply a shared rolling budget and cooldown. Preserve task history and report unconfirmed stops.

Settled in round 2 — Remove Manual mode. Preserve explicit pauses and stop new spending at the credit limit. Great is +3. Finish existing work and resume if the score drops. Default to 48 automatic model requests per rolling 24 hours.

Fran confirmed the revised spec for implementation. Native Stitch runs, batch session quotas and model API calls are different units. The request budget counts direct model calls. The dashboard must distinguish them. The worker will not change Google’s own schedule. A stop request is not proof of termination.

## Follow-up on 2026-12-23

Fran approved extending the PR review stage to use subscription routines, preserving the API cap and avoiding repeated assessments. The worker had zero active batches while 28 PRs appeared active. All 28 needed a Loop review and the rolling API budget included historical usage. The review stage must distinguish an available Claude subscription from a paid inference key.

9. For each import configured to use Claude, send a scoped routine the exact repository, PR, head, develop commit, review role and limited task context. Preserve existing Opus integrations and support the same per-project routine configuration on every import. Only an independently correlated result may be used. A trigger response alone never authorizes a write.
10. Persist the review claim before dispatch. Resume pending work before starting competing reviews. Reuse a verified opinion only for unchanged evidence. Changed commits or material findings need fresh review. Preserve scope restrictions, distinct Codex requirements, CI, pauses and release boundaries.
11. Allow unlimited daily subscription sessions with operator pauses and concurrency intact. Enforce the rolling limit on every direct model call, including fallback and conflict fixes. Do not allow extra calls beyond the limit. Show a queued routine, an active session and an exhausted API budget distinctly.
12. Verify offline first. Fran authorized updating the four existing Opus routines, adding the two missing review routines, configuring their triggers in Dokploy, shipping through a checked PR and deploying manually. Never store credentials in the repository.

13. During rollout GitHub returned older develop snapshots for 29 of 30 open Bookmark Save PRs. An old snapshot may proceed only when GitHub proves it is an ancestor of the live target. Review against the exact live develop SHA, keep the full concurrent patch check, and revalidate both the current tip and the PR before any write. Divergence, missing evidence and stale CI stay blocked.

14. A verified wait must not consume another subscription session after an unrelated target change. Recheck the task, PR head, proposal, concurrent changes and findings. A hold can only block work. Never reuse approval, scope permission or a repair instruction across bases.

15. For the direct Loop exception in criterion 4, require no declared workflow, no required checks, no outstanding required review and complete, empty inventories of Actions workflows, runs, checks and commit statuses. If GitHub explicitly denies REST access to checks or statuses, an independent, error-free GitHub PR summary may establish their absence only when the catalog and runs are empty and every available read agrees. Verify the repository, open PR, source branch, head, live develop and clean merge state again before merging. Missing, stale or contradictory evidence keeps the PR visibly blocked without repeating a paid review.

## Autonomous PR decisions

Fran requested unattended decisions, fixes and closure for the configured routines and their existing PRs. The subscription budget and the checked deployment process remain in force.

16. A verified full routine review must decide whether to advance a useful change, request a concrete repair in the original Stitch task or discard an obsolete, duplicate or demonstrably nonviable proposal. A lack of configured CI or an old visual report alone does not establish a defect. An inconclusive check, prompt, timeout or stale result cannot authorize a merge or closure. Only the orchestrator acts on the source PR.
17. Revisit a previously verified wait once under the new contract. Keep completed approvals, repairs and live dispatches pinned to their evidence. Allow an autonomous decision on idle machine holds without overriding operator pauses, active integrations, ambiguous writes or required CI. Protected changes must be reduced to a safe proposal or declined. Preserve the owner, repository, task, revision and branch checks before acting.
18. Deploy the change after testing and check the installed routine instructions, provider accounting and actual decisions. Do not change account permissions or enable parallel repair agents.

19. Live verification found that a task under repair disappeared from the automatic queue as soon as Stitch marked it active. Show verified active work and eligible failed tasks under their current processing status. Keep merge admission restricted to completed tasks with fresh approval.

## Parallel subscription reviews

Fran asked to use more subscription concurrency without duplicate assessments. Production selected one review per project and three per poll. An empty result on Bookmark Save #46 monopolized the project. Existing authorization covers the worker, tested PR, merge and checked deployment.

20. Keep one writer per project across Loops, reviews, repairs, CI, dependency updates and releases. Reconcile existing tasks and sessions without duplicating them. Count active tasks against the Loop limit only. A confirmed independent PR review alongside a task uses one PR turn. Keep the global subscription review limit of twelve.
21. Resume all matching sessions, including out-of-order completion. Maintain a separate dashboard status for each PR. A missing or invalid reply must never authorize action or cause a repeated fire. Preserve exact evidence, head, base, task and role checks. A changed target or material finding still requires a fresh decision.
22. Test saturated and partially stalled queues, restarts, independent completions and spending. Check live distinct sessions, receipts, merges and key usage after deployment.

## Subscription task selection

Fran authorized extending the existing six routines to select new Stitch work, retaining API limits, merging, deploying and checking the result. The rolling API window currently prevents new selections despite available subscription capacity.

23. Prefer the repository's Claude routine for selection even with API credit available. Keep direct calls metered for projects without a routine. Do not switch to a paid key when a configured routine fails. For configured projects allow native Stitch assessment and generation at zero API credit. Preserve pauses, task capacity, queue priority and goal eligibility.
24. Send only screened decision context. A routine chooses one viable alternative, discards a redundant group or defers. Only the worker may act. Bind the result to the repository, exact session, unique request, empty commit and original parent. Verify the current group, evidence, goals and task state before acting. Keep unknown sends reserved and share the hourly trigger limits with reviews.
25. Show separate budget and selection status. Preserve all existing modes and credentials. Test offline, then verify a real selection and API counters in production after a checked release.

## Codex subscription fallback

Fran authorized Codex overflow for PR reviews, preserving subscriptions, avoiding duplicate reviews and API spending, and shipping the tested change. The signed-in workstation can use the existing private CI SSH route. The server must never receive ChatGPT credentials.

26. Offer a full PR review or PR scope check to Codex only on a confirmed Claude trigger rate limit or exhausted hourly allowance. Keep Claude primary. Never infer exhaustion from ordinary concurrency, permissions, a timeout, a missing result or a negative decision. Selection, integration batches and independent GitHub opinions retain their own rules.
27. Use one durable reservation per exact review across providers. Only one worker may claim it. An unclaimed offer can return to Claude. A claimed review with unknown outcome cannot be sent again. Reuse a confirmed decision and revalidate all current evidence, CI and permissions before any effect.
28. Run a restricted, subscription-only reviewer over the existing private transport. Validate the current PR and digest before handing over the patch. Reject unsafe or mismatched answers. Expose fallback status and verify the production worker and the local service without duplicating a live review.

## Repeat reviews and timeouts

29. Refresh one approval per project at a time, including changed requirements. Revalidate both commits before merging.
30. After an inconclusive retry, wait for new evidence. A timeout alone cannot justify a repair request. Preserve operator pauses, uncertain closes and active integrations. Keep a failed CI attempt queued until its replacement is reserved atomically.

See the [dashboard overview](../2026-12-24-dashboard-overview/spec.md) for how the panel reports this work.

## Independent suggestions on busy goals

31. An open PR or an active task must not prevent Stitch from preparing proposals for a separate suggestion on the same eligible goal. Request at most one per goal per poll. Respect existing task reservations, pauses, model availability, freshness and delivery receipts. Keep task progress visible and require the entire goal to drain before another generation.

## Batch progress with a waiting Loop review

32. A confirmed CI failure on an original PR keeps its retry reserved. A retry waiting only for scope or Loop approval may yield the project if no CI, PC check or write is outstanding. Recheck admission before retrying. Other PRs in the project wait for the [current selection](../2026-12-25-batch-planner/spec.md#one-pr-or-batch-at-a-time) to finish or be safely released. Other projects remain eligible.
33. An automatic recovery queued for an exact PR head may obtain Loop admission on current develop. Only the worker may replace that attempt. A verified file-specific repair can return to the original task once per head, without closure or merge. Reserve one Stitch slot per request, at most one per project per poll. Operator holds stay reserved. For new automatic tasks, the shared planner applies [criterion 19](../2026-12-25-batch-planner/spec.md#automatic-task-starts) independently of integration group size. Only a legacy batch writer without the shared planner caps starts at one batch. Each distinct linked open PR to `develop` and each unfinished task without such a PR uses one place in that batch.
34. A newer attempt for one sibling in a split recovery must not invalidate a different queued PR. Recheck the full parent snapshot and reject newer attempts or manual requests on the PR under review.

## Python regression evidence

35. Treat an executable pytest exception check or an expanded literal set used by an equality assertion as candidate regression evidence. Ignore formatting, order, unrelated constants and checks present on the rejected revision. For saved reviews that predate this detector, verify the original rejected patch before admitting newly recognized evidence. Preserve fresh review, task identity, protected paths, CI and merge requirements.

## Draining stalled Loop PRs

36. After a multi-source review times out before integration, let each eligible unchanged source obtain its own Loop decision and return to normal planning once. Never release a sibling, repeat a timed-out head, override an operator or reuse a stale decision.
37. When the submission itself trips the credential screen or touches a protected template, request a safe reduction from the exact linked Stitch task once. No screened content, path or value may enter a request. A concurrent change on develop alone cannot justify a repair. Keep incomplete evidence, stale tasks, operator holds and uncertain deliveries blocked.
38. An open source stranded by a superseded integration can rejoin planning after fresh Loop approval if the old integration is still owned, untouched, conflicting and has no successor for that source. Never close or edit the integration through this path.
39. Select compatible PRs together before their first review. Review the selected members on the same live base. The batch holds one project turn through review, CI and merge confirmation. Release it when a correction is needed, subject to the [planner rules for active work and timeouts](../2026-12-25-batch-planner/spec.md#one-pr-or-batch-at-a-time).
40. For a single live suggestion owner without a PR, allow a single progress request to the original task after a day without updates or after a failure with no available review. Keep capacity reserved for active tasks. No duplicate task, repeated message, implied completion, automatic cancellation or extra model spend.

## Agent decisions for pending suggestions

41. Give the selection agent the linked open PR and active work ahead of older history, even on goals with more than ten prior tasks. A shared goal alone calls for comparison. Keep duplicate, risk and freshness checks. Show the distinction between related work, queued selection, a live consultation and an approved start waiting for Stitch capacity.
42. Wait for the current project task before starting a selection. Preserve rotation across projects and prioritize untouched groups when a turn opens.

## Repair responses without a commit

43. For a confirmed repair request and a newer terminal response on the same unchanged PR head, allow one separate clarification per task if an exact regression requirement or protected-file finding remains. Give publication 15 minutes. Never accept a summary as proof, disclose the patch, replay an uncertain write or authorize a merge or closure through this path.

## Verifiable comparisons on older PRs

44. Keep the submitted diff complete and pinned. If the target comparison reaches 300 files, allow only exact proof that every submitted path has an unchanged regular blob and mode in both complete trees. For one missing concurrent text patch in a complete comparison, reconstruct it from verified bounded blobs. Require GitHub line totals, existing screens, review and CI. Fail closed on conflicting or incomplete evidence.

## Worker stability

45. Allow Codex pickup only for current imports with verified capability. Resolve aliases before checking membership. Removing any import during inspection must prevent handoff, including the orchestrator and previously configured repositories.
46. Use a five-second SQLite busy timeout for the worker and its SSH queue commands. On SIGTERM or SIGINT stop accepting requests and scheduling polls. Drain active work, including reviews and manual refreshes, before closing SQLite. Repeated signals share the same 15-second deadline. Exit unsuccessfully on timeout.

47. Evaluate Loop batch eligibility against the current repository selection on every lookup, including when the dashboard replaces the list.

## Claude subscription limits

48. When Claude reports the five-hour limit to the worker, defer new routine triggers across projects until reset, including after restart. Respect Retry-After and use a bounded wait when the reset is missing. Keep ordinary trigger limits scoped to the affected routine. Continue checking accepted work, preserve uncertain receipts and allow existing eligible PC handoffs. A desktop notification alone is invisible to the worker.

## Stitch integration hardening

49. Record Stitch HTTP 429 cooldowns in `loop_backoff` on response arrival, even during validation or concurrent failures. Honor `Retry-After` (default 5m, cap 1h) across Loops, cycle effects, feedback and policy sync. Check before queued reads, pagination and writes. Persist suggestion dismissal deadlines separately in `loop_dismissals.retry_at` so unrelated suggestions progress. Hide model retry actions during this wait. Classify permanent Loop write refusals (4xx except 408 and 429) as terminal `refused` receipts and surface “Stitch rechazó la solicitud.” across LoopCycle and LoopReview. Verify imported workspaces still target develop before sending each policy or feedback message. Recheck pause, cooldown and membership after verification. Bound assessment title fetches, cache ETags for conditional GETs, classify malformed envelopes and nested data via `StitchContractError`, persist approvals for 15 minutes across restarts and support explicit `STITCH_AUTH_MODE`.

## Project review preferences (Fran's follow-up)

For projects with a configured Loop routine, extend criterion 26 with an explicit Codex PC preference for review and scope. Default to the existing Claude path with quota fallback. Never dispatch to Claude when the PC is preferred but unavailable. Keep independent opinions, task selection, integration, authentication and proof checks intact. Reuse existing receipts across changes and restarts.

Count sent and unconfirmed subscription routine reservations over rolling five-hour and ten-minute windows. Allow an optional per-project five-hour ceiling, including selection and independent opinions, excluding batches, Codex and paid APIs. Zero stops new Claude routine reservations in this group. This is a local count, independent of provider tokens and reset times.

## Loop providers by role

Extend the project preference to separate selection, PR and task review including scope, and a fresh second opinion. In Codex mode queue screened evidence for the signed-in PC even during Claude cooldowns. Never fall back to Claude, reuse a Codex approval as a second opinion or replay an accepted/uncertain request. Bind choices to the exact alternatives and opinions to the patch, feedback and commits. Preserve unrelated batch and dependency settings.

## Recovery from stalled reviews

After one hour, allow a confirmed Claude PR review with no result branch to transfer once to Codex if selected. Preserve the original receipt and refuse ambiguous sends, mismatched or malformed results, and stale evidence. Show confirmed CI completion requests as progress and let the operator prioritize a fresh check of a linked PR.

## Interactive preemption of background Loops inference

When an operator triggers **Actualizar loops** (`requestSync()`) or submits an accepted manual Loops change (starting tasks, saving limits, retrying dismissals, or cancelling queued manual orders), cooperatively preempt in-flight background automation (`LoopCycle.advance()` and `Loops.automate()`) so the interactive sync or manual dispatch is not blocked behind slow direct LLM calls while single-writer serialization in `Loops.run()` and in-flight Stitch sync coalescing remain intact.

- Direct API inference calls (`loopOpinion()` via OpenAI Responses or Anthropic Messages) abort immediately on preemption and roll back uncommitted `loop_decisions` (`result IS NULL`) and `loop_effects` (`unknown`) claims so no permanent error row is left behind and the interrupted step can be attempted again on a later cycle.
- Already-metered direct API calls remain counted against `loop_model_calls` (the rolling 24-hour API budget) and may still incur provider token usage if the HTTP request already reached the provider. Real request timeouts remain unconfirmed rather than being rolled back as cooperative aborts.
- Claude routine triggers (`fireRoutine()`) check for cancellation only before sending the `POST` request; once a trigger request is in flight, it is deliberately allowed to finish within its 30-second timeout so its session ID, durable `loop_effects` receipt, and hourly trigger quota accounting are preserved without creating duplicate sessions.

## Automatic progress across projects

- Route every import, including Bookmark Save and the orchestrator itself, through the [global batch planner](../2026-12-25-batch-planner/spec.md#one-planner-for-all-projects). Task selection, task execution, review, correction and integration share project ownership. Only work on PRs uses global project turns. Loop polling discovers work and submits it to the planner.
- Offer the next authorized step before an integration approval exists. For example, a completed task can be ready for Codex review while the PR still requires approval. A PC offer becomes active only after confirmed pickup. Preserve the exact task, head, base, evidence and provider checks for each step.
- On a fresh admission, release the local Loop claim and wake the planner promptly. Transfer or release the project turn once. Rechecking an unchanged approval must not duplicate a dispatch or cause repeated wakes. Test a Stitch review alongside a running Bookmark Save task, including a task without a PR.
- Rotate the first eligible project on each verification pass, including across restarts and pauses, independently of which provider takes the last slot. Preserve the separate global and project limits.
- For an automatic queued recovery, evaluate the exact source on current develop. A historical blocked verdict on the originating batch must not itself veto this admission. Recheck task, SHA, reservation, feedback and all current gates. Only relay a checked repair on the original branch. No direct merge or closure during admission. The worker owns replacement, independent review and CI.
- Distinguish known Loop waits from eligible PRs without a recorded wait in the dashboard, including mixed queues.

## Review of withdrawn test edits

When the original finding concerned a modified test file and a later proposal withdraws that edit, the reviewer needs to distinguish the withdrawal from a fix to application behavior. Require the exact, screened rejected comparison and a complete current proposal, even when new regression candidates are absent. Require real new candidates for approval. Withdrawal alone supplies no coverage or approval. Preserve all existing gates and require a functional check of the original objective. Do not require a test that enforces an unrelated timeout change.

## Parameterized interaction tests

A new input to an interaction can expose a defect even when the expected result is already asserted. Recognize a concrete input to an action on the asserted object in a complete, enabled JavaScript or TypeScript test. Ignore title-only edits, reordering or duplicating cases, unused parameters and incomplete evidence. Existing diagnoses require the screened original rejected comparison. Only review can establish relevance.

Revisit a confirmed same-head reminder only when all existing ownership, response and prior approval checks pass and the formerly unrecognized case is in the diagnosed test or the test of its sibling component. Never reinterpret a new finding as a reminder.

When a pytest exception assertion checks a new literal message for a call, consider the message and call as evidence for human or automated review. Omission of the message, quoting changes, duplicate cases, nonliteral patterns and missing historical comparisons must not create coverage.

## Independent task selection

A recovery waiting for another commit reserves its source PR. It must not block selecting or starting an unrelated task. Preserve active CI, explicit retries, unresolved dispatches, live integration ownership and limits.

## Pending regression evidence on a completed task

A wait verdict alone cannot prompt edits. If the worker has an independent regression requirement on an earlier revision and the current comparison still lacks new coverage, allow its first reminder after a 15-minute publication window on the same unambiguous completed task. Keep the existing approval, ownership, feedback, CI and delivery protections. A new commit requires fresh review.

Keep stored waits passive after restart or an unrelated target change. Independently enforce a missing regression control on the live comparison if the original repair was sent before the completed response, the verified wait still describes the same task and head and all other reminder checks pass. Do not reuse any prior instruction, start another session or inherit an approval.

## Independent PR review and evidence renewal

Use one five-minute validity window for unclaimed PC reviews in dispatch and presentation. Report unsent, queued, expired, running and unconfirmed work separately. Recheck source, task and base before renewal. Never duplicate a claimed or uncertain session. A confirmed active Stitch task may coexist with a read-only review of an independent terminal task while spare capacity exists. Preserve one writer. A verified withdrawn test edit must stay out of future repair instructions even when the new revision has no added checks. Require functional coverage for the original task and a new verdict before integration.

## Consistent project imports

A saved import and a new selection with the same capabilities must follow the same integration path. Discover private managed CI from the reviewed workflow on develop. Only a verified direct route may expose a PC preference. Keep explicit native batch permissions, protected checks and publication permissions separate.

A missing, ambiguous or changed workspace must remain removable without authorizing work. Removing a paused project must allow explicit reimport with its pause intact. Reject stale selections atomically. No legacy list may restore a removed import.

## Shared project and review workflow

Each verified repository and workspace appears once in the project map. All imports expose the same review settings. A local reviewer must work without credentials for a remote routine. Changing providers leaves a submitted request with its original provider and the same evidence requirements.

## Review module boundary

The dashboard, worker, CI and local agents consume one review contract. Project identity does not determine the reviewer. Provider changes preserve the receipts for work in flight.

## Repository picker

In **Loops → Elegir repositorios**, list GitHub repositories linked to single-repository Stitch workspaces for the configured owner. GitHub visibility alone does not enroll a repository. Keep current members checked, including missing or conflicting bindings that an operator may need to remove.

1. Search by display name or repository key. Bulk actions change only visible, selectable entries and preserve edits outside the filter. Show unavailable candidates and explain ambiguous, paused, unverified and read-only states.
2. Submit between one and 50 changes. Require explicit confirmation listing every removal, even when a filter hides it. Recalculate confirmation after any edit. Never interpret an omitted row as a removal.
3. Revalidate the dashboard session, CSRF token, global pause and membership version. Resolve additions against the current catalog, owner, unique binding and branch. Reject the entire edit if one change is invalid or stale. A missing or non-develop base can yield read-only access only.
4. Commit additions and removals together. Refresh the dashboard, planner and PC eligibility from the committed registry. Retain history, budgets, receipts and pauses. Preserve an empty selection across restarts. An edit never changes a remote workspace.
5. A stale response must offer **Volver a consultar**. An uncertain response cannot trigger a blind resubmission. Reopen the catalog before retrying.

## Read-only inspection and base-branch advice

50. Preserve the resolved workspace `baseBranch` on imported read-only projects whose base branch is empty or not `develop`, or whose registration does not authorize writes. Match advisor PRs against `baseBranch` (defaulting to `develop`) so open and integrated PRs on non-`develop` branches produce `Descartar` or `Revisar` verdicts with PR links. Keep the API advice verdict backward-compatible by emitting only pre-existing verdicts (`suggest`, `review`, `reject`, `stale`), returning `suggest` with the read-only base-branch reason when no conflict or high risk applies, and derive the neutral `Solo lectura` display, ordering, search label, and filter in `src/ui/loops.js` from `project.readOnly`.
51. Keep task starts and automatic dispatch blocked for read-only projects until Stitch confirms `develop` and the registration authorizes writes, while unlocking pending solution inspection from suggestion titles and **Ver detalle** via the read-only **Detalle de solución** modal (with alternative switching, risk/scope badges, advisor note, Stitch links and a single **Cerrar** button), marking read-only projects in the sidebar and capacity summary, and consolidating read-only banners into a single alert.
