# Recover interrupted releases and configure publication per project

Status — Done

## Problem

Stitch publishes from develop to main. One failed release PR can stop every subsequent request. In Asaichi Coffee, GitHub left all four jobs on #353 unstarted and reported a billing failure. Five later requests stopped at the open PR. Develop has advanced since that candidate. The dashboard retry creates a new version, which encounters the same open PR. A lost response while creating a branch or PR can also leave the worker unable to proceed.

### Verified example

On December 23, 2026, the stored candidate and main commit for [Asaichi #353](https://github.com/franprince/asaichi-coffee/pull/353) matched the [failed run](https://github.com/franprince/asaichi-coffee/actions/runs/50428894119). All four jobs had zero steps, no runner, and the same billing annotation. Develop had 108 commits absent from the candidate, and the candidate had two commits absent from develop. A rerun of the old checks alone could not validate the current release. The existing PC runner is limited to integration PRs targeting develop.

## Goals and scope

Give each release-enabled project an independent schedule and a bounded recovery policy in the private dashboard. Make repeated ticks, duplicate clicks, restarts and temporary service failures safe. Preserve the existing release authorization, GitHub checks and production verification. This concerns project releases. Deployment of the orchestrator itself remains manual.

Inputs include the repository allowlist, dashboard settings, manual requests, persisted releases and pauses, and current GitHub and deployment evidence. Outputs are one tracked release per project at a time, a visible next run or retry time, a link to any blocking PR, and the verified publication outcome.

## Acceptance criteria

1. For each project in RELEASE_REPOS, allow the operator to set scheduled or manual-only publication, weekdays, start time in Buenos Aires, timeout and a bounded retry policy. Display the next scheduled run. Keep current defaults of every day at 23:00 with a one-hour window and three active hours before timeout. Settings survive restarts. Reject invalid or stale edits. Keep existing manual requests, pauses, and one scheduled version per local day.
2. Back off transient read failures, respect GitHub rate limits, and persist the next attempt and failure count. Keep unaffected projects moving. Show what failed and what happens next. Paused time does not consume the deadline. Exhausted retries and permanent failures have actionable reasons.
3. Recover interrupted writes by checking GitHub first. Continue only when the exact repository, branch, PR, commits and expected operation can be verified. Never blindly repeat branch creation, synchronization, PR creation or merge. A lost merge response may only lead to monitoring a confirmed merge or an explicit hold. When release creation is interrupted without recoverable state (no recorded PR, merge, pending write or resumable creation), reject retrying that request with an explicit unretryable conflict, guide the operator to inspect the branch on GitHub, and show **Nueva release…** instead of **Reintentar release…** while keeping retry available for other failed or blocked releases and for interrupted releases that retain recoverable state.
4. When a known release PR remains open, recheck the same candidate if its inputs are current. Link to an existing blocker from the dashboard instead of creating repeated blocked requests. A retry after merge only checks the recorded production commit. Automatically refresh a verified stale release PR from the current develop tip and require fresh CI. An externally changed, ambiguous, unrelated or superseded candidate stays protected. Explain which reference changed and how to resolve it.
5. Distinguish checks that did not start from failing tests. Require all existing CI, review, branch, and post-merge checks for the correct commits. Never treat missing or skipped jobs as success. No automatic closure, force push, billing change, fallback runner for production, rollback or new release permission is included.
6. Cover settings, concurrent requests, restarts, ambiguous writes, stale branches, pauses, retry exhaustion and monitoring with offline tests. Verify private dashboard behavior and repository checks without publishing a production release as a test.

## Spec refinement

declined
