# Maintain open Stitch and worker pull requests

Status — Done

Fran requested maintenance across enabled projects and authorized deployment and cleanup of verified superseded integrations. Asaichi had four approved sources waiting on workflow recognition, an active integration stranded after a PC retry started, and three superseded integrations left open after delivery.

## Acceptance

1. Refresh the paginated inventory of Stitch sources even during busy periods. Keep existing review, scope, pause, quota and CI gates. Resume approved workflow holds using the pinned session only when still valid. A changed base requires a fresh review.
2. Reconcile an existing private PC retry with its exact approved PR, run, base and head. Preserve the original dispatch reservation. No repeated review, label or new CI for an in-flight retry.
3. Close only unchanged worker-created superseded integrations after GitHub confirms each source merged to develop directly or through a recorded replacement. Respect reviews and uncertain writes. Exclude drafts, untracked PRs, forks and unrelated automation.
4. Maintain verified stale open releases through the existing refresh-only path during quiet periods. Never use maintenance to publish, override manual release settings or replace a blocked write.
5. Test failure cases and verify the live Asaichi inventory after the authorized rollout.

## Spec refinement

declined
