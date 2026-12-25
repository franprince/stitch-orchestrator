# Plan

- Match the reviewed workflow guard in onboard.ts. Use Worker recovery for stalled approvals and existing CI waits, preserving all request identities.
- Extend the periodic service reconciliation with a complete inventory and bounded, durable cleanup. Confirm replacement evidence through live GitHub PRs and current batch records before any close.
- Check stale releases using the existing release ownership and refresh-only gates after develop settles.
- Exercise the real workflow, simulated failures, restart and duplicate prevention, full local checks and the deployed worker.

## Routine CI recovery

1. Test interrupted reads and finished runs with the worker's simulated GitHub clients and persisted SQLite state.
2. Defer transient read errors in the review and candidate paths. Reuse the guarded manual retry in ci-retry.ts and worker.ts with a durable limit and a strict interrupted-run condition.
3. Verify restart, stale evidence, conflicting reviews, pauses, failure and fresh success. Update operator and dashboard help, then run the repository checks.
