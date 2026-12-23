# Plan

- Match the reviewed workflow guard in onboard.ts. Use Worker recovery for stalled approvals and existing CI waits, preserving all request identities.
- Extend the periodic service reconciliation with a complete inventory and bounded, durable cleanup. Confirm replacement evidence through live GitHub PRs and current batch records before any close.
- Check stale releases using the existing release ownership and refresh-only gates after develop settles.
- Exercise the real workflow, simulated failures, restart and duplicate prevention, full local checks and the deployed worker.
