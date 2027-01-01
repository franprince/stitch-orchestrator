# Maintain open Stitch and worker pull requests

Status — Done

Fran requested maintenance across enabled projects and authorized deployment and cleanup of verified superseded integrations. Asaichi had four approved sources waiting on workflow recognition, an active integration stranded after a PC retry started, and three superseded integrations left open after delivery.

## Acceptance

1. Refresh the paginated inventory of Stitch sources even during busy periods. Keep existing review, scope, pause, quota and CI gates. Resume approved workflow holds using the pinned session only when still valid. A changed base requires a fresh review.
2. Reconcile an existing private PC retry with its exact approved PR, run, base and head. Preserve the original dispatch reservation. No repeated review, label or new CI for an in-flight retry.
3. Close only unchanged worker-created superseded integrations after GitHub confirms each source merged to develop directly or through a recorded replacement. Respect reviews and uncertain writes. Exclude drafts, untracked PRs, forks and unrelated automation.
4. Maintain verified stale open releases through the existing refresh-only path during quiet periods. Never use maintenance to publish, override manual release settings or replace a blocked write.
5. Test failure cases and verify the live Asaichi inventory after the authorized rollout.

## Follow-up for Nihongo

- Inventory all open pages regardless of review capacity. Keep same-repository `stitch/` sources in the existing review flow. Show registered `claude/stitch-<batch id>` integrations with a read-only status and reason. Exclude human branches and forks.
- Accept legacy origin lists ending at the last SHA and missing historical branch names. Confirm the original result commit when its verdict was never persisted. Require GitHub ancestry for a newer source revision and delivery of that revision to `develop`. Allow a single verified Vercel preview. Human discussion, changed heads, pending review requests and ambiguous writes still prevent retirement.
- When every outstanding automatic review has a confirmed Astra rate limit, return the sources to planning. Delay only affected revisions while the retry timer, provider cooldown or budget applies. Require current admission and normal GitHub checks on re-entry. Keep manual reviews and uncertain dispatches reserved.

## Spec refinement

declined

## Follow-up for routine CI recovery

Fran requested resilience to GitHub CI failures. Keep the existing routine session, review and repair limits, and manual retry controls.

- Temporary Actions or check read failures defer the decision to another worker poll. Preserve confirmed dispatches, the review deadline and uncertain write reservations. Never infer success or a code defect from a failed read.
- An owner-triggered interrupted source run with matching PR and head can proceed to review if the job list is complete and contains no failed job or step. It cannot satisfy the candidate CI gate.
- For an approved original or integration PR, automatically request fresh CI at most once after a cancelled, timed-out or startup-failed run. Use the existing label workflow and revalidate the approval, reviews, branch, base, head and run. Exclude PC reservations, pending requests and pauses.
- Require new successful checks after the retry, including after a restart or lost response. Preserve manual recovery, real test repair, and independently verified billing fallback. No deployment or remote changes in this follow-up.

## Automatic progress after a stalled review

Fran requested automatic recovery without manual PR or queue changes.

- A direct CI retry that lacks scope or Loop admission reserves its source, including a changed revision, while unrelated admitted sources can run.
- An explicit review request must not deadlock with a direct retry waiting for admission. Keep the retry reserved by PR number across all planning paths. Evaluate independent requests first and preserve them if temporarily unavailable. Allow ordinary eligible work when none can run, without consuming a retry or bypassing review, pause, timing or CI controls.
- After an hour of active time, recheck a confirmed automatic integration session for late results. On the first timeout allow one fresh review under the same attempt limit as the dashboard. Preserve operator requests, uncertain writes, pauses, quotas, scope, CI, current source revisions and review requirements.
- Let Loop renew admission on the current base for these waiting sources without granting permission to change them. Leave an unready timeout in rotation without reserving the project. Claim the original and replacement together. Never auto-repeat a manual session or a second attempt.

## Mixed verdicts after a confirmed timeout

For an automatic first attempt without a late result, a current explicit repair verdict on one source may exclude that source from the single second attempt. Keep excluded sources reserved. Require current approval for every included source. Missing, stale, uncertain or waiting decisions never qualify as a repair. Preserve manual group semantics and recheck membership in the original transaction.

## Manual review and recovery

A manual reassessment keeps the original head, base and project scope. A timeout or lost acknowledgement cannot cause a second dispatch. Review credentials and responses stay inside the review adapter.

## Review adapters and receipts

Resolve reviewer, task selection and second opinion from project settings inside [review](../../src/review/). The worker and dashboard request a role and consume its outcome. Keep provider credentials, API calls, identifiers, polling, wire formats, legacy field names and provider-specific presentation inside this module.

A manual reassessment may override one attempt without altering saved settings. Pending or uncertain work retains the original adapter and evidence. A confirmed refusal may permit a bounded retry only after fresh checks. A changed head, base, task or scope invalidates the earlier authorization. A reviewer cannot grant CI or merge permission.

## Bounded routine dispatch retries and permanent rejection holds

Permanent routine dispatch rejections (HTTP 400, 401, 403 and 404) confirm that no session was created, transition the batch immediately to `hold` (`routine_dispatch_rejected`), free the repository slot, and stop automatic resends. Rate-limited rejections (HTTP 429) back off exponentially (`2m → 4m → 8m → 16m → 30m`, respecting any longer provider `retryAt`), skip input prefetching and dispatch until `retryAt`, avoid locking worker polling at `busySeconds`, and transition to `hold` (`routine_retry_exhausted`) after five retries.

Once credentials, routine configuration, or quota recover, operators can explicitly retry affected unchanged PRs via **Nueva revisión** (`reviewTarget()` and the dashboard review action) when no session, integration PR, commit, or verdict was created, while automatic recovery continues to withhold resends.
