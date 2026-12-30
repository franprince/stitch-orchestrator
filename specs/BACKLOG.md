# Loop automation milestones

1. Establish the Stitch API contract, reproduce the missed pickups and define safe terminal states.
2. Give each selected project fair admission and each model call an auditable quota reservation.
3. Reconcile task results with GitHub, request repairs, synchronize outcomes and run each drained goal again.
4. Exercise the lifecycle offline and expose outstanding work, usage and waits on the dashboard.

See [Loops to Great](2026-12-22-loops-to-great/spec.md).

5. Extend the review stage with subscription routines, verify idempotence and API quotas, then provision and deploy through the manual path.
6. Verify the final GitHub gate on a repaired private import with the deployed token and exercise the same checked rollout.
7. Remove review handoffs to an operator for linked Stitch PRs and verify autonomous decisions on existing holds.

## Cross-repository milestones

1. [Release PC CI](2026-12-23-release-pc-ci/spec.md) requires the Asaichi workflow on develop first. Then deploy the Stitch worker and PC agent and verify #353 without publication.
2. [Dependabot maintenance](2026-12-23-dependabot-maintenance/spec.md) uses the Asaichi runner predicate before enabling the matching dispatcher and worker.
3. [Custom CI](2026-12-24-custom-ci/spec.md) validates native jobs and setup PRs before deploying the worker and installing the matching dispatcher.
4. [Asaichi production checks](2026-12-23-release-pc-ci/spec.md) extend the release PC service to #353 after merge. Verify the isolated jobs before enabling completion on the active worker.
5. [Private post-merge verification](2026-12-24-custom-ci/spec.md) uses the existing active registry on the PC. Verified on the first private managed merge with a linked Actions result.
6. The [queue schema](2026-12-24-custom-ci/spec.md#queue-storage) in #271 provides shared batch state predicates for #272. Integrate Loop coordination in #270 and tenant configuration in #273 before verifying the combined release.
