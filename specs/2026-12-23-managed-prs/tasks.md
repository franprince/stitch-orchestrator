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

## Automatic progress

- [x] Reproduce the stalled paths with simulated providers.
- [x] Verify independent dispatch, Loop revalidation and a single guarded timeout retry.
- [x] Update operator guidance, verify safeguards and run local checks.

Bun 1.4.5 passed frozen installation, Biome, type checking and 1,238 tests. The PC dispatcher passed 66 tests. Local fixtures covered simultaneous ticks, restarts, a failed SQLite claim, changed feedback, delayed results and missing approvals. Production inspection was read-only. Rollout and live recovery remain unverified.

## Mixed verdicts after a confirmed timeout

- [x] Verify mixed group recovery, review boundaries and single-attempt accounting.

Verified locally with Bun 1.4.5, frozen dependencies, Biome, TypeScript, 1,325 Bun tests and 73 offline PC CI tests. The tests simulated provider responses. Production rollout and verification remain separate.

- [x] Verify that pending reviews can make progress alongside a retry waiting for admission without selecting or clearing the reserved source.

The three scheduler scenarios cover a ready priority request, a reserved source and a request waiting for CI. Local verification passed with 1,382 Bun tests, 101 PC tests, Biome and TypeScript. Verify automatic planning separately after rollout.

## Manual review and recovery

- [x] Exercise manual assessment, timeout, blocked PR, queued repair and cross-project session isolation. Verified locally with Bun and the offline Python suite. Deployment is verified separately after merge.

## Review adapters and receipts

- [x] Exercise manual and automatic review recovery and persisted ownership.
- [x] Check that runtime source, browser code, workstation tools, preview and workflows do not embed provider identifiers outside the review module. Compatibility fixtures can exercise existing stored values.

## Bounded routine dispatch retries and permanent rejection holds

- [x] Stop permanent 4xx routine dispatch rejections with immediate `hold` (`routine_dispatch_rejected`) and cap HTTP 429 retries with exponential backoff (`2m → 4m → 8m → 16m → 30m`, max 5 retries) before holding (`routine_retry_exhausted`).
- [x] Defer `Worker.delayMs()`, `inputs()`, and cloud-review prefetching while waiting on future retry timestamps, and clear retry fields when dispatch succeeds.
- [x] Allow explicit **Nueva revisión** retries via `reviewTarget()` for `routine_dispatch_rejected` and `routine_retry_exhausted` holds while keeping automatic recovery stopped.
- [x] Update operator guidance (`README.md`, `tools/cloud-review.md`) and managed-PRs specification/plan, then run full local checks.

Local verification passed with Bun 1.4.5, strict Biome checks, TypeScript, 1,518 Bun tests and 110 offline PC CI tests using simulated GitHub and Claude responses. Production rollout and live verification remain separate.
