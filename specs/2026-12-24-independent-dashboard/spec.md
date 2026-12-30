# Deploy dashboard changes independently

Status — Done

Fran approved the two-service plan and requested a separate PR to develop, Dokploy preparation and a continuity test. The current Bun process serves the private page and schedules batches. Replacing that process to ship a visual edit interrupts work.

## Acceptance

1. Keep one worker with its existing SQLite volume, session store, OAuth, actions, API, public status and health. A dashboard rollout must require no worker change or restart.
2. Serve the private page and assets on the existing origin from an independently replaceable UI with no persistent state, worker credentials or scheduling code. Use the authenticated snapshot. Preserve session expiry, CSRF, CSP and private cache behavior. Fail closed on an unavailable or incompatible API.
3. Build and smoke-test separate, independently selectable images. Prepare manual Dokploy routing, readiness checks and rollback. Support the existing combined service during migration. No live rollout, database migration or change to automatic scheduling.
4. Exercise a real in-flight batch with offline providers across UI replacement. Verify continued progress, the same worker, session and reservation, and no duplicate work. Document limitations of the local test.

## Spec refinement

The two-service plan was approved before this implementation request. The PR covers packaging and verification, with production activation separate.

## Follow-up approved by Fran

5. After a dashboard-only PR lands on develop, deploy only its verified, attested UI digest. Keep worker deployments manual. Skip stale, mixed, unverified or already processed merges. Keep CI and PR code outside the deployment credential boundary.
6. Preserve the previous healthy digest. On deployment or readiness failure, restore and verify it automatically. Check worker identity across the rollout. Avoid duplicate writes and defer to intervening manual changes. Prove this without inducing a production failure.
7. The production Compose may lack registry access. Pull only the verified UI digest using the VPS Docker login and check the image revision before changing Compose. Pending GitHub jobs must defer selection without recording a failed deployment.
8. Keep the most recent dashboard-only merge eligible across later unrelated merges only when the UI inputs still match develop. Never select an image from a mixed merge or replay an already handled rollout.

9. Use the configured personal GitHub owner for worker reads, links and PC membership. Reject profile URLs and foreign projects. Use the same validated HTTPS origin for dashboard requests and OAuth. Preserve default behavior, deployment identities and the pinned Asaichi production check.

10. Version CSS and classic JavaScript at startup by content. Keep the snapshot and nonce in private, uncached HTML. Serve immutable assets independently through the existing UI and worker routes even when their revisions differ.
