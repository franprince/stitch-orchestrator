1. Verify Bookmark's existing quality gates, provide a read-only workflow with pinned actions, and exercise a real run before merge.
2. Recognize the workflow for managed projects, validate the job contract, and extend private dispatch to registered imports.
3. Provision the same reviewed file through a bounded setup PR on future imports. Preserve native workflows, reject unsupported suites and recheck membership and GitHub state before writes.
4. Verify both test suites and roll out the dispatcher, application and worker. Check live deployment and queue health.
5. Revisit completed requests in Loop review. Bind PC confirmation to the exact imported PR, revisions and job IDs over the existing SSH channel. Keep the merge decision in the worker.
6. Test refusal, expiry, unrelated failures, changed bases and duplicate protection. Verify the rollout separately against Bookmark Save.
7. Separate the PC read window from confirmation validity. Prioritize an unread confirmation only for the current project, PR and commit. Exercise slow rotations with an isolated database.
8. Reuse the verified ancestor and Loop effects receipt to synchronize a blocked managed PR once. Exercise changed heads, conflicts, altered workflow files and replay.
9. Use the managed CI gate to reconstruct an unstarted job on a repaired head solely for branch synchronization. Keep the existing review and fresh CI requirements.
10. Use the existing ancestry comparison and workflow digest to identify PRs opened before CI installation. Verify run provenance separately from dispatch, then reuse the guarded branch update and receipt.
11. Separate reported billing interruptions from defect handling, use the existing dispatcher and confirmation path, and require a completed task before merge.
12. Change the managed runner expression and pin both workflow generations. Use a repository variable driven by the PC's verified annotation and clock. Accept direct jobs only through the current Loop queue, authenticate them independently, and test expiration, recovery and refusal. Deploy both sides before enabling the workflow and observe ordinary work without dispatching a work PR by hand.
13. Persist the selected heads and base, combine GitHub test merges in a separate namespace, reuse the managed CI gate, and revalidate inputs before merging. Test in-memory publication and stale, failing and paused work.
14. Prioritize up to two approved current heads for regrouping, retain pending individual work, and keep other review slots available.

Persist the latest observed PC queue time with the active group. Use the current CI gate and matching run metadata. Exercise recovery after restart, changed inputs, real failures and both timeout bounds.

## Pending direct runs

Verify the direct job independently of the workflow status in the worker and PC dispatcher. Renew the group wait only on fresh evidence for a pending run.

## Keep an individual turn after a branch update

Use the exact previous head and the workspace's sent update receipt to bind a short review window to the new head in bookmark_groups. Reuse Loop review and fresh offers before selecting the new revision for individual verification. Give unvisited synchronized heads a chance ahead of ordinary unvisited tasks. Check restart, expiry and competing selections in the scheduler tests and verify the deployed queue against GitHub.

## Recover stalled Bookmark Save tasks

Select at most one stalled task per cycle alongside ordinary reviews. Recheck the current private PR and its complete file metadata, active insights, branch ownership, task, feedback and live base. Ask only the original task for missing evidence using a durable receipt. Ignore old size exclusions. Recheck evidence requests independently of line count. Cover stale heads, shared tasks, paused controls, incomplete evidence and restarts. Observe subsequent fresh review and real CI against develop after the worker rollout.

## Inline lint evidence after a reminder

Fingerprint new error-level import restrictions at the beginning of a test file. Rebuild missing historical fingerprints before admitting candidates. Limit same-revision reevaluation to verified reminders with the new rule in the diagnosed file and require a fresh review including that evidence. Exercise restarts, missing history, stale tasks and unrelated edits.

## Keep independent reviews moving during CI

During CI, follow the [project selection](../2026-12-25-batch-planner/spec.md#one-pr-or-batch-at-a-time). Keep new reviews for other PRs queued, collect existing replies for their exact session and revision, and let other projects advance. Preserve a selected individual only while the task responds to a confirmed recent completion message for that head. Confirm with saturated rotation, stale input and restart tests.

## Per-project runner override

Extend the existing project policy and editor. Reconcile the saved preference through the billing timer and the pinned private workflow. Distinguish a manual marker from an expiring billing refusal. Validate active membership and current selection before writing. Test switching, expiry, stale forms, pauses, unsupported projects and unrecognized variables. Verify the merged images and update the timer script without disturbing active VMs.

## Rebuild selections with stale test merges

Distinguish an outdated merge base from a missing or incorrect merge. Discard outdated trees before constructing a candidate. Use the individual eligibility checks, task and branch verification and durable update receipt to request eligible updates in order. Rebuild the selection from fresh approvals. Keep unrelated active turns, conflicts, ambiguous updates and real CI failures separate.

## Completed PC review results in the Bookmark Save queue

Include only the latest confirmed autonomous PC review decisions in the grouped scheduling query. Preserve the default query for other consumers. Rank matching approvals within the existing two member limit. Prioritize at most one additional returned decision before ordinary rotation. The review engine rechecks the task, evidence, head, base and CI even for priority entries.

Read persisted group membership before selecting work. Verify only group members advance across polls and that other candidates become eligible afterwards.

Persist repository occupancy with the board sync and recheck it in the SQLite claim transaction.

Reuse the same compatibility and individual reservation filters for the scheduling decision and actual group selection. Replay a cycle with two compatible approvals and a repair, then exercise incompatible, stale and occupied cases. Confirm deferred tasks remain eligible after the batch.

Use the existing group state and workspace to defer new task starts. Stop collecting reviews once a refreshed individual is ready for selection, without claiming approval from a stored receipt. Record a busy project before sending feedback inside the one-shot effect. Reuse board sync and restart behavior to clear or retain the reservation.

## Shared project turns

Use the registry to select CI candidates and preserve verified workflow and runner restrictions. Resolve active groups by workspace.

## Group selection after an interruption

Start the five-minute collection window before review when a lone new candidate can have a partner. Retain elapsed time across interruptions. If the available peers are incompatible, select the first PR alone without waiting. Use the same readiness predicate in the review loop and the group selector. Verify exact inputs, stale clocks, overlapping repairs, individual billing, other workspaces and preference for compatible groups.

## Independent PR review and evidence renewal

Apply the shared planner rules for independent reads and keep existing CI and publication guards.

## Integration gate

Resolve workflow, gate and required jobs through [project profiles](../../src/project-profiles.ts). Use the trusted installation catalog for the PC agent and keep branch compatibility policy in the review adapter. Never load execution policy from the PR. Inject the gate into the worker so it can change independently of turn allocation, retries and merges. Verify original PRs, combined candidates and PC requests on their actual head and base.

Compare two new imports with empty inventories. A batch candidate without a configured profile or override waits for `ci.yml` and `Verify`. An authorized direct Loop PR can satisfy Loop criterion 15 only with complete proof of absence. Repeat with a configured job or required branch check and verify that both wait for success.

## Managed refresh and configured Loop batches

Check both snapshots against the pinned run and live branch in the PC agent. Share the size window across Loop discovery, grouping and publication, limit parallel reads and prune incompatible combinations.

## Hosted confirmation

Require an explicit rollup permission denial and a REST scope denial on the current PR. Let individual turns rotate while awaiting this read. Forward the verified hosted job to the existing short-lived confirmation queue and recheck the workflow, job and independent results on the PC. Exercise the worker and dispatcher independently with positive and negative fixtures.

## Dashboard visibility for Bookmark Save batching and billing routing

Read `STITCH_PC_BILLING` through a least-privilege read-only GitHub client (`billingVariableAPI`) cached by `BillingRouteCache` on scheduled `Metrics.poll` ticks, query `loop_pc` (tracking `firstSeen` wait duration) and `bookmark_groups` (including `reviewUntil`) in `src/pc-status.ts`, distinguish `BookmarkGroup.description(pr)` states in `src/bookmark-group.ts`, expose `pcStatus` in `Dashboard.snapshot()` and ETag, and render live-updating **Respaldo en PC y lotes** and inline **CI de pull requests** billing status in `src/ui/panel.js` with updated operator docs and help.
