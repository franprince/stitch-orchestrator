# Batch planner for all projects

Status — Done

## One planner for all projects

**Always work on the maximum possible number of distinct projects at once.** The default target is four concurrent PR operations. A project with a runnable review or correction can take a turn before it has an approved integration PR. Each project has at most one writer. One independent read-only PR review can use a turn beside a confirmed Stitch task. Follow the [per-project sequence](#one-pr-or-batch-at-a-time) for each PR or batch.

The worker and PC use persisted imports and a shared admission transaction. Review, grouping and protected integration remain separate capabilities. A completion on the PC wakes the worker. During a temporary claim the project holds capacity until it yields or records a durable result. A restart reconciles outstanding claims against receipts before admitting a peer.

### Membership and equal treatment

Every project must be imported through the [same registry](../2026-12-22-loops-to-great/spec.md#one-import-registry) and scheduled through the same planner. The initial migration must produce one verified import each for `nihongo-renshuu`, `spoty-stats`, `asaichi-coffee`, `brave-video-downloader`, `stitch-orchestrator` and `bookmark-save`. This list is a migration fixture. A seventh import participates automatically without code changes, a second enrollment, a server list edit or a deployment.

Read the complete set of current imports before evaluating readiness. Dashboard filters, pagination and search never change scheduling. Use the same candidate discovery, validation, fair ordering, project limits, turn claims, retries, handoffs and reporting for every project. Given identical configuration, work, history and evidence, changing the repository name, alias or former source of registration must leave the decision unchanged apart from identity. No repository has its own scheduler or a second way to acquire capacity.

Project settings and verified capabilities determine the reviewer, compatible grouping, CI jobs, runner and release policy. The same options and checks apply to any import with matching capabilities. Preserve existing protections, including PR-only integration into `develop` with both required checks for the orchestrator, and verified group membership and PC routing where configured. Import grants no additional permission to merge, publish or deploy.

Include task selection and execution, scope checks, PR review, second opinions, repairs, individual and grouped integration, CI and already authorized maintenance and release work in project ownership. Ordinary polling, inventory reads and history display do not occupy turns. A project can have actionable work before its first PR.

## Acceptance

### Candidate checks within each project

1. **Shared candidate validation.** For Stitch source PRs, queue ingestion (`collect()` in `src/queue.ts`) and candidate inspection (`eligible()` and `inspectSource()` in `src/candidate.ts`) share `validPullIdentity` and `isCandidatePull`, enforcing same-repository, configured base branch, `stitch/` head branch, safe integer PR number, and 40-hex commit SHA.
2. **Bounded concurrency and deterministic ordering**: `Worker.nextPlan` and `Worker.fillPlan` inspect candidates through `runOrderedWithConcurrency` (`src/concurrency.ts`) and `createLimiter(inspectConcurrency)` (`inspectConcurrency = 5`) with no fixed chunk barriers and bounded lookahead (`maxAhead`). Results are consumed strictly in deterministic input order (priority, creation time, repository, PR number) regardless of network response order, and read-only inspection is separated from commit-time side effects (`note`, `rejectRequest`, `recordRecovery`, `admitted`, `repairPlan`) so lower-priority completions never mutate state when an earlier candidate wins.
3. **Early-exit cancellation**: When a higher-priority single-candidate winner is confirmed, batch capacity (`batchSize`) is reached, a repair or source-failure plan is selected, or the repository pauses, the runner stops claiming new candidates and aborts its `AbortSignal` so in-flight `inspectSource` calls stop issuing follow-up API requests.
4. **In-run pull reuse and conflict freshness**: A per-run `PullCache` keyed by `(repo, pr, sha)` is shared across `nextPlan`, `inspectIndividualCandidate`, `fillPlan`, and `repairPlan`, limiting `GET pulls/{num}` to at most one fetch per unique `(repo, pr, sha)` when `mergeable` is already resolved. When `mergeable === null`, the planner performs at most one targeted re-read of `pulls/{num}` (updating `item.conflict` and the cache) so freshly computed conflicts are not grouped. `priorReady` is memoized per `parent.id`, `branches/develop` is overlapped with `openPRs`, and independent `sourceCI` and `changesRequested` checks run concurrently.
5. **Deterministic failure handling and skip re-evaluation**: Inspection errors propagate in deterministic input index order. Before propagating a speculative error or invoking `consume`, `drainLoop` re-evaluates `shouldSkip` so an inspection failure on a candidate that became skipped (such as an isolated request after a groupable `first` candidate is selected) does not abort an otherwise valid batch, while non-skipped failures still propagate. Drain synchronization re-checks `settled[commit]` before exiting or waiting to prevent microtask deadlocks when index `0` settles after later indices.
6. Preserve the existing candidate inspection guarantees and deployment boundaries through the registry migration. Verify candidate validation and bounded concurrency independently of the new cross-project scenarios. Keep local checks distinct from production rollout.
7. Preserve each claim at its original scope through restarts. Active CI, project pauses and unconfirmed dispatches retain their protections. An operator hold on a source PR follows that PR across head changes and leaves unrelated work eligible. See [criterion 18](#holds-and-individual-selections) for revision-specific decisions. A safety hold can prevent a write without implying that work is running.
8. Let independent work proceed when an interrupted Astra resolution is parked by the machine or a split timeout has already retried its approved siblings. Allow one verified branch repair request for the rejected source without approving the old head or retrying the session.
9. Recheck Loop admission for a new revision queued after a manual parent. If an isolated interrupted Astra replacement or an approved original awaiting a base refresh only lacks admission, consider unrelated candidates only after the current selection yields. Preserve manual priority, exact head and base checks, integration guards, scope, CI and slot limits.
10. When a queued replacement yields for Loop, check older admitted single-source original-PR recoveries before ordinary work. Keep each eligible replacement isolated and verify the exact branch, head, base and parent again. Unconfirmed dispatches and pending CI remain guarded.

### Global project scheduling

11. Use one admission decision for all project paths. Before starting work, reconcile confirmed activity and outstanding claims. Fill the remaining `parallelBatches` capacity with as many distinct runnable PR operations as the combined limits allow. Task selection, execution, reviews without a PR and deployment monitoring retain project ownership without spending a PR turn. Independent timers and PC workers must respect the same decision.
12. Determine the next permitted action per project. Missing integration approval can make a review runnable. A confirmed defect can make an authorized repair runnable. A pending PR, old approval, blocked task or manual decision alone cannot justify a start. When a wait releases the selection under [criterion 36](#one-pr-or-batch-at-a-time), consider the next eligible PR in that project. When it binds the project, immediately try another project.
13. Respect existing manual priority, fair rotation, pauses, provider budgets, task limits, CI capacity and repository-specific restrictions. Rotate among equally ready projects across restarts. Neither the largest PR queue nor a preferred execution path may monopolize admission. A limit that applies only to one action cannot stop unrelated work. Keep existing accounting for provider calls, task capacity, rolling session quotas and uncertain sends. A project turn alone does not debit a model request or an integration session.
14. Claim the project and the applicable capacity together before dispatch. Revalidate both at execution, including PC pickup. Count an independent PC review beside a task as one PR turn. Reconcile overlapping polls, already running tasks, restarts and uncertain sends before allowing conflicting work. Reserve capacity for unresolved PR dispatches separately from confirmed running work. If the limit falls below current use, let existing work drain and prevent new PR starts until capacity returns.
15. Refill immediately when a project finishes, yields or cannot start. Reconsider the complete registry on new work, review results, CI completion, resume and changes in available capacity. Never wait for a slower peer or an idle polling interval when another project can progress. A queued offer or passive wait releases execution capacity while retaining any required PR or repository lock.
16. Publish the planner's decisions to the dashboard. For each project report current work, stage, supporting task or PR when present, and the reason for any wait. Distinguish a known blocker, a future retry, a manual decision and missing evidence. If capacity remains idle, account for every skipped project. Include the next retry time or the event that can unblock the work. Mark missing evidence explicitly and retry discovery.

## Acceptance scenarios

- **Equal treatment.** Test a restart both with and without the old server lists after migration. All six imports must retain their settings, history and turn ownership. Run the same task, PR, grouping, CI and recovery cases under each of the six identities and a new import. Swap their policies and confirm decisions follow the policy and verified evidence. Changing only the name must never unlock permissions.
- **Six projects, 39 eligible PRs.** Use 2 Nihongo, 1 Spoty, 4 Asaichi, 0 Brave, 17 Stitch Orchestrator and 15 Bookmark Save. With two confirmed tasks and one active PR all in Bookmark Save, count one occupied project. If Stitch can start a review and two other projects can prepare PRs, start those three now. Assert four distinct executing projects from actual dispatch records. Check all 39 candidates, including the 32 in Stitch Orchestrator and Bookmark Save, for a permitted next action.
- **Two ready projects.** With Nihongo, Spoty, Asaichi and Brave blocked, run an authorized Stitch review and a Bookmark Save integration concurrently. Expect two projects and two free turns. If two newly imported projects can also run, fill all four. Exercise an import removed between selection and pickup.
- **Capacity and fairness.** With six ready projects and four turns, start four. On completion give a waiting project its fair turn while a slow peer remains active. Repeat with a limit of two and a backlog concentrated in one repository. Put twelve blocked PC offers for one project ahead of a ready offer from another project. The ready project must still advance.
- **No false activity.** With eight candidates, six waiting for Loop and two without a recorded reason, check actual readiness. If no action can run, show zero active projects, a reason for each wait or an explicit unknown, and an empty current map. If a review can run, start it and count it once confirmed.
- **Recovery and handoff.** Race two timers and a PC claim for the last turn. Confirm one start. Restart during a handoff, invalidate a head or base, pause a project and lower the global limit. Verify no duplicate work, inherited approval, extra charge or misleading active row.

Verify actual dispatch, persisted ownership and [dashboard counts](../2026-12-24-dashboard-overview/spec.md#pr-turns-and-loop-tasks) against the same scenarios. Fail the test if the dashboard shows a working project without matching execution evidence or if the planner leaves a turn free while a distinct project can start.

## Independent task selection

A recovery waiting for another commit reserves its source PR. It must not block selecting or starting an unrelated task. Preserve active CI, explicit retries, unresolved dispatches, live integration ownership and limits.

A recovery that only has reviews left to queue also reserves its source PR without holding the project against a live selection of other PRs. Loop alone releases a selection, so the batch writer must be able to advance it. The recovery keeps the project while it has pending CI, a selected or replacement integration, a scope repair, an unconfirmed dispatch or a publication under two minutes old, or when the selection includes its own PR. The dashboard names the same owner as the planner.

**Acceptance scenario.** Project A has a recovering batch for #3 whose only outstanding row is a queued review, and Loop selects #1. A starts #1 and leaves the #3 batch recovering. With pending CI on #3, or with #3 itself selected, A starts nothing else.

## Independent PR review and evidence renewal

Keep one writer per project. Allow one additional read-only Codex PR review beside a confirmed Stitch task when there is a free turn. Use the same policy in every verified import. Require independent task ownership and a fresh board, enforce the global limit and prioritize distinct projects. Never grant a concurrent selection, change, release, CI start or merge.

## Shared project and review workflow

Every verified binding uses the same turn allocation, compatibility checks and collection window. A queued review alone stays out of the batch map. Existing publication permissions, branch protections and required CI still apply.

## Independent integration checks

Two unrelated imports with identical CI settings require the same jobs. A skipped required job never grants merge authority. An import alone grants no release rights.

## Project identity and capabilities

Plan from the verified [project map](../../src/project-registry.ts). Apply the same compatibility window, turn accounting, pauses and concurrency limits to all projects. A project name, import path or selected reviewer cannot choose an integration mode. Use current write authority and workflow evidence to decide which actions are safe. A pending review alone does not establish an active batch.

Changing a profile cannot enroll a repository. Removing a project invalidates new claims, including PC pickup. A previously submitted external action still requires reconciliation.

## Unpublished selections and turn refill

Three projects held four unchanged sources after their selections failed to publish. GitHub reported older develop snapshots on three of them. The planner also dropped later candidates when temporary claims filled the global limit.

- Reconcile a legacy selection only on fresh, unambiguous evidence of an absent integration. Preserve published branches, PR history, uncertain writes, operator decisions, pauses and newer work.
- Separate preparation from publication. A failed preflight must yield the project. An approved source behind develop can be synchronized by the existing writer after ancestry and source checks, with a durable receipt and the expected head. Every new commit needs independent review and CI.
- Let a queued release use the already integrated develop tip during passive source recovery. Protect pending writes, active CI and operator decisions.
- When a check or unsuccessful plan yields, try remaining projects in the same cycle. Reach four simultaneous turns given four runnable projects. Never bypass the configured limit or count waiting work as running.

## Automatic progress after review

- An explicit operator hold reserves the source PR across restarts and head changes. Let independent work proceed under [criterion 18](#holds-and-individual-selections). Preserve active CI, open integrations, unconfirmed writes and pauses.
- Return obsolete unpublished holds to selection. Handle reviewed backend changes through the verified Loop handoff, keeping protected paths and inspection above 1250 production backend lines. A frontend API client alone is not a backend route.
- After a failed selected original, verify the same PR and branch. Only a new head returns to ordinary admission. Never reuse the failed candidate, approval or CI.
- Recognize the fixed private/public script matrix during workflow inspection. Require successful jobs and reject unknown dynamic expressions.

## Oldest actionable PR in each project

17. Preserve GitHub creation time across commits. Within each imported project, visit ordinary open PRs oldest first, with PR number as a deterministic fallback. Keep explicit requests, live work, expiring evidence and fair project rotation. Do not repeatedly spend every inspection on the same passive waits. Keep the oldest compatible source within the highest eligible priority in a new selection. A returning PR cannot restart its successor’s collection window.

### Holds and individual selections

18. For a manual decision or a wait that releases the selection under [criterion 36](#one-pr-or-batch-at-a-time), release only the affected individual selection so another eligible PR can take the turn. This grants no write. Preserve live groups, active CI, dispatched reviews, unconfirmed writes, project pauses and any independent reservations. Apply the following rules across restarts.

| Blocker                             | Scope                                                      | When the source can return                                                     |
| ----------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Explicit operator hold              | The source PR by repository and number, across all heads.  | After the operator releases the hold, recheck current evidence.                |
| Review requires manual intervention | The reviewed head of that PR. Discard its admission.       | A new head may enter fresh review. The same head needs an explicit resolution. |
| Temporary wait                      | The current attempt, pending evidence or a retry deadline. | Recheck the same head when evidence arrives or the deadline expires.           |

If both an operator hold and a review decision apply, a new commit leaves the operator hold in force. No approval or CI result transfers to the new commit, except the GitHub review in [criterion 35](#clean-reviews-after-a-develop-sync).

### Automatic task starts

19. Show PR age and the reason for waiting in the dashboard. Before starting a new automatic task, use fresh GitHub and Stitch inventories to count open, unintegrated PRs linked to Stitch tasks and targeting `develop` in that project. Include drafts. Count a PR linked to several tasks once.

Set `LOOP_OPEN_PR_LIMIT` to a nonnegative integer for all projects. Missing or invalid values default to 10. At or above a positive threshold, defer new automatic starts in that project until the count drops below it. Manual orders, review, repair and reconciliation continue under their own rules. Zero disables only this threshold. Preserve Loop task capacity, project ownership, pauses and budgets.

With a batch size of four and the default threshold, nine open sources allow an otherwise eligible automatic start. Ten defer it. Closing one restores eligibility. With the threshold disabled and no free Loop slot, the task still waits. [Loop criterion 33](../2026-12-22-loops-to-great/spec.md#batch-progress-with-a-waiting-loop-review) scopes the older one-batch limit to legacy writers.

## Finishing approved PRs

20. When choosing the next PR or compatible batch within a project, inspect current heads with both green CI and an approval first, then green CI alone, then approval alone, then ordinary candidates. Break ties by age and PR number. A green rollup or a clean review must identify the current commit. Ignore known base mismatches for this priority. A review request, comment or failed review is not approval. Do not delay a ready PR to collect unreviewed work. Form a new batch with compatible peers at the same stage. Finish existing turns first, including batches waiting on a member. A new approval, a successful GitHub check rollup for that head or an expired synchronization wait can each prompt one revisit. Preserve explicit requests, expiring evidence, active work, collection deadlines and fair project rotation. A scheduling hint never grants admission or proves CI.
    - When either worker uses GraphQL to rank CI, require a successful rollup on the exact head and a complete list of contexts (up to 100). Every known required job must have completed successfully on a pull request run of its own workflow file. A matching name in a different workflow cannot satisfy it. Both GraphQL and Actions allow skipped optional jobs, including jobs in other workflows. Skipped jobs, unrelated successes and the integration gate cannot stand in for required jobs. For projects without a configured CI policy, require a successful check or a successful status-only CI result. A partial CI override without a known job list gives no priority. Ignore old aggregate-only hints, including before the first refresh.
    - Persist the reviewed base with each Claude receipt. Recover a missing base only on replay of the exact review revision after validating its vote. A matching head by itself cannot establish the reviewed base.
    - Apply the same stage order, age and PR number tie-breaks, passive rotation and fixed turns in the projects, maintainer and combined roles. Preserve each project's verified publication capabilities and required checks. Checking for a missing remote result counts as a passive inspection.
    - Keep the original collection deadline for the same PR, head and base when a higher-priority inspection yields. A new head or base starts a new window.
    - Observe a loss of green CI even outside the inspection window. When CI succeeds again, allow one fresh priority visit. A late approval against a stale base cannot trigger a visit.
    - Apply the same base checks and batch stages to snapshots missing the creation time or develop tip. Keep the expiry allowance in criterion 32 independent of review receipts and CI.
21. Keep the current selection during a branch synchronization and its cooldown. Keep accepted updates, ambiguous writes, active CI and live review reservations safe. Recheck the exact task, head, base, feedback and required jobs before integration. Never transfer approval to a different revision, except as allowed by [criterion 35](#clean-reviews-after-a-develop-sync).
22. Finish the selected PR or batch before starting unrelated reviews. Keep existing approvals for later revalidation.

23. An in-place review summary on an older issue comment must wake a waiting PR, including when at least ten newer comments follow it. Match the bot and current head in all projects. Keep the independent final REST check. Incomplete, ambiguous or inconsistent evidence must never authorize a merge.

24. When GitHub denies only the optional status check rollup, its state or a queried nested field, retry that project’s inventory without the hint. Never use partial GraphQL data, relax CI, request new permissions or hide unrelated errors. During denial and its cooldown, use existing Actions read access for a scheduling hint on open Stitch PRs targeting develop. Require the latest successful PR runs of all required workflows and successful required jobs for the same repository, branch, PR, head and base. Missing, skipped, stale, incomplete or unavailable required evidence gives no hint. An optional skipped run may contain only skipped jobs. Require a known job list from project settings, a verified managed workflow or the orchestrator policy. A gate, a workflow filename or a list of observed runs alone cannot establish coverage. The default Verify job for a new import is insufficient. Keep these reads bounded and independent of merge checks. When the Actions budget expires, rotate the first lookups within that project on subsequent polls so slow requests cannot repeatedly exclude the same PRs. Never carry an unverified result across polls.

## Individual review and grouped line limits

25. Apply the 2500-line budget to selections and integration results with more than one source PR. Count additions and deletions. A single 2534-line change can reach review and integration. Keep the 299-file source limit, complete patch and scope checks, technical byte budgets, required CI and inspection for large production backend changes. Reject missing or invalid counts.
26. Isolate a change over 1250 lines or 30 files in either selection order. Keep the configured individual delay and the Opus integration rule. Skip the five-minute search for a partner that cannot be selected. Report the actual reason for waiting. Never request a smaller individual patch just to fit the group budget.

## Protected paths and change risk

27. Keep hard exclusions for invalid paths, renames, environment files, key material, credentials, CI, deployment, infrastructure and execution controls. Preserve the redacted numeric template exception and the orchestrator's browser globals check. Names alone must not exclude ordinary documentation, tests about secrets, scripts or descriptive package and manifest edits.
28. Separate preliminary inventory from inspection. Require complete, credential-screened evidence before reviewing a conditional path. Check both sides of the change, distinguish metadata from execution or permissions and withhold uncertain changes. Keep the reviewed blob pinned through individual and grouped integration. Never store file names or patch text in dashboard metrics.

## Finishing after develop advances

29. In every verified project, a new develop tip gives an approved selected head one more inspection in creation order. A selected member’s PC offer for a superseded base must also be reconsidered without waiting for its lease to expire. Preserve live ownership, explicit requests, manual holds and fair rotation. A branch name, the base recorded on a PR and an old vote cannot establish the current tip or authorize integration.
30. When a selected PR needs another review after synchronization, let its PC review proceed before unrelated repairs. A queued offer holds the selection without using global execution capacity. Retain exact head, base, task, review, scope and CI checks.

## Loop discovery and project turns

31. With four turns and one CI running, three slow Loop inspections of linked PRs must leave all three other turns available to PC reviews, including reviews in those same projects. Scans, receipt reads and queued offers consume no PR capacity. Recheck project ownership, selected PR membership, freshness and the current limit before dispatch. A losing worker must leave no unconfirmed send. A fifth project waits until capacity returns. Keep local worker serialization, independent task limits and durable review, integration and CI ownership.

## Expired PC offers

32. If the PC reconnects after the offer deadline, revisit eligible expired reviews for the current selection in creation order even when develop has not moved or its optional hint is unavailable. Give a head one priority visit on expiry per observed tip. Repeated renewals alone must not monopolize the project. No change to the five-minute offer lease, claim transaction, CI or approval requirements.

33. After a failed queue pickup, the PC reviewer must poll again after 15 seconds, including when a worker rollout briefly leaves zero or two workers. Require exactly one worker before claiming. Keep the five-minute pause for sign-in failures and held or unconfirmed results, even if another review finishes later in the same cycle. Preserve the offer deadline and never repeat a claimed inference.

## Completed reviews without a verdict

34. Across all projects, release the individual turn when the trusted GitHub bot reports a completed v1 review for the exact head with both finding flags explicitly null. Keep the PR blocked for merge. An active review, even in the cached snapshot, still owns its turn. Preserve handling of malformed, ambiguous and incomplete evidence.

## Clean reviews after a develop sync

35. For automatic merges in the orchestrator, keep a clean Codex GitHub review when a synchronization with `develop` leaves the PR's change identical. Prove it from complete Git trees: every changed path must have the same mode and blob on both sides, from the reviewed merge base to the reviewed head and from the live `develop` tip to the new head. The new head must contain that tip. This also requires that `develop` changed none of those files. Read the earlier review again before merging. Any request, activity or feedback for the new head takes precedence, including an unanswered review command posted directly by a maintainer on GitHub. A command alone does not prove bot activity. Wait up to one hour from the latest trusted direct command, even before the first bot summary. Check again before posting a review request. A later summary for the current head answers the command even if older summaries remain. After that, or without a usable timestamp, still reject the older approval and let the worker request one review of the current head. Confirmed local requests keep their own escalation deadline. If the proof is incomplete or refused, request a review of the new commit. Retry temporary API failures. Scope, the Loop review, both CI jobs and the final head and base checks still apply to the new commit. Manual merges and other projects still require a review of the exact commit.

## One PR or batch at a time

36. **Each project picks one PR or one compatible batch, reviews it, runs the required CI, and confirms the merge into `develop` before picking the next.** Different projects advance in parallel within the configured limits. A merge moves the base, so reviewing the next PR early can waste a review.
    - **Pick.** Read candidate metadata and changed paths concurrently to check eligibility and compatibility. Order candidates by [verified progress](#finishing-approved-prs) before applying the inspection window. Record the selected PR numbers and heads before offering or starting the first review. A batch counts as one selection. Limit its size to the available review capacity. Once review starts, keep its membership fixed. A separate writer must check the entire selection before publishing, even when a member is waiting for its own CI.
    - **Review.** Review only the selected changes against the current base. Apply the same rule to background reviews, retries and PC pickup. Manual requests and rechecks for other PRs, including unlinked PRs, can take priority at the next selection. Manual review and merge actions must also respect the selection. The dashboard explains which PRs go first. An urgent merge cannot interrupt a live selection. Show the selected PR numbers on waiting rows. A selected PR with a changed commit waits for revalidation. Always collect results for work already dispatched, including dependency opinions sent while Loop was idle.
    - **Run CI.** After approval, verify the required jobs for the selected head or combined candidate on the current base. Keep the selection through queued and running checks, retries and restarts, including source checks before publication and individual checks after splitting a batch. If another member withdraws, reconcile the remaining live checks without publishing a subset. A free execution slot can serve another project.
    - **Merge.** Revalidate the inputs and approvals before merging. If a head or base changes, revalidate the selected work and repeat the required reviews and CI. Reconcile an uncertain merge before selecting again. In the orchestrator, an unconfirmed protected write holds the project for at most 15 minutes. After that the PR still needs a person and the project selects again. After confirmation, read the new `develop` tip for the next selection.

    **Acceptance scenario.** Project A selects #8 and #9 as a batch. While either review or the combined CI is pending, A must leave #10 queued, even after a restart or an earlier PC offer. Project B can review, test and merge #3 during that wait. Once A confirms the batch merge, it can select #10 against the updated base. Repeat with a batch size of one and check that #9 waits for #8.

    Release a selection if it closes, conflicts, returns to draft, needs a person or correction, enters an unrelated wait, or stalls for 45 minutes on one commit. An outstanding request for human approval alone can yield the project. Track GitHub review, individual CI, source CI and uncertain merge observations separately per head. After an hour without fresh evidence, give the operation one more Loop pass to reconcile before removing its protection. Reading the same uncertain write does not renew it. Expiry never grants approval, retries an uncertain write or breaks an integrating batch. Give the next eligible candidate a turn before retrying an expired head. Independent Stitch tasks keep their existing limits.

    Only the Loop cycle releases a selection. The batch writer, Dependabot reviews, PC pickup and unlinked reviews therefore honor it only while Loop can still advance the project. Loop cannot advance it when automation is off or paused, the board is read-only or there is no recent Stitch sync. Count from the first poll that finds this. After 15 minutes those workers treat the project as free, and they honor the selection again once Loop can advance. A restart, a slow poll and a Stitch backoff never start the count. An integrating batch always keeps its sources.

37. In the orchestrator, update an outdated branch before its Loop review, so one review covers the commit that will merge. The request names the exact head, expires after 15 minutes and never authorizes a review, an approval or a merge. The five-minute limit between updates keeps the turn. Blocked PRs skip this step so their findings are handled first.

## Scope retries after routine errors

On both workers, wait five minutes after a scope routine throws for the same evidence. Preserve the wait on restart, allow changed inputs immediately and keep the normal collection interval for a pending vote. A failed call grants no approval.

## Keep eligible projects moving

38. Fran wants four projects progressing together when four are eligible. Use the configured project limit on both workers. Start no new automatic Stitch task over a live selection, including a batch still collecting reviews. Existing tasks, manual controls, active checks and uncertain writes keep their protections. A protected PR that needs a branch update can request it before reconstructing concurrent edits for review. Incomplete comparison evidence grants no approval and must let unrelated PRs proceed.
39. If a selected multi-source integration fails CI, recheck its ownership, immutable selection, current failure and review state before closing only the generated PR. Require a completed failed job for the exact PR, base and head, including after PC fallback. If a rerun is green, verify that same integration again through the normal gate. Recheck operator holds and pending reviews on the sources and the generated PR before closing or merging. For a pinned PC replacement, verify the owner, routing, job and newer run against the saved refusal. Revalidate after an explicit close refusal and backoff. On confirmed unmerged closure, return the originals to individual selection with fresh admissions even if their heads changed. Recover across restart, never repeat an uncertain close, preserve unrelated work and never abandon an integration with an unresolved write or operator hold. Revalidate each PR, review and CI against the current base.
