# Tasks

- [x] Recognize the production workflow and resume valid approvals.
- [x] Reconnect queued PC runs without a new dispatch.
- [x] Reconcile the open inventory and retire verified superseded integrations.
- [x] Maintain stale release candidates without publishing.
- [x] Verify safeguards and full project gates before rollout.

## Routine CI recovery

- [x] Preserve review sessions through temporary CI read failures.
- [x] Bound automatic retry on approved PRs and reject stale or ambiguous evidence.
- [x] Verify restart, refusal and success paths, update help and run local checks.

Local verification used Bun 1.4.5, frozen dependencies, strict Biome checks, TypeScript, 962 Bun tests and 24 offline PC dispatcher tests. Simulated GitHub and Claude responses covered the recovery paths. No live runs or production rollout.
