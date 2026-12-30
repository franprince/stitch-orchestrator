# Plan

- Match the reviewed workflow guard in onboard.ts. Use Worker recovery for stalled approvals and existing CI waits, preserving all request identities.
- Extend the periodic service reconciliation with a complete inventory and bounded, durable cleanup. Confirm replacement evidence through live GitHub PRs and current batch records before any close.
- Check stale releases using the existing release ownership and refresh-only gates after develop settles.
- Exercise the real workflow, simulated failures, restart and duplicate prevention, full local checks and the deployed worker.

## Routine CI recovery

1. Test interrupted reads and finished runs with the worker's simulated GitHub clients and persisted SQLite state.
2. Defer transient read errors in the review and candidate paths. Reuse the guarded manual retry in ci-retry.ts and worker.ts with a durable limit and a strict interrupted-run condition.
3. Verify restart, stale evidence, conflicting reviews, pauses, failure and fresh success. Update operator and dashboard help, then run the repository checks.

## Automatic progress

1. Reproduce direct CI starvation, expired sessions and stale Loop approvals with the worker and Loop fixtures.
2. Yield the project on direct admission waits. Reuse the waiting poll, Loop admission-only review, timeout preflight and atomic launch. Keep the automatic candidate in memory until all checks pass.
3. Check restart, late results, blocked sources and independent progress, update the dashboard and guide, and run local gates. Production remains read-only.

## Mixed verdicts after a confirmed timeout

Bind an in-memory repair signal to the task, batch, source and base for at most the admission lifetime. Recheck the exact eligible subset at claim. Record the replacement per source and leave the rest waiting in the original batch. Verify restart, missing reviews, late responses and changed evidence.

## Pending requests during a CI retry

Pass reserved source numbers through the existing priority planner. Exclude them from request processing, recovery and group expansion. Test reserved and unrelated requests together, including ordinary admission while an explicit request is unavailable.

## Manual review and recovery

Bind a review session to the project and integration plan. Validate the result and interpret old recovery records inside the adapter before resuming a reserved turn.

## Review adapters and receipts

Use [manual](../../src/review/manual.ts) to resolve a single reassessment, [batch reviews](../../src/review/batch-reviews.ts) for dispatch, [recovery](../../src/review/recovery.ts) for retry classification and [receipts](../../src/review/receipts.ts) for deduplication. Keep user-facing choices, labels and compatibility fields behind the same boundary. Exercise a provider change with a pending request, a manual override and an uncertain write.
